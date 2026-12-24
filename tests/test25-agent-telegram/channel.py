"""Real Hub, CLI and agent-node with just the Telegram HTTPS origin on loopback."""
import http.client
import json
import os
from pathlib import Path
import secrets
import ssl
import sqlite3
import subprocess as sp
import sys
import threading
import time
from urllib.parse import urlsplit, parse_qs
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

WORK = Path.cwd()
ROOT = WORK.parent
DB = WORK / "hub.db"
HOST = "127.0.0.1"
HUB = f"http://{HOST}:9200"
NAME = "tg-bot"
NODE = WORK / ".anet/nodes" / NAME
CONFIG = NODE / "config.json"
CHANNEL = NODE / "channels/telegram"
BOT = secrets.token_hex(20)


class Failed(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Failed(reason)


def passed(label):
    print("PASS " + label, flush=True)


def api(path, token=None, body=None, status=(200, 201)):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    conn = http.client.HTTPConnection(HOST, 9200, timeout=5)
    try:
        conn.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body), headers)
        res = conn.getresponse()
        require(res.status in status, f"{path.split('?')[0]} HTTP {res.status}")
        return json.loads(res.read())
    finally:
        conn.close()


def wait_for(child, stage, ready):
    end = time.monotonic() + 18
    while time.monotonic() < end:
        if child.poll() is not None:
            raise RuntimeError(stage + " exited")
        try:
            if ready():
                return
        except ConnectionError:
            pass
        time.sleep(0.1)
    raise TimeoutError(stage)


@contextmanager
def service(name, *args, **env):
    with open(name + ".log", "wb") as log:
        child = sp.Popen(["bun", "--no-install", *args], stdout=log, stderr=log,
                         stdin=sp.DEVNULL, env={**os.environ, **env})
        try:
            yield child
            require(child.poll() is None, name + " terminated early")
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=8)
                except sp.TimeoutExpired:
                    child.kill()
                    child.wait()
                    raise TimeoutError(name + " shutdown")


def cli(*args, rc=0):
    cmd = ["bun", "--no-install", ROOT / "agent-network/bin/cli.ts", *args]
    result = sp.run(cmd, stdin=sp.DEVNULL, capture_output=True, text=True, timeout=18, umask=0o022)
    require(result.returncode == rc, f"{args[0]} exit {result.returncode}, expected {rc}")
    return result.stdout + "\n" + result.stderr


def main():
    with service("hub", ROOT / "server/src/index.ts", HOST=HOST, PORT="9200", NODE_ENV="test",
                 COMMHUB_DB=str(DB), COMMHUB_UPLOADS_DIR=str(WORK / "uploads")) as hub:
        wait_for(hub, "Hub", lambda: api("/health")["ok"] is True)
        require(DB.is_file(), "isolated database")
        passed("S1 server started")
        exercise()


def register():
    owner = api("/api/auth/register", body={"username": "tguser", "password": secrets.token_urlsafe(24)})
    user, net = owner["token"], owner["network_id"]
    require(owner["ok"] is True and user.startswith("utok_") and net.startswith("net_"), "owner registration")
    passed("S2 user registered")
    issued = api("/api/auth/node-token", user, {"network_id": net, "node_name": NAME})
    require(issued["ok"] is True and issued["token"].startswith("ntok_"), "node credential issuance")
    scope(user, net, issued["token"])
    passed("S2 ntok created")
    home = Path.home() / ".anet"
    home.mkdir(exist_ok=True)
    (home / "config.json").write_text(json.dumps({
        "hub": HUB, "token": user, "user": owner["user"], "network_id": net, "network_name": "default",
    }))
    return user, net


def scope(user, net, key):
    me = api("/api/auth/me", key)
    cred = me["credential"]
    require(me["ok"] is True and cred["kind"] == "node" and cred["node_alias"] == NAME
            and cred["network_id"] == me["current_network"] == net and cred["acts_as_owner"] is False
            and key != user, "node identity or scope")
    denied = api("/api/auth/tokens", key, status=(403,))
    require(denied["ok"] is False and denied["error"] == "user_token_required", "node has user authority")


def issued():
    with closing(sqlite3.connect(DB.as_uri() + "?mode=ro", uri=True)) as db:
        return set(db.execute("SELECT token_id FROM api_tokens")), {row[0] for row in db.execute("SELECT node_id FROM nodes")}


@contextmanager
def telegram():
    # Only Telegram is simulated. Keep request paths private, including on failure.
    calls, offsets = [], []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, result):
            body = json.dumps({"ok": True, "result": result}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.path == f"/bot{BOT}/getMe":
                calls.append("getMe")
                self.respond({"id": 42, "username": "fakebot", "first_name": "Fake Bot"})
            elif self.path == f"/bot{BOT}/setMessageReaction":
                calls.append("reaction")
                self.respond(True)
            else:
                calls.append("unexpected")
                self.send_error(404)

        def do_GET(self):
            url = urlsplit(self.path)
            params = parse_qs(url.query)
            if url.path != f"/bot{BOT}/getUpdates" or params.get("timeout") != ["30"]:
                calls.append("unexpected")
                self.send_error(404)
                return
            offsets.append(params.get("offset"))
            if len(offsets) == 1:
                # This private sender is deliberately outside the CLI's allowlist.
                self.respond([{"update_id": 40, "message": {
                    "message_id": 7, "from": {"id": 998}, "chat": {"id": 998, "type": "private"},
                    "text": "offline fixture",
                }}])
            else:
                time.sleep(0.1)
                try:
                    self.respond([])
                except (ConnectionError, ssl.SSLEOFError):
                    pass  # The node can close an outstanding poll on shutdown.

    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(ROOT / "mock.crt", ROOT / "mock.key")
    with ThreadingHTTPServer((HOST, 9443), Handler) as server:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield calls, offsets
        finally:
            server.shutdown()
            thread.join()


def exercise():
    user, net = register()
    # http-api was retired. Keep the original command as a fail-closed control.
    before = issued()
    refused = cli("create", NAME, "--runtime", "http-api", rc=1)
    require('Refusing to create node: unsupported runtime "http-api"; expected one of:' in refused
            and not NODE.exists() and issued() == before, "retired runtime or partial creation")
    passed("S3 retired http-api rejected without writes")

    created = cli("create", NAME, "--runtime", "codex-sdk")
    profile = json.loads(CONFIG.read_text())
    key = profile["token"]
    require('Created node "tg-bot" (codex-sdk)' in created and profile["node_name"] == NAME
            and profile["runtime"] == "codex-sdk" and profile["hub"] == HUB and profile["network_id"] == net
            and key.startswith("ntok_") and key not in created and user not in created, "node creation")
    passed("S3 anet node create tg-bot succeeded")
    scope(user, net, key)
    require(issued()[1] - before[1] == {profile["node_id"]}, "registered node ID")
    passed("S3 CLI credential bound without user authority")

    def add():
        out = cli("channel", "add", "telegram", NAME, "--bot-token", BOT, "--allow", "999")
        require('telegram channel added to "tg-bot"' in out and str(CHANNEL) in out
                and all(value not in out for value in (user, key, BOT)), "channel feedback")

    add()
    passed("S4 anet channel add telegram succeeded")
    env = CHANNEL / ".env"
    require(env.is_file() and not env.is_symlink() and (CHANNEL / "inbox").is_dir(), "channel files")
    passed("S5 .env exists")
    # Check before startup. The node itself repairs permissions when loading .env.
    require(env.stat().st_mode & 0o777 == 0o600, "channel mode")
    passed("S5 .env mode is 600")
    require(env.read_text() == f"TELEGRAM_BOT_TOKEN={BOT}\n", "bot configuration")
    passed("S5 private bot configuration persisted")
    access = json.loads((CHANNEL / "access.json").read_text())
    require(access == {"dmPolicy": "allowlist", "allowFrom": ["999"], "groups": {}, "pending": {}},
            "Telegram access policy")
    passed("S6 access.json contains allowlist")
    cfg = json.loads(CONFIG.read_text())
    require(profile["channels"] == ["server:commhub"] and cfg == {**profile, "channels": ["server:commhub", "telegram"]},
            "channel attachment changed identity or channels")
    passed("S7 config.json channels includes telegram")
    add()
    require(json.loads(CONFIG.read_text()) == cfg and json.loads((CHANNEL / "access.json").read_text()) == access
            and env.stat().st_mode & 0o777 == 0o600 and env.read_text() == f"TELEGRAM_BOT_TOKEN={BOT}\n",
            "repeated registration")
    passed("S7 repeated channel add is idempotent")
    run_node(user, net, cfg)


def run_node(user, net, cfg):
    def session():
        data = api(f"/api/status?network_id={net}&include_node_id=1", user)
        rows = data["sessions"]
        require(data["ok"] is True and len(rows) == 1, "session count")
        row = rows[0]
        require(row["node_id"] == cfg["node_id"] and row["alias"] == NAME and row["network_id"] == net
                and row["config_path"] == str(CONFIG) and row["agent"] == "agent-node:codex", "Hub identity")
        return row

    def ready():
        if "SSE connected" not in log.read_text() or len(offsets) < 2:
            return False
        # The next poll can arrive while the message handler is persisting the cursor.
        try:
            json.loads(state.read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            return False
        return True

    state = CHANNEL / "state.json"
    log = WORK / "node.log"
    with telegram() as (calls, offsets):
        with service("node", "--preload", ROOT / "loopback.ts", ROOT / "agent-node/src/cli.ts",
                     "--config", CONFIG, "--alias", NAME, "--log-level", "debug",
                     NODE_EXTRA_CA_CERTS=str(ROOT / "mock.crt")) as child:
            wait_for(child, "Telegram polling and Hub connection", ready)
            text = log.read_text()
            require("Telegram bot: @fakebot (Fake Bot)" in text and f"Telegram polling: {CHANNEL}" in text,
                    "Telegram startup log")
            passed("S8 agent-node startup log shows telegram")
            require(calls.count("getMe") == 1 and calls[0] == "getMe" and offsets[0] == ["0"], "HTTPS bootstrap")
            passed("S8 real getMe and initial getUpdates")
            require("[telegram] DENY: sender id=998 username=(none) not in allowFrom" in text
                    and "unexpected" not in calls, "non-member sender")
            passed("S8 sender outside the allowlist denied")
            require(json.loads(state.read_text())["offset"] == 41
                    and all(value == ["41"] for value in offsets[1:]), "poll cursor")
            passed("S8 consumed update and advanced cursor")
            row = session()
            require(row["status"] == "idle" and json.loads(row["channels"]) == cfg["channels"],
                    "online Telegram status")
            passed("S9 status shows tg-bot online with telegram channel")
        require(child.returncode == 0 and session()["status"] == "offline", "offline on shutdown")
        require("unexpected" not in calls, "unexpected Telegram request")
        passed("S9 same node offline on graceful shutdown")


if __name__ == "__main__":
    try:
        main()
    except Failed as error:
        sys.exit(f"FAIL: {error}")
    except Exception as error:
        # Never echo command arguments, HTTP responses or logs.
        frame = error.__traceback__
        while frame.tb_next:
            frame = frame.tb_next
        sys.exit(f"ERROR: {type(error).__name__} in {frame.tb_frame.f_code.co_name} line {frame.tb_lineno}")
