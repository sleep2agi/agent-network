"""Exercise the legacy formatter, then the actual Hub -> node -> SDK -> Hub path."""
import http.client
import json
import os
import re
import secrets
import signal
import subprocess
import time
from contextlib import closing, contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = Path.cwd().parent
HUB = 9383
MOCK = 9400
ANSWER = "抱歉，本轮工具不可用；不过你可以告诉我具体想查什么，我尽量用其他方式回答。"
FALLBACK = "抱歉，本轮暂时没能给出答复，请再问我一次。"
CONSOLE = re.compile(r"chat\.intern-ai\.org\.cn|platform\.minimaxi\.com|platform\.deepseek\.com|console\.anthropic\.com|platform\.xiaomimimo\.com")


def require(ok, reason):
    if not ok:
        raise SystemExit("FAIL: " + reason)


def passed(label):
    print("PASS " + label, flush=True)


def api(path, token=None, body=None, port=HUB):
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as conn:
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        conn.request("POST" if body else "GET", path, json.dumps(body) if body else None, headers)
        response = conn.getresponse()
        require(response.status == 200, f"{path.split('?')[0]} HTTP {response.status}")
        return json.loads(response.read())


@contextmanager
def service(name, folder, *args, **env):
    with (folder / (name + ".log")).open("wb") as log:
        proc = subprocess.Popen(
            ["bun", *args], cwd=folder, env={**os.environ, **env}, stdin=subprocess.DEVNULL,
            stdout=log, stderr=log, start_new_session=True,
        )
        try:
            yield proc
        finally:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()


def wait(proc, ready, what):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        require(proc.poll() is None, what + " exited early")
        try:
            if value := ready():
                return value
        except ConnectionRefusedError:
            pass
        time.sleep(0.15)
    raise SystemExit("FAIL: timeout waiting for " + what)


def stats():
    return api("/_stats", port=MOCK)


@contextmanager
def vendor(scene):
    folder = Path.cwd() / scene
    folder.mkdir()
    with service("vendor", folder, HERE / "mock-anthropic.ts", SCENE=scene) as mock:
        wait(mock, stats, "mock vendor")
        yield folder


def legacy():
    with vendor("legacy") as folder, (folder / "sdk.log").open("wb") as err:
        result = subprocess.run(
            ["bun", ROOT / "agent-node/harness.ts"], cwd=folder, stdout=subprocess.PIPE,
            stderr=err, timeout=60, check=True,
        )
        text = json.loads(result.stdout)
        seen = stats()
        require(seen["initial"] > 0 and not (seen["answers"] or seen["followUps"] or seen["unexpected"]),
                "legacy did not receive only thinking")
        passed("01 SDK success with empty result, usage and empty_result_after_success")
        require(text.startswith("执行出错: claude-agent-sdk 返回空响应"), "legacy error prefix missing")
        passed("02 legacy error prefix")
        require(CONSOLE.search(text), "legacy vendor console missing")
        passed("03 legacy vendor console")


def deliver(scene, token, network):
    alias = "reply-" + scene
    nid = "n_t383_" + scene
    node = api("/api/auth/node-token", token, dict(network_id=network, node_name=alias, node_id=nid))
    require(node["node_id"] == nid, "unexpected node binding")
    config = dict(network_id=network, alias=alias, node_name=alias, node_id=nid,
                  hub=f"http://127.0.0.1:{HUB}", token=node["token"],
                  runtime="claude-agent-sdk", model="claude-sonnet-4-5-20250929")
    with vendor(scene) as folder:
        cfg = folder / "config.json"
        cfg.write_text(json.dumps(config))
        env = {"HOME": str(folder)}
        if scene == "disabled":
            env["ANET_DISABLE_383_REPROMPT"] = "1"
        with service("node", folder, ROOT / "agent-node/src/cli.ts", "--alias", alias, "--config", cfg, **env) as agent:
            def online():
                sessions = api(f"/api/status?network_id={network}&include_node_id=1", token)["sessions"]
                return any(s.get("alias") == alias and s.get("node_id") == nid and s.get("status") == "idle"
                           for s in sessions)

            wait(agent, online, "idle node")
            task = api("/api/task", token, dict(network_id=network, alias=alias, priority="normal", task="请查询系统状态。"))
            tid = task["task_id"]
            require(tid and tid == task["message_id"], "unbound task")

            def terminal():
                rows = api(f"/api/tasks?network_id={network}&task_id={tid}", token)["tasks"]
                return next((t for t in rows if t["task_id"] == tid and t["status"] in
                             ("replied", "failed", "cancelled")), None)

            row = wait(agent, terminal, "reply")
            require(row["status"] == "replied" and row["to_node_id"] == nid, "incorrect task receipt")
            prefix = f"[{alias}] "
            require(row["result"].startswith(prefix), "incorrect sender")
            text = row["result"][len(prefix):]
            seen = stats()
            require(seen["initial"] > 0 and not seen["unexpected"], "unexpected SDK request")
        log = (folder / "node.log").read_text()
        attempts = log.count("#383 re-prompting for plain-text final")
        diagnostic = re.search(r"返回空响应 \(in=[1-9]\d* out=[1-9]\d*\)", log) and CONSOLE.search(log)
        require(bool(diagnostic) == (scene != "direct"), "operator diagnostic mismatch")
        return text, seen, attempts


def scenarios(token, network):
    text, seen, attempts = deliver("recover", token, network)
    passed("04 live task receipt and operator-only diagnostic")
    require(attempts == 1 and seen["followUps"] == seen["answers"] == 1, "missing single plain-text follow-up")
    passed("05 explicit follow-up answered once")
    require(seen["resumed"], "follow-up lost original session or question")
    passed("06 same SDK session and original user question")
    require(not text.startswith("执行出错"), "post-fix error prefix")
    passed("07 no post-fix error prefix")
    require(not CONSOLE.search(text), "post-fix vendor console")
    passed("08 no post-fix vendor console")
    require(0 < len(text) < 300, "post-fix reply length")
    passed("09 post-fix length between 1 and 299")
    require(text == ANSWER, "rescued text changed")
    passed("10 exact recovered answer in original task")

    text, seen, attempts = deliver("repeat", token, network)
    require(attempts == 1 and seen["resumed"] and seen["followUps"] > 0 and not seen["answers"],
            "expected one empty follow-up query")
    passed("11 repeated thinking stops after one recovery query")
    require(not CONSOLE.search(text) and text == FALLBACK, "unsafe empty-recovery fallback")
    passed("12 exact vendor-neutral fallback")

    text, seen, attempts = deliver("disabled", token, network)
    require(not (attempts or seen["followUps"] or seen["answers"]), "opt-out triggered recovery")
    passed("13 opt-out suppresses recovery")
    require(not CONSOLE.search(text) and text == FALLBACK, "unsafe opt-out fallback")
    passed("14 opt-out still delivers safe fallback")

    text, seen, attempts = deliver("direct", token, network)
    require(not attempts and not seen["followUps"] and seen["answers"] == 1 and text == ANSWER,
            "direct answer was retried or changed")
    passed("15 direct answer unchanged without recovery")


# All credentials are disposable and scoped to the isolated loopback services.
os.environ.update(HOST="127.0.0.1", ANTHROPIC_BASE_URL=f"http://127.0.0.1:{MOCK}/anthropic",
                  ANTHROPIC_API_KEY="offline-fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                  DISABLE_AUTOUPDATER="1", DISABLE_TELEMETRY="1")
legacy()
with service("hub", Path.cwd(), ROOT / "server/src/index.ts", PORT=str(HUB), NODE_ENV="test",
             COMMHUB_DB=str(Path.cwd() / "hub.db"), COMMHUB_UPLOADS_DIR=str(Path.cwd() / "uploads")) as hub:
    wait(hub, lambda: api("/health").get("ok"), "Hub")
    user = api("/api/auth/register", body=dict(username="reporter", password="Aa1!" + secrets.token_hex(16)))
    scenarios(user["token"], user["network_id"])
