#!/usr/bin/env bash
# CLI > environment > project > global > defaults for ordinary settings.
# Credentials deliberately prefer the scoped node token, then global, then env.
set -euo pipefail
umask 077
PASS=0
FAIL=0
pass() { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }
check() {
  if grep -Eq "$1" "$work/node.log"; then pass "$2"; else fail "$2"; fi
}

work=$(mktemp -d "${TMPDIR:-/tmp}/config-priority.XXXXXXXX")
mkdir -p "$work/project" "$work/defaults" "$HOME/.anet"
stop() {
  [[ -n "$1" ]] || return 0
  kill "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}
cleanup() {
  local rc=$?
  stop "${NODE_PID:-}"
  stop "${PROBE_PID:-}"
  stop "${HUB_PID:-}"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' TERM
(cd /app/server && exec bun run src/index.ts) &
HUB_PID=$!
for _ in $(seq 1 100); do
  curl -fsS http://127.0.0.1:9200/health >/dev/null 2>&1 && break
  sleep 0.2
done
curl -fsS http://127.0.0.1:9200/health >/dev/null
cd "$work/project"

# V3 creates must authenticate before they can request a node credential.
curl -fsS -X POST http://127.0.0.1:9200/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"cfg-user","password":"cfg-test-password"}' >/dev/null
anet login --hub http://127.0.0.1:9200 --username cfg-user --password cfg-test-password </dev/null >"$work/test313-login.log"
global="$HOME/.anet/config.json"
if ! python3 -c 'import json,sys
c=json.load(open(sys.argv[1])); assert c["token"].startswith("utok_") and c["network_id"]' "$global"; then
  fail "login bootstrap missing"
  exit 1
fi
anet node create cfg-test --runtime codex-sdk --model test-model </dev/null >"$work/test313-create.log"
cfg=".anet/nodes/cfg-test/config.json"

# Read the startup fields, then reap the process before reusing its config.
# Keep the actual alias created by anet so the #203 mismatch guard stays on.
probe() {
  local alias=$1
  shift
  : >"$work/node.log"
  : >"$work/sources"
  timeout -k 1 8 agent-node --alias "$alias" "$@" >"$work/node.log" 2>&1 &
  NODE_PID=$!
  for _ in $(seq 1 120); do
    if grep -Fq '  hub:' "$work/node.log" && [[ -z "${WIRE:-}" || -s "$work/sources" ]]; then break; fi
    kill -0 "$NODE_PID" 2>/dev/null || break
    sleep 0.05
  done
  stop "$NODE_PID"
  NODE_PID=
  grep -Fq '  hub:' "$work/node.log" || { fail "agent-node startup"; exit 1; }
}

echo "1. Global hub fallback..."
# Remove only the hub recorded by create, preserving the actual project and node identity.
python3 - "$cfg" "$global" <<'PY'
import json,sys
p,g=sys.argv[1:]
c=json.load(open(p))
c.pop("hub",None)
json.dump(c,open(p,"w"))
json.dump({"hub":"http://global-host:9200","token":"fixture-global"},open(g,"w"))
PY
probe cfg-test --config "$cfg"
check 'hub: +http://global-host:9200 ' "hub fallback to global"

echo "2. Project overrides global..."
python3 -c 'import json,sys
p=sys.argv[1]; c=json.load(open(p)); c["hub"]="http://proj:9200"; json.dump(c,open(p,"w"))' "$cfg"
probe cfg-test --config "$cfg"
check 'hub: +http://proj:9200 ' "project hub overrides global"

echo "3. Env overrides project..."
COMMHUB_URL=http://env:9200 RUNTIME=claude-agent-sdk MODEL=env-model probe cfg-test --config "$cfg"
check 'hub: +http://env:9200 ' "COMMHUB_URL env overrides project"
check 'runtime: +claude .*claude-agent-sdk' "RUNTIME env overrides config"
check 'model: +env-model( |$)' "MODEL env overrides config"

echo "4. CLI overrides env..."
COMMHUB_URL=http://env:9200 RUNTIME=codex-sdk MODEL=env-model probe cfg-test \
  --config "$cfg" --hub http://cli:9200 --runtime claude-agent-sdk --model cli-model
check 'hub: +http://cli:9200 ' "CLI --hub overrides env"
check 'runtime: +claude .*claude-agent-sdk' "CLI --runtime overrides env"
check 'model: +cli-model( |$)' "CLI --model overrides env"

echo "5. Token priority..."
# Compare the real requests to three dummy values. Record source labels only.
python3 - "$work" <<'PY' >"$work/probe.log" 2>&1 &
import http.server,sys
from pathlib import Path
root=Path(sys.argv[1])
labels={"Bearer fixture-"+s:s for s in ("project","global","env")}
class Observer(http.server.BaseHTTPRequestHandler):
    def observe(self):
        if "Authorization" in self.headers:
            with (root/"sources").open("a") as out:
                print(labels.get(self.headers["Authorization"],"unexpected"),file=out)
        self.send_response(401)
        self.end_headers()
    do_GET=do_POST=do_PUT=do_DELETE=observe
    def log_message(self,*args): pass
with http.server.HTTPServer(("127.0.0.1",0),Observer) as server:
    (root/"port").write_text(str(server.server_port))
    server.serve_forever()
PY
PROBE_PID=$!
for _ in $(seq 1 50); do [[ -s "$work/port" ]] && break; sleep 0.05; done
address="http://127.0.0.1:$(cat "$work/port")"
wire() {
  python3 - "$cfg" "$global" "$address" "$1" <<'PY'
import json,sys
p,g,addr,source=sys.argv[1:]
for path,name in [(p,"project"), (g,"global")]:
    data=json.load(open(path))
    data["hub"]=addr
    if source==name or (source=="project" and name=="global"):
        data["token"]="fixture-"+name
    else:
        data.pop("token",None)
    json.dump(data,open(path,"w"))
PY
  COMMHUB_TOKEN=fixture-env WIRE=1 probe cfg-test --config "$cfg"
  if grep -Fq '(auth)' "$work/node.log" && [[ "$(sort -u "$work/sources")" == "$1" ]]; then
    pass "$2"
  else
    fail "$2"
  fi
}
wire project "project token used"
wire global "token fallback to global"
wire env "COMMHUB_TOKEN env fallback without stored credentials"

echo "6. Alias priority..."
COMMHUB_ALIAS=env-alias probe cfg-test --config "$cfg"
check 'alias: +cfg-test \[from: --alias flag\]' "CLI --alias overrides env"

echo "7. Default values..."
echo '{}' >"$global"
cd "$work/defaults"
mkdir -p .anet/nodes/def-test
echo '{"alias":"def-test","node_id":"n_00000000","node_name":"def-test"}' >.anet/nodes/def-test/config.json
probe def-test
check 'runtime: +claude .*claude-agent-sdk' "default runtime = claude-agent-sdk"
check 'hub: +http://127\.0\.0\.1:9200 ' "default hub = 127.0.0.1:9200"
check 'hub: .*\(no auth!\)' "default: no auth"

echo "8. anet node create token inheritance..."
cd "$work/project"
anet login --hub http://127.0.0.1:9200 --username cfg-user --password cfg-test-password </dev/null >"$work/test313-relogin.log"
anet node create inherit-test --runtime codex-sdk </dev/null >"$work/test313-inherit-create.log"
if python3 - "$global" <<'PY'
import json,stat,sys
from pathlib import Path
g=json.load(open(sys.argv[1]))
p=Path(".anet/nodes/inherit-test/config.json")
c=json.loads(p.read_text())
assert g["token"].startswith("utok_") and g["network_id"] == c["network_id"]
assert c["token"].startswith("ntok_") and c["token"] != g["token"]
assert stat.S_IMODE(p.stat().st_mode)==0o600
PY
then
  pass "node stores scoped ntok, not global user token"
else
  fail "node config did not store a distinct scoped token"
fi

echo "  Results: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
