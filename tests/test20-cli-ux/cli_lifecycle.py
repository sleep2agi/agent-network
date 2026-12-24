"""Test the real CLI against a fresh loopback Hub. Never echo command lines or credentials."""
import http.client
import json
import os
import re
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
USER = "uxuser"


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def cli(*args, rc=0):
    result = sp.run(["bun", "run", ROOT / "agent-network/bin/cli.ts", *args],
                    cwd=PROJECT, stdin=sp.DEVNULL, capture_output=True, text=True, timeout=15)
    check(result.returncode == rc, f"{args[0]} expected rc={rc}, got {result.returncode}")
    return result.stdout + "\n" + result.stderr


def config():
    return json.loads(CONFIG.read_text())


def api(path, token=None, *, body=None, method=None, status=200, error=None, label=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    with closing(http.client.HTTPConnection("127.0.0.1", 9200, timeout=5)) as conn:
        conn.request(method or ("GET" if body is None else "POST"), path,
                     None if body is None else json.dumps(body), headers)
        response = conn.getresponse()
        check(response.status == status, f"{label or path} expected HTTP {status}, got {response.status}")
        data = json.loads(response.read())
    check(data.get("ok") is (error is None), f"{path} wrong ok flag")
    if error:
        check(data.get("error") == error, f"{path} wrong rejection")
        check(not any(k in data for k in ("token", "tokens", "user", "networks")), "identity disclosure")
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


def help_and_version():
    top = cli("--help")
    check(all("anet " + hint in top for hint in ("node create", "node start", "network ls", "doctor")),
          "incomplete top-level help")
    print("PASS 01 main help lists node, network and diagnostic actions")

    networks = cli("network", "--help")
    check("Usage: anet network <command>" in networks and all(
        re.search(r"(?m)^\s+" + cmd + r"\s", networks) for cmd in ("ls", "create", "use", "info", "rename")),
        "incomplete network help")
    print("PASS 02 network help includes selection and rename")

    tokens = cli("token", "--help")
    check(all(hint in tokens for hint in ("Usage: anet token", "ls ", "create <name>",
                                         "create --name <name>", "revoke <token-id>")), "incomplete token help")
    print("PASS 03 token help distinguishes names from revocation IDs")

    check("See: anet node create --help" in cli("create", "--help"), "missing canonical help link")
    create = cli("node", "create", "--help")
    check(all(hint in create for hint in ("Usage: anet node create", "--runtime", "--model", "--tools",
                                         "codex-sdk", "claude-code-cli")), "incomplete create help")
    print("PASS 04 alias leads to canonical create options")

    version = json.loads((ROOT / "agent-network/package.json").read_text())["version"]
    check("anet v" + version in cli("-v").splitlines(), "CLI version differs from package")
    print("PASS 05 version matches the installed source package")


def network_lifecycle(token, uid, other):
    def lookup(name):
        nets = api("/api/networks", token)["networks"]
        matches = [n for n in nets if n["network_name"] == name]
        check(len(matches) == 1 and matches[0]["owner_id"] == uid and matches[0]["member_role"] == "owner",
              "network missing, ambiguous or wrong owner")
        return matches[0]["network_id"]

    initial = lookup(USER)
    result = cli("network", "create", "test-net")
    nid = lookup("test-net")
    check(nid != initial and f'[anet] Network "test-net" created ({nid})' in result, "create ID mismatch")
    print("PASS 06 created a distinct network owned by the CLI user")

    listing = cli("network", "ls")
    check(re.search(rf"(?m)^\s*⭐ {USER}\s+\(owner\)\s+{initial[:12]} ← current$", listing)
          and re.search(rf"(?m)^\s*⭐ test-net\s+\(owner\)\s+{nid[:12]}$", listing), "wrong owner or selection")
    print("PASS 07 list distinguishes owner and current network")

    check(f'Switched to network "test-net" ({nid[:12]})' in cli("network", "use", "test-net"), "switch hint")
    check(config().get("network_id") == nid and config()["network_name"] == "test-net", "selection not saved")
    print("PASS 08 switch persisted the selected network ID and name")

    info = cli("network", "info")
    check(all(re.search(rf"(?m)^\s*{field}:\s+{value}$", info)
              for field, value in (("Network", "test-net"), ("ID", nid), ("Owner", uid))), "network info mismatch")
    print("PASS 09 info matches the selected ID and owner")

    api("/api/networks/" + nid, other, method="PUT", body={"name": "not-owner"},
        status=400, error="not your network")
    check(lookup("test-net") == nid, "non-owner renamed network")
    check('Renamed "test-net" → "new-name"' in cli("network", "rename", "test-net", "new-name"), "rename hint")
    check(lookup("new-name") == config().get("network_id") == nid, "rename changed identity")
    check(config()["network_name"] == "new-name", "stale local name after rename")
    check("test-net" not in cli("network", "ls"), "stale network listing")
    print("PASS 10 non-owner denied and owner rename retained the ID")
    return nid


def issued_state():
    # Read identities only. A refusal must not leave a partial node or a usable new credential.
    with closing(sqlite3.connect(DB.as_uri() + "?mode=ro", uri=True)) as db:
        tokens = set(db.execute("SELECT token_id, user_id, network_id FROM api_tokens"))
        nodes = set(db.execute("SELECT node_id, alias, network_id, owner_user_id FROM nodes"))
        return tokens, nodes


def credentials(token, uid, other, nid, password):
    def identity(key, label=None):
        me = api("/api/auth/me", key, label=label)
        check(me["user"]["user_id"] == uid and me["credential"]["kind"] == "user", "wrong user identity")

    def issue(*name):
        output = cli("token", "create", *name)
        keys = re.findall(r"Token created: (atok_[0-9a-f]{32})\b", output)
        ids = re.findall(r"(?m)^\s*ID:\s+(tok_[a-z0-9]+)$", output)
        check(len(keys) == len(ids) == 1 and "Name: " + name[-1] in output
              and "it won't be shown again" in output, "missing one-time token, ID or notice")
        identity(keys[0])
        return ids[0], keys[0]

    # The Hub returns a business rejection with HTTP 200 for a non-member mint.
    before = issued_state()
    api("/api/auth/tokens", other, body={"network_id": nid, "name": "denied"},
        error="not a member of this network")
    check(issued_state() == before, "non-member mint leaked state")
    tid, key = issue("my-tok")
    print("PASS 11 non-member mint denied and named API credential verified")

    listing = cli("token", "ls")
    rows = [t for t in api("/api/auth/tokens", token)["tokens"] if t["token_id"] == tid]
    check(len(rows) == 1 and rows[0]["name"] == "my-tok" and rows[0]["network_id"] is None,
          "wrong token metadata")
    check(re.search(rf"(?m)^\s*{tid}\s+my-tok\s+", listing)
          and not re.search(r"[aun]tok_[0-9a-f]{32}", listing), "wrong or unmasked token listing")
    print("PASS 12 token list pairs name with ID without exposing credentials")

    check("Failed: token not found" in cli("token", "revoke", "my-tok", rc=1).splitlines(), "name accepted as ID")
    api("/api/auth/tokens/" + tid, other, method="DELETE", status=404, error="token not found")
    identity(key)
    check(f"Token {tid} revoked" in cli("token", "revoke", tid), "missing revoke confirmation")
    api("/api/auth/me", key, status=401, error="invalid token")
    check(tid not in cli("token", "ls") and config()["token"] == token, "revocation changed wrong identity")
    identity(token)
    print("PASS 13 name and foreign revoke denied, owner revoke by ID invalidated access")

    # Distinguish a browser login from a CLI/script credential under the default password policy.
    browser = api("/api/auth/login", body={"username": USER, "password": password})["token"]
    kept_id, kept = issue("--name", "keep-control")
    replacement = "Bb2!" + secrets.token_hex(16)
    output = cli("passwd", "--old-password", password, "--new-password", replacement)
    current = config()["token"]
    check("Password changed successfully." in output and "Login token rotated and saved." in output
          and current != token, "password change did not rotate CLI login")
    for stale in (token, browser):
        api("/api/auth/me", stale, status=401, error="invalid token")
    identity(current)
    identity(kept, "retained script credential")
    check(kept_id in output and kept not in output, "kept token report")
    api("/api/auth/login", body={"username": USER, "password": password},
        status=401, error="invalid username or password")
    identity(api("/api/auth/login", body={"username": USER, "password": replacement})["token"])
    print("PASS 14 password rotated login, revoked browser session and kept script access")


def nodes(uid, nid):
    root = PROJECT / ".anet/nodes"

    def create(name, runtime, *command):
        out = cli(*command, name, "--runtime", runtime)
        check(f'Created node "{name}" ({runtime}) in network "new-name"' in out, "wrong creation feedback")
        saved = json.loads((root / name / "config.json").read_text())
        check(saved["node_name"] == name and saved["runtime"] == runtime
              and saved["network_id"] == nid and saved["hub"] == URL, "wrong node settings")
        key = saved.get("token", "")
        check(key.startswith("ntok_") and key not in out, "missing or exposed node credential")
        me = api("/api/auth/me", key)
        cred = me["credential"]
        check(cred["node_alias"] == name, "Hub alias differs from local node")
        check((saved["node_id"], name, nid, uid) in issued_state()[1], "wrong registered node ID or owner")
        check(cred["kind"] == "node" and cred["acts_as_owner"] is False
              and me["user"]["user_id"] == uid and cred["network_id"] == me["current_network"] == nid
              and [n["network_id"] for n in me["networks"]] == [nid], "node identity or scope mismatch")
        api("/api/auth/tokens", key, status=403, error="user_token_required")
        api("/api/networks/" + nid, key, method="PUT", body={"name": "not-owner"},
            status=403, error="user_token_required")
        return saved["node_id"]

    first = create("bot-a", "codex-sdk", "create")
    check(first, "missing first node ID")
    print("PASS 15 Codex node bound to selected network without user authority")

    before = issued_state()
    refused = cli("create", "bot-b", "--runtime", "http-api", rc=1)
    check('Refusing to create node: unsupported runtime "http-api"; expected one of:' in refused,
          "missing unsupported runtime diagnostic")
    check(not (root / "bot-b").exists() and issued_state() == before, "rejected runtime created state")
    second = create("bot-b", "claude-code-cli", "node", "create")
    check(second and first != second, "duplicate node ID")
    print("PASS 16 unsupported HTTP runtime rejected without writes, supported second node has its own ID")

    listing = cli("ls")
    for name, runtime in (("bot-a", "codex-sdk"), ("bot-b", "claude-code-cli")):
        check(len(re.findall(rf"(?m)^\s*{name}\s+{runtime}\s+offline\s", listing)) == 1, "wrong node list")
    print("PASS 17 list shows both offline nodes with the correct runtimes")

    info = cli("info", "bot-a")
    for field, value in (("Node", "bot-a"), ("node_id", first), ("runtime", "codex-sdk"), ("hub", URL)):
        check(re.search(rf"(?m)^\s*{field}:\s+{re.escape(value)}$", info), "node info mismatch")
    print("PASS 18 node details match stored ID, runtime and Hub")


def exercise():
    PROJECT.mkdir()
    password = "Aa1!" + secrets.token_hex(16)
    with hub():
        # Reserve bootstrap privileges for a separate account.
        api("/api/auth/register", body={"username": "boot_owner", "password": "Zz3!" + secrets.token_hex(16)})
        cli("init", "--hub", URL)
        check(config()["hub"] == URL and not config().get("token"), "init did not persist Hub")
        args = ("--username", USER, "--password", password)
        check(f"Registered and logged in as {USER}" in cli("register", *args), "registration feedback")
        registered = config()
        uid = registered["user"]["user_id"]
        check(f"Logged in as {USER}" in cli("login", *args), "login feedback")
        token = config()["token"]
        check(token != registered["token"], "login did not issue a fresh credential")
        me = api("/api/auth/me", token)
        check(token.startswith("utok_") and me["user"]["user_id"] == uid and me["user"]["role"] == "user"
              and me["user"]["username"] == USER, "expected a normal CLI user")
        other = api("/api/auth/register", body={"username": "outsider", "password": "Zz3!" + secrets.token_hex(16)})["token"]
        help_and_version()
        nid = network_lifecycle(token, uid, other)
        credentials(token, uid, other, nid, password)
        nodes(uid, nid)


try:
    exercise()
except AssertionError as exc:
    sys.exit("FAIL: " + str(exc))
except Exception as exc:
    # Subprocess exceptions can contain the complete command line.
    sys.exit("ERROR: " + type(exc).__name__)
