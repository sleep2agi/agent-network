"""Exercise one unmodified contract against one fresh Hub and channel process."""
import http.client
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import sys
import time
from contextlib import contextmanager

ROOT = Path.cwd()
HOST, PORT = "127.0.0.1", 9616
BASE = f"http://{HOST}:{PORT}"
USER, ALIAS, NODE, SENDER = "chanuser", "test-node", "n_test16", "tester"
TASK = "channel plugin task"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def passed(step, message):
    print(f"PASS {step} {message}", flush=True)


def request(path, token=None, body=None):
    headers = {"Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body)
    conn = http.client.HTTPConnection(HOST, PORT, timeout=5)
    try:
        conn.request("POST" if data else "GET", path, data, headers)
        res = conn.getresponse()
        require(res.status in (200, 201), f"{path.split('?')[0]} HTTP {res.status}")
        raw = res.read().decode()
        if res.headers.get_content_type() == "text/event-stream":
            frames = [line[5:] for line in raw.splitlines() if line.startswith("data:")]
            require(len(frames) == 1, "expected one MCP response")
            raw = frames[0]
        return json.loads(raw)
    finally:
        conn.close()


def mcp(token, tool, **args):
    reply = request("/mcp", token, {
        "jsonrpc": "2.0", "id": tool, "method": "tools/call",
        "params": {"name": tool, "arguments": {"alias": ALIAS, **args}},
    })
    require(reply["jsonrpc"] == "2.0" and reply["id"] == tool and "error" not in reply,
            f"{tool} JSON-RPC failure")
    result = reply["result"]
    require(not result.get("isError") and result["content"][0]["type"] == "text",
            f"{tool} MCP failure")
    payload = json.loads(result["content"][0]["text"])
    require(payload["ok"] is True, f"{tool} rejected")
    return payload


@contextmanager
def running(name, entry, **env):
    with open(name + ".out", "wb") as out, open(name + ".err", "wb") as err:
        proc = subprocess.Popen(["bun", entry], stdin=subprocess.PIPE, stdout=out, stderr=err,
                                env={**os.environ, **env})
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            proc.stdin.close()


def until(proc, label, probe):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        require(proc.poll() is None, f"process exited before {label}")
        result = probe()
        if result:
            return result
        time.sleep(0.05)
    raise RuntimeError(f"timeout waiting for {label}")


def healthy():
    try:
        return request("/health")["ok"] is True
    except ConnectionRefusedError:
        return False


def frame(key, value):
    # Only parse complete lines written by the stdio transport.
    for line in Path("plugin.out").read_bytes().split(b"\n")[:-1]:
        msg = json.loads(line)
        if msg.get(key) == value:
            return msg
    return None


def node_token(user, net, node_id, alias):
    issued = request("/api/auth/node-token", user, {
        "network_id": net, "node_id": node_id, "node_name": alias,
    })
    token = issued["token"]
    require(issued["ok"] is True and issued["node_id"] == node_id and token.startswith("ntok_"), "node token binding")
    return token


def bootstrap():
    reg = request("/api/auth/register", body={
        "username": USER, "password": "Aa1!" + secrets.token_hex(16), "email": "t16@test.local",
    })
    net, user = reg["network_id"], reg["token"]
    require(reg["ok"] is True and user.startswith("utok_") and net.startswith("net_"),
            "registration failed")
    require(any(n["network_id"] == net for n in request("/api/auth/me", user)["networks"]),
            "network membership")
    passed(2, "user registered")
    token = node_token(user, net, NODE, ALIAS)
    sender = node_token(user, net, "n_sender16", SENDER)
    require(sender != token, "expected separate node credentials")
    passed(2, "ntok available")
    config = {"alias": ALIAS, "node_id": NODE, "network_id": net, "token": token, "hub": BASE}
    file = ROOT / ".anet" / "nodes" / ALIAS / "config.json"
    file.parent.mkdir(parents=True)
    file.write_text(json.dumps(config))
    require(json.loads(file.read_text()) == config, "node config")
    passed(3, "config.json written")
    return net, user, token, sender


def session(user, net):
    rows = request(f"/api/status?network_id={net}&include_node_id=1", user)["sessions"]
    matches = [row for row in rows if row["alias"] == ALIAS]
    require(len(matches) == 1, "expected exactly one session for alias")
    row = matches[0]
    require(row["node_id"] == NODE and row["network_id"] == net
            and row["resume_id"] == "sdk-" + NODE, "session identity or network mismatch")
    return row


def deliver(plugin, net, sender, token):
    # The plugin acknowledges tasks on SSE delivery. Pause its reader while we
    # check the actual unacked inbox, then let it consume the same event.
    plugin.send_signal(signal.SIGSTOP)
    try:
        until(plugin, "paused SSE reader", lambda: "\nState:\tT" in Path(f"/proc/{plugin.pid}/status").read_text())
        sent = mcp(sender, "send_task", network_id=net, task=TASK, from_session=SENDER)
        task_id = sent["message_id"]
        require(isinstance(task_id, str) and task_id, "missing message id")
        target = sent["actual_to"]
        require(target["alias"] == ALIAS and target["to_node_id"] == NODE
                and target["network_id"] == net, "wrong delivery target")
        passed(6, "send_task accepted")
        inbox = mcp(token, "get_inbox", network_id=net, limit=5)
        require(inbox["total_pending"] == 1 and len(inbox["messages"]) == 1, "expected one pending task")
        msg = inbox["messages"][0]
        require(msg["type"] == "task" and msg["id"] == msg["task_id"] == task_id and msg["network_id"] == net
                and msg["from_session"] == SENDER and msg["content"] == TASK, "wrong inbox task")
    finally:
        plugin.send_signal(signal.SIGCONT)

    notice = until(plugin, "channel notification",
                   lambda: frame("method", "notifications/claude/channel"))["params"]
    require(notice["meta"]["task_id"] == msg["id"] and notice["meta"]["sender"] == SENDER,
            "wrong channel metadata")
    require(notice["content"] == TASK, "step 7 notification body mismatch")

    def acknowledged():
        remaining = mcp(token, "get_inbox", network_id=net, limit=5)
        return remaining["total_pending"] == 0 and remaining["messages"] == []

    until(plugin, "inbox acknowledgement", acknowledged)
    passed(7, "inbox has task, matching notification emitted and acknowledged")


def main():
    with running("hub", "/workspace/server/src/index.ts", HOST=HOST, PORT=str(PORT), NODE_ENV="test",
                 COMMHUB_DB=str(ROOT / "hub.db"), COMMHUB_UPLOADS_DIR=str(ROOT / "uploads")) as hub:
        until(hub, "Hub health", healthy)
        require(Path("hub.db").is_file(), "Hub database not in sandbox")
        passed(1, "server started")
        net, user, token, sender = bootstrap()
        with running("plugin", ROOT.parent / "channel" / "commhub-channel.ts") as plugin:
            init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-03-26", "capabilities": {},
                "clientInfo": {"name": "test16", "version": "1.0"},
            }}
            plugin.stdin.write(json.dumps(init).encode() + b"\n")
            plugin.stdin.flush()
            info = until(plugin, "MCP initialization", lambda: frame("id", 1))["result"]
            require(info["serverInfo"]["name"] == "commhub-channel"
                    and "claude/channel" in info["capabilities"]["experimental"], "channel capability")
            plugin.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
            plugin.stdin.flush()
            passed(4, "plugin started")
            until(plugin, "SSE and registration", lambda: all(
                marker in Path("plugin.err").read_text()
                for marker in (f'SSE connected as "{ALIAS}"', f'registered as "{ALIAS}"')))
            row = session(user, net)
            require(row["status"] == "idle", f"step 5 expected idle, got {row['status']}")
            passed(5, "plugin reported online")
            passed(5, "status network_id correct")
            deliver(plugin, net, sender, token)

            require(plugin.poll() is None, "plugin exited before SIGTERM")
            plugin.terminate()
            require(plugin.wait(timeout=8) == 0 and "reporting offline" in Path("plugin.err").read_text(),
                    "plugin did not shut down cleanly")
            passed(8, "plugin stopped")
            row = session(user, net)
            require(row["task"] == "session disconnected", "missing shutdown report")
            require(row["status"] == "offline", f"step 9 expected offline, got {row['status']}")
            passed(9, "plugin reported offline")


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as exc:
        sys.exit(f"FAIL: {exc}")
