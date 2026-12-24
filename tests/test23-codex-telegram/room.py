"""Real Hub with simulated Telegram ingress, Codex commander and peer MCP clients."""
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time

ROOT = Path.cwd()
HOST, PORT = "127.0.0.1", 9200
CODEX, WORKER = "codex-commander", "worker-agent"
CHAT = "999999999"
TG = "telegram:" + CHAT
NODES = {CODEX: "node-codex-001", WORKER: "node-worker-001", TG: "node-telegram-001"}


class CheckFailed(Exception):
    pass


def require(ok, message):
    if not ok:
        raise CheckFailed(message)


def rejected(response, reason, unexpected):
    # Only an actual acceptance may witness a missing permission check.
    if response["ok"] is True:
        raise CheckFailed(unexpected)
    require(response["ok"] is False and response["error"] == reason, "unexpected rejection for " + reason)


def passed(label):
    print("PASS " + label, flush=True)


def request(path, token=None, body=None):
    headers = {"Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body)
    conn = http.client.HTTPConnection(HOST, PORT, timeout=5)
    try:
        conn.request("GET" if body is None else "POST", path, data, headers)
        res = conn.getresponse()
        require(res.status in (200, 201), f"{path.split('?')[0]} HTTP {res.status}")
        raw = res.read().decode()
        if res.headers.get_content_type() == "text/event-stream":
            frames = [line[5:].strip() for line in raw.splitlines() if line.startswith("data:")]
            require(len(frames) == 1, "expected one MCP frame")
            raw = frames[0]
        return json.loads(raw)
    finally:
        conn.close()


def mcp(token, tool, **args):
    reply = request("/mcp", token, {
        "jsonrpc": "2.0", "id": tool, "method": "tools/call",
        "params": {"name": tool, "arguments": args},
    })
    require(reply["jsonrpc"] == "2.0" and reply["id"] == tool and "error" not in reply,
            f"{tool} JSON-RPC failure")
    result = reply["result"]
    require(not result.get("isError") and len(result["content"]) == 1
            and result["content"][0]["type"] == "text", f"{tool} MCP failure")
    return json.loads(result["content"][0]["text"])


def healthy(hub):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        require(hub.poll() is None, "Hub exited before health check")
        try:
            if request("/health")["ok"] is True:
                return
        except ConnectionError:
            pass
        time.sleep(0.1)
    raise CheckFailed("Hub startup timeout")


def main():
    with open("hub.log", "wb") as log:
        hub = subprocess.Popen(["bun", ROOT.parent / "server/src/index.ts"], stdout=log, stderr=log,
                               env={**os.environ, "HOST": HOST, "PORT": str(PORT), "NODE_ENV": "test",
                                    "COMMHUB_DB": str(ROOT / "hub.db"), "COMMHUB_UPLOADS_DIR": str(ROOT / "uploads")})
        try:
            healthy(hub)
            require((ROOT / "hub.db").is_file(), "sandbox database missing")
            passed("S1 server started")
            exercise()
            require(hub.poll() is None, "Hub exited during the scenario")
        finally:
            if hub.poll() is None:
                hub.terminate()
                try:
                    hub.wait(5)
                except subprocess.TimeoutExpired:
                    hub.kill()
                    hub.wait()
                    raise CheckFailed("Hub shutdown timeout")


def exercise():
    reg = request("/api/auth/register", body={"username": "tgowner", "password": secrets.token_urlsafe(24)})
    user, net = reg["token"], reg["network_id"]
    require(reg["ok"] is True and user.startswith("utok_"), "registration")
    passed("S2 user registered")
    require(reg["network_token"].startswith("ntok_"), "default network credential")
    passed("S2 network token issued")
    require(net.startswith("net_") and len(net) > 4, "registration network")
    passed("S2 network id ready")

    # A V3 node credential represents only its own sender, including the Telegram bridge.
    tokens = {}
    for alias, node in NODES.items():
        issued = request("/api/auth/node-token", user, {"network_id": net, "node_id": node, "node_name": alias})
        require(issued["ok"] is True and issued["node_id"] == node and issued["token"].startswith("ntok_")
                and issued["token"] != reg["network_token"] and issued["token"] not in tokens.values(),
                "bound credential for " + alias)
        tokens[alias] = issued["token"]
    passed("S2 distinct node credentials")

    config = ROOT / ".anet/nodes" / CODEX / "config.json"
    channel = config.parent / "channels/telegram"
    channel.mkdir(parents=True)
    profile = dict(alias=CODEX, node_name=CODEX, node_id=NODES[CODEX], network_id=net,
                   hub=f"http://{HOST}:{PORT}", token=tokens[CODEX], runtime="codex-sdk",
                   model="gpt-5.5", channels=["telegram"])
    config.write_text(json.dumps(profile))
    bot = "TELEGRAM_BOT_TOKEN=offline-test-" + secrets.token_hex(8) + "\n"
    (channel / ".env").write_text(bot)
    (channel / "access.json").write_text(json.dumps({"allow": [CHAT]}))
    cfg = json.loads(config.read_text())
    require(cfg == profile and config.stat().st_mode & 0o777 == 0o600, "private node config")
    passed("S3 node config written")
    allowed = json.loads((channel / "access.json").read_text())["allow"]
    require(allowed == [CHAT] and (channel / ".env").read_text() == bot
            and (channel / ".env").stat().st_mode & 0o777 == 0o600, "private channel config")
    passed("S3 telegram channel config written")

    def call(sender, tool, **args):
        return mcp(tokens[sender], tool, network_id=net, **args)

    def rows(resource):
        data = request(f"/api/{resource}?network_id={net}&include_node_id=1", user)
        key = {"status": "sessions", "tasks": "tasks", "task_events": "events"}[resource]
        require(data["ok"] is True and isinstance(data[key], list), "read " + resource)
        return data[key]

    def report(alias, tag, channels, **extra):
        result = call(alias, "report_status", alias=alias, node_id=NODES[alias], node_name=alias,
                      session_id=f"sess-{tag}-1", resume_id=f"{tag}-session-1", status="idle",
                      agent="telegram" if alias == TG else "agent-node:codex", channels=channels, **extra)
        require(result["ok"] is True and result["alias"] == alias
                and result["resume_id"] == f"{tag}-session-1", "report_status for " + alias)

    def online(alias, tag):
        matches = [s for s in rows("status") if s["alias"] == alias]
        require(len(matches) == 1, "session count for " + alias)
        s = matches[0]
        require(s["status"] == "idle" and s["network_id"] == net and s["node_id"] == NODES[alias]
                and s["resume_id"] == f"{tag}-session-1" and s["session_id"] == f"sess-{tag}-1"
                and s["agent"] == ("telegram" if alias == TG else "agent-node:codex"), "identity for " + alias)
        return s

    def codex(channels):
        report(cfg["alias"], "codex", json.dumps(channels), config_path=str(config), model=cfg["model"])

    codex(cfg["channels"])
    passed("S4 codex agent report_status ok")
    session = online(CODEX, "codex")
    require(session["model"] == cfg["model"] and session["config_path"] == str(config), "Codex profile")
    passed("S4 codex agent online")
    require(session["channels"] == '["telegram"]', "initial Telegram channel")
    passed("S4 status shows telegram channel")
    codex([])
    require(online(CODEX, "codex")["channels"] == "[]", "channel removal")
    codex(cfg["channels"])
    require(online(CODEX, "codex")["channels"] == '["telegram"]', "channel restoration")
    passed("S4 channel changes reflected on the same session")

    report(WORKER, "worker", "[]", model="gpt-5.5-mini")
    passed("S5 receiver report_status ok")
    bridge = "telegram:" + allowed[0]
    report(bridge, "bridge", "[]")
    require(online(bridge, "bridge")["channels"] == online(WORKER, "worker")["channels"] == "[]",
            "unrelated channel metadata")
    passed("S5 isolated worker and bridge sessions")

    def inbox(alias):
        data = call(alias, "get_inbox", alias=alias, limit=10)
        require(data["ok"] is True and data["has_more"] is False
                and data["total_pending"] == len(data["messages"]), "inbox count for " + alias)
        return data["messages"]

    def receive(alias, kind, sender, text, mid):
        messages = inbox(alias)
        require(len(messages) == 1, f"{alias} expected one {kind}")
        msg = messages[0]
        receiver = "bridge" if alias == TG else alias
        require(msg["id"] == mid and msg["network_id"] == net and msg["from_session"] == sender
                and msg["type"] == kind and msg["content"] == text, f"{receiver} wrong {kind} envelope")
        if kind == "task":
            require(msg["task_id"] == mid, "task ID mismatch")

    def ack(alias, mid):
        def consume():
            return call(alias, "ack_inbox", alias=alias, message_id=mid)

        require(consume()["ok"] is True and not inbox(alias), "drain inbox for " + alias)
        rejected(consume(), "message not found or already acknowledged", "duplicate acknowledgement")

    spoof = call(WORKER, "send_task", alias=CODEX, from_session=bridge, task="spoof")
    rejected(spoof, "from_session_identity_mismatch", "spoofed Telegram sender")
    require(not rows("tasks") and not inbox(CODEX), "spoofed task persisted")
    passed("S5 Telegram sender impersonation rejected without dispatch")

    # The first task's reply cannot stand in for the second task's result.
    expected = {}

    def history():
        tasks = rows("tasks")
        require(len(tasks) == len(expected) and {t["task_id"] for t in tasks} == expected.keys(), "task set")
        for t in tasks:
            sender, target, prompt, result = expected[t["task_id"]]
            require(t["network_id"] == net and t["from_name"] == sender and t["to_name"] == target
                    and t["from_node_id"] == NODES[sender] and t["to_node_id"] == NODES[target]
                    and t["content"] == prompt and t["requires_response"] == "reply"
                    and t["status"] == ("delivered" if result is None else "replied")
                    and t["result"] == result, "task record for " + target)

    def exchange(sender, target, outsider, prompt, answer):
        inbound = sender == bridge
        step, reply_step = ("S6 ", "S7 ") if inbound else ("S8 ", "S9 ")
        sent = call(sender, "send_task", alias=target, from_session=sender, task=prompt)
        require(sent["ok"] is True, "dispatch to " + target)
        tid, route = sent["message_id"], sent["actual_to"]
        require(isinstance(tid, str) and tid and tid not in expected and route["alias"] == target
                and route["network_id"] == net and route["to_node_id"] == NODES[target], "dispatch identity")
        passed(step + ("telegram task dispatched" if inbound else "agent can send task to peer"))
        expected[tid] = (sender, target, prompt, None)

        for tool, args in [("get_inbox", {}), ("ack_inbox", {"message_id": tid})]:
            denied = call(outsider, tool, alias=target, **args)
            rejected(denied, "inbox_identity_mismatch", "foreign " + tool)
        for caller, recipient, reason, unexpected in [
            (outsider, sender, "reply_task_not_owned", "non-owner reply accepted"),
            (target, outsider, "reply_target_mismatch", "wrong reply target accepted"),
        ]:
            denied = call(caller, "send_reply", alias=recipient, from_session=caller,
                          text="misrouted", in_reply_to=tid, status="replied")
            rejected(denied, reason, unexpected)
            require(denied["in_reply_to"] == tid and denied["reply_queued"] is False, "denied reply status")
        require(not inbox(sender) and not inbox(outsider), "denied reply enqueued")
        passed(step + "inbox and reply ownership enforced")
        receive(target, "task", sender, prompt, tid)
        passed(step + ("codex agent received telegram task" if inbound else "peer agent received task"))
        history()
        passed(step + ("telegram task id captured" if inbound else "peer task id captured"))

        reply = call(target, "send_reply", alias=sender, from_session=target,
                     text=answer, in_reply_to=tid, status="replied")
        require(reply["ok"] is True and reply["message_id"] and reply["message_id"] != tid, "reply to " + sender)
        passed(reply_step + ("send_reply ok" if inbound else "peer send_reply ok"))
        expected[tid] = (sender, target, prompt, answer)
        history()
        passed(reply_step + ("telegram task marked replied" if inbound else "peer task marked replied"))
        receive(sender, "reply", target, answer, reply["message_id"])
        passed(reply_step + ("Telegram bridge received Codex reply" if inbound else "codex agent received peer reply"))
        ack(sender, reply["message_id"])
        ack(target, tid)
        passed(reply_step + "both messages acknowledged exactly once")

    exchange(bridge, CODEX, WORKER, "Telegram user: 请总结今天任务", "已收到，今天重点是测试、修文档、回归验证。")
    exchange(CODEX, WORKER, bridge, "请把今日任务总结整理成三点", "三点总结已整理完成。")

    require(online(CODEX, "codex")["channels"] == '["telegram"]', "final Codex channel")
    passed("S10 codex agent still online")
    worker = online(WORKER, "worker")
    require(worker["channels"] == "[]" and worker["model"] == "gpt-5.5-mini", "final worker profile")
    passed("S10 peer agent visible in status")
    history()
    events = sorted(rows("task_events"), key=lambda e: e["id"])
    require({e["task_id"] for e in events} == expected.keys(), "event task set")
    for tid, (sender, target, _, _) in expected.items():
        trace = [(e["to_status"], e["event_type"], e["actor"], e["network_id"])
                 for e in events if e["task_id"] == tid]
        require(trace == [("delivered", "task.send.delivered", sender, net),
                          ("replied", "task.replied", target, net)], "events for " + target)
    passed("S10 both task histories intact after acknowledgement")


if __name__ == "__main__":
    try:
        main()
    except CheckFailed as error:
        sys.exit(f"FAIL: {error}")
    except Exception as error:
        # Keep response bodies and credentials out of CI logs.
        frame = error.__traceback__
        while frame.tb_next:
            frame = frame.tb_next
        sys.exit(f"ERROR: {type(error).__name__} in {frame.tb_frame.f_code.co_name} line {frame.tb_lineno}")
