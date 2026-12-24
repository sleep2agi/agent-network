"""Exercise the real CLI and a private Hub. Never echo child output or credentials."""
import http.client
import json
import os
import secrets
import sqlite3
import subprocess as sp
import sys
import time
from contextlib import closing, contextmanager
from pathlib import Path

ROOT = Path.cwd().parent
DB = Path.cwd() / "hub.db"
CONFIG = Path.home() / ".anet/config.json"
PROJECT = Path.cwd() / "project"
URL = "http://127.0.0.1:9200"
USER = "sandboxer"
PASSWORD = "Aa1-" + secrets.token_hex(12)


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def cli(*args, rc=0, error=None):
    # A signal, a timeout or a Bun exception is not the expected rejection.
    p = sp.run(["bun", "run", ROOT / "agent-network/bin/cli.ts", *args],
               cwd=PROJECT, stdin=sp.DEVNULL, capture_output=True, text=True, timeout=15)
    action = " ".join(args[:2]) if args[0] in ("node", "network") else args[0]
    check(p.returncode == rc, f"{action} expected rc={rc}, got {p.returncode}")
    lines = (p.stderr + "\n" + p.stdout).splitlines()
    if error:
        check(error in lines, f"{action} missing exact rejection")
    return [line for line in lines if line]


def api(path, status=200, *, body=None, token=None, error=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    with closing(http.client.HTTPConnection("127.0.0.1", 9200, timeout=5)) as conn:
        conn.request("GET" if body is None else "POST", path,
                     None if body is None else json.dumps(body), headers)
        response = conn.getresponse()
        check(response.status == status, f"{path} expected HTTP {status}, got {response.status}")
        data = json.loads(response.read())
    check(data.get("ok") is (error is None), f"{path} wrong ok flag")
    if error:
        check(data.get("error") == error, f"{path} wrong rejection")
        check(not any(k in data for k in ("token", "user", "networks")), f"{path} leaked identity")
    return data


@contextmanager
def hub():
    env = dict(os.environ, HOST="127.0.0.1", PORT="9200", NODE_ENV="test",
               COMMHUB_DB=str(DB), COMMHUB_UPLOADS_DIR=str(Path.cwd() / "uploads"))
    with open("hub.log", "wb") as log:
        proc = sp.Popen(["bun", ROOT / "server/src/index.ts"], env=env,
                        stdin=sp.DEVNULL, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                check(proc.poll() is None, "Hub exited during startup")
                try:
                    api("/health")
                    break
                except ConnectionRefusedError:
                    time.sleep(0.05)
            else:
                raise TimeoutError("health")
            check(DB.is_file(), "missing sandbox database")
            yield
            check(proc.poll() is None, "Hub exited during assertions")
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=5)
            except sp.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise


def state():
    # Ignore access timestamps but detect even an extra session, membership or password reset.
    queries = (
        "SELECT user_id, username, password_hash, role FROM users ORDER BY user_id",
        "SELECT token_id, user_id, network_id, revoked_at FROM api_tokens ORDER BY token_id",
        "SELECT network_id, network_name, owner_id FROM networks ORDER BY network_id",
        "SELECT network_id, user_id, role FROM network_members ORDER BY network_id, user_id",
        "SELECT node_id, node_name, runtime FROM nodes ORDER BY node_id",
    )
    with closing(sqlite3.connect(DB.as_uri() + "?mode=ro", uri=True)) as db:
        identities = [db.execute(q).fetchall() for q in queries]
    files = {p: p.read_bytes() for p in (PROJECT / ".anet/nodes").rglob("*") if p.is_file()}
    return CONFIG.read_bytes(), identities, files


def identity():
    token = json.loads(CONFIG.read_text())["token"]
    check(token.startswith("utok_"), "expected a user credential")
    me = api("/api/auth/me", token=token)
    check(me["user"]["username"] == USER and me["credential"]["kind"] == "user",
          "wrong authenticated identity")
    return token


def reject_registration(name, password, reason):
    before = state()
    api("/api/auth/register", 400, body=dict(username=name, password=password), error=reason)
    cli("register", "--username", name, "--password", password,
        rc=1, error="Registration failed: " + reason)
    check(state() == before, "failed registration changed state")


def exercise():
    PROJECT.mkdir()
    args = ("--username", USER, "--password", PASSWORD)
    check(not CONFIG.exists() and not DB.exists(), "dirty sandbox")
    cli("login", *args, rc=1,
        error="No hub configured. Pass --hub <url> or run 'anet init' first.")
    check(not CONFIG.exists(), "unconfigured login wrote config")
    offline = cli("register", "--hub", URL, *args, rc=1,
                  error="Cannot connect to CommHub server. Is it running?")
    check("  Start: anet hub start" in offline and "  Or check: anet doctor" in offline,
          "missing offline recovery instructions")
    config = json.loads(CONFIG.read_text())
    check(config["hub"] == URL and not config.get("token") and not config.get("user"),
          "offline setup persisted credentials")
    print("PASS 01 offline register rc=1 with recovery hints, no credentials")
    print("PASS 02 login without init rc=1 with setup hint, no config")

    with hub():
        # The first account bootstraps the Hub. Test the normal registration policy as a user.
        api("/api/auth/register", body=dict(username="boot_owner", password=secrets.token_hex(16)))
        cli("register", *args)
        identity()
        before = state()
        wrong = PASSWORD + "x"
        api("/api/auth/login", 401, body=dict(username=USER, password=wrong),
            error="invalid username or password")
        cli("login", "--username", USER, "--password", wrong, rc=1,
            error="❌ Login failed: invalid username or password")
        check(state() == before, "failed login changed state")
        print("PASS 03 wrong password HTTP 401 and rc=1, no new session")

        reject_registration(USER, wrong, "username already taken")
        cli("login", *args)
        token = identity()
        print("PASS 04 duplicate user HTTP 400 and rc=1, original login intact")

        node = PROJECT / ".anet/nodes/dup-node/config.json"
        create = ("create", "dup-node", "--runtime", "claude-code-cli")
        cli("node", *create)
        check(node.is_file() and node.stat().st_size, "missing original node config")
        before = state()
        duplicate = 'Node "dup-node" already exists: .anet/nodes/dup-node/config.json'
        cli(*create, rc=1, error=duplicate)
        cli("node", *create, rc=1, error=duplicate)
        check(state() == before, "duplicate create changed node or credentials")
        print("PASS 05 duplicate node rc=1, config and registration intact")

        def targets():
            return [n["network_id"] for n in api("/api/networks", token=token)["networks"]
                    if n["network_name"] == "delete-me"]

        cli("network", "create", "delete-me")
        ids = targets()
        check(len(ids) == 1 and ids[0], "missing delete fixture")
        before = state()
        # A named, existing target is a successful preview. A missing one is a CLI error.
        preview = cli("network", "delete", "delete-me")
        check(targets() == ids, "unconfirmed delete changed network")
        check(preview == [f'[anet] This will delete network "delete-me" ({ids[0]})',
                          "[anet] Run again with --force to confirm."], "wrong delete preview")
        cli("network", "delete", "no-such-net", rc=1, error='Network "no-such-net" not found.')
        check(state() == before, "delete refusal changed state")
        cli("network", "delete", "delete-me", "--force")
        check(not targets(), "confirmed delete did not remove fixture")
        print("PASS 06 no-force preview rc=0 preserved ID, missing rc=1, confirmed delete worked")

        before = state()
        missing = 'Node "ghost-node" not found. 1 node(s) here: dup-node — anet node ls'
        cli("start", "ghost-node", rc=1, error=missing)
        cli("node", "start", "ghost-node", rc=1, error=missing)
        check(state() == before and not (node.parent.parent / "ghost-node").exists(),
              "missing node start created state")
        print("PASS 07 missing node rc=1, no registration or node directory")

        fake = "utok_" + secrets.token_hex(24)
        api("/api/auth/me", 401, token=fake, error="invalid token")
        cli("login", "--token", fake, rc=1, error="Invalid token: invalid token")
        check(state() == before and identity() == token, "invalid token changed identity")
        print("PASS 08 invalid credential HTTP 401 and rc=1, existing user still valid")

        reject_registration("emptypw", "", "password must be at least 8 characters")
        print("PASS 09 empty password HTTP 400 and rc=1, no account")
        reject_registration("u" * 260, PASSWORD, "username too long (max 50)")
        print("PASS 10 overlong username HTTP 400 and rc=1, no account")


try:
    exercise()
except AssertionError as exc:
    sys.exit("FAIL: " + str(exc))
except Exception as exc:
    # Subprocess exceptions can contain the complete command line.
    sys.exit("ERROR: " + type(exc).__name__)
