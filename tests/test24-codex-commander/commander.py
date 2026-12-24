"""A real loopback Hub with three simulated MCP clients, as in the original test."""
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time

ROOT = Path.cwd()
HOST, PORT = "127.0.0.1", 9624
COMMANDER = "commander"
WORKERS = ("worker-1", "worker-2")
RUNTIMES = {COMMANDER: "codex-sdk", **{w: "http-api" for w in WORKERS}}


class CheckFailed(Exception):
    pass


def require(ok, message):
    if not ok:
        raise CheckFailed(message)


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
                                    "ANET_NODE_BROADCAST": COMMANDER + "-node",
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
    reg = request("/api/auth/register", body={"username": "cmdowner", "password": secrets.token_urlsafe(24)})
    user = reg["token"]
    require(reg["ok"] is True and user.startswith("utok_") and reg["network_id"].startswith("net_"),
            "user registration")
    passed("S2 user registered")
    name = "codex-commander-net"
    created = request("/api/networks", user, {"name": name, "description": "multi runtime commander test"})
    net = created["network_id"]
    require(created["ok"] is True and created["network_name"] == name
            and net.startswith("net_") and net != reg["network_id"], "separate network")
    passed("S2 network created")

    # V3 binds node_name to the alias. Keep the stable ID separate from it.
    tokens = {}
    for alias in RUNTIMES:
        node_id = alias + "-node"
        issued = request("/api/auth/node-token", user, {
            "node_id": node_id, "node_name": alias, "network_id": net,
        })
        require(issued["ok"] is True and issued["node_id"] == node_id
                and issued["token"].startswith("ntok_") and issued["token"] not in tokens.values(),
                "distinct token bound to " + alias)
        tokens[alias] = issued["token"]
        if alias == COMMANDER:
            passed("S2 commander ntok created")
    passed("S3 worker ntok created")

    def call(sender, tool, **args):
        return mcp(tokens[sender], tool, network_id=net, **args)

    def rows(resource, network=net):
        data = request(f"/api/{resource}?network_id={network}&limit=50&include_node_id=1", user)
        key = {"status": "sessions", "tasks": "tasks", "task_events": "events"}[resource]
        require(data["ok"] is True and isinstance(data[key], list), "read " + resource)
        return data[key]

    def inbox(alias):
        data = call(alias, "get_inbox", alias=alias)
        require(data["ok"] is True and not data["has_more"]
                and data["total_pending"] == len(data["messages"]), "inbox count for " + alias)
        return data["messages"]

    def single(alias, kind, sender, text):
        messages = inbox(alias)
        require(len(messages) == 1, f"{alias} expected one {kind}")
        msg = messages[0]
        require(msg["type"] == kind and msg["content"] == text and msg["from_session"] == sender
                and msg["network_id"] == net, f"{alias} wrong {kind} envelope")
        return msg

    def acknowledge(alias, msg_id):
        result = call(alias, "ack_inbox", alias=alias, message_id=msg_id)
        require(result["ok"] is True and not inbox(alias), "inbox acknowledgement for " + alias)

    def register(alias, reported):
        return call(alias, "report_status", alias=reported, node_name=reported, node_id=alias + "-node",
                    agent=RUNTIMES[alias], resume_id="resume-" + alias, status="idle")

    denied = register(COMMANDER, "wrong-alias")
    require(denied["ok"] is False and denied["error"] == "alias_identity_mismatch", "unbound alias accepted")
    passed("S3 mismatched registration denied")
    for alias in RUNTIMES:
        result = register(alias, alias)
        require(result["ok"] is True and result["alias"] == alias and result["resume_id"] == "resume-" + alias,
                "report_status for " + alias)
    sessions = rows("status")
    require(len(sessions) == 3 and {s["alias"] for s in sessions} == set(RUNTIMES), "session roster")
    for s in sessions:
        alias = s["alias"]
        require(s["node_id"] == alias + "-node" and s["network_id"] == net and s["status"] == "idle"
                and s["agent"] == RUNTIMES[alias] and s["resume_id"] == "resume-" + alias, "session identity")
    passed("S3 commander and workers registered")

    expected = {}
    for i, worker in enumerate(WORKERS, 1):
        step = f"S{i+3}"
        other = WORKERS[1] if i == 1 else WORKERS[0]
        task = f"task {i} from commander to {worker}"
        text = f"{worker} completed task {i}"
        sent = call(COMMANDER, "send_task", from_session=COMMANDER, alias=worker, task=task)
        require(sent["ok"] is True, "dispatch to " + worker)
        tid, target = sent["message_id"], sent["actual_to"]
        require(isinstance(tid, str) and tid and tid not in expected and target["alias"] == worker
                and target["to_node_id"] == worker + "-node" and target["network_id"] == net, "dispatch identity")
        expected[tid] = (worker, task, text)
        passed(f"{step} commander sent task to {worker}")

        denied = call(other, "get_inbox", alias=worker)
        require(denied["ok"] is False and denied["error"] == "inbox_identity_mismatch", "foreign inbox read")
        denied = call(other, "send_reply", alias=COMMANDER, from_session=other, text="not mine",
                      status="replied", in_reply_to=tid)
        require(denied["ok"] is False and denied["error"] == "reply_task_not_owned"
                and denied["reply_queued"] is False and denied["in_reply_to"] == tid, "foreign reply")
        denied = call(worker, "send_reply", alias=other, from_session=worker, text="misrouted",
                      status="replied", in_reply_to=tid)
        require(denied["ok"] is False and denied["error"] == "reply_target_mismatch"
                and denied["reply_queued"] is False and denied["in_reply_to"] == tid, "wrong reply target")
        active = [t for t in rows("tasks") if t["task_id"] == tid]
        require(len(active) == 1 and active[0]["status"] == "delivered" and active[0]["result"] is None
                and active[0]["from_name"] == COMMANDER and active[0]["to_name"] == worker
                and active[0]["content"] == task and not inbox(other) and not inbox(COMMANDER), "denied attempt changed task or inbox")
        passed(f"{step} {worker} task ownership enforced")

        msg = single(worker, "task", COMMANDER, task)
        require(msg["task_id"] == msg["id"] == tid, "inbox task ID")
        passed(f"{step} {worker} received task")
        reply = call(worker, "send_reply", alias=COMMANDER, from_session=worker,
                     text=text, in_reply_to=tid, status="replied")
        require(reply["ok"] is True and reply["message_id"] and reply["message_id"] != tid, "reply acceptance")
        passed(f"{step} {worker} replied")
        received = single(COMMANDER, "reply", worker, text)
        require(received["id"] == reply["message_id"], "reply ID")
        acknowledge(COMMANDER, received["id"])
        acknowledge(worker, tid)
        passed(f"{step} commander received {worker} reply and inboxes drained")

    # Only the commander is opted in. A rejected broadcast must enqueue nothing.
    denied = call(WORKERS[0], "broadcast", message="unauthorised notice")
    require(denied["ok"] is False and denied["error"] == "node_permission_denied"
            and denied["reason"] == "broadcast_not_granted" and denied["route"] == "mcp:broadcast"
            and all(not inbox(a) for a in RUNTIMES), "worker broadcast permission")
    passed("S6 worker broadcast denied without delivery")
    notice = "commander broadcast to all workers"
    cast = call(COMMANDER, "broadcast", message=notice)
    require(cast["ok"] is True and cast["recipients"] == len(cast["message_ids"]) == 3
            and len(set(cast["message_ids"])) == 3, "broadcast fan-out")
    passed("S6 broadcast sent")
    delivered = []
    for alias in (*WORKERS, COMMANDER):
        item = single(alias, "broadcast", COMMANDER, notice)
        delivered.append(item["id"])
        passed(f"S6 {alias} got broadcast")
    require(sorted(delivered) == sorted(cast["message_ids"]), "broadcast IDs")

    tasks = rows("tasks")
    require(len(tasks) == 2 and {t["task_id"] for t in tasks} == expected.keys(), "task ID set")
    for t in sorted(tasks, key=lambda t: t["to_name"]):
        worker, task, text = expected[t["task_id"]]
        require(t["network_id"] == net and t["from_name"] == COMMANDER and t["to_name"] == worker
                and t["from_node_id"] == COMMANDER + "-node" and t["to_node_id"] == worker + "-node"
                and t["content"] == task and t["status"] == "replied" and t["result"] == text
                and t["requires_response"] == "reply", "task record for " + worker)
    passed("S7 /api/tasks has complete records")

    events = rows("task_events")
    require({e["task_id"] for e in events} == expected.keys(), "event task ID set")
    for tid, (worker, _, _) in expected.items():
        trace = sorted((e for e in events if e["task_id"] == tid), key=lambda e: e["id"])
        require([(e["to_status"], e["event_type"], e["actor"], e["network_id"]) for e in trace] == [
            ("delivered", "task.send.delivered", COMMANDER, net), ("replied", "task.replied", worker, net),
        ], "event sequence for " + worker)
    passed("S8 /api/task_events has state flow")
    require(not rows("tasks", reg["network_id"]) and not rows("task_events", reg["network_id"]),
            "task history leaked to registration network")
    passed("S8 registration network isolated")


if __name__ == "__main__":
    try:
        main()
    except CheckFailed as error:
        sys.exit(f"FAIL: {error}")
    except Exception as error:
        sys.exit(f"ERROR: {type(error).__name__}")
