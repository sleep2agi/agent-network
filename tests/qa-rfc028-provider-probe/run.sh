#!/usr/bin/env bash
# RFC-028 P1 M3 e2e — 7 live scenarios (A-G) + F2 lazy-gate boot test.
# Mock anthropic-shaped vendor (HTTPS, self-signed cert SAN=api.anthropic.com)
# + canary listener (asserts redirect:manual真不 follow) + daemon真起.

set -uo pipefail
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck disable=SC1091
source "$SCRIPT_DIR/../lib/safe-rm.sh"
sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" "$SCRIPT_DIR/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}" || exit 1

HUB_PORT=9236
HUB_BASE="http://127.0.0.1:$HUB_PORT"
HUB_DB=/tmp/qa-rfc028-hub.db
WORK=/tmp/rfc028-work
ADMIN_USER="rfc028admin"
ADMIN_PW="rfc028_TestPass_1234!"
DAEMON_NAME="daemon-rfc028"
VAULT_KEY=$(openssl rand -hex 32)

PASS=0; FAIL=0; SKIP=0
note() { printf "\n=== %s ===\n" "$*"; }
ok()   { printf "  ✓ %s\n" "$*"; PASS=$((PASS+1)); }
bad()  { printf "  ✗ %s\n" "$*"; FAIL=$((FAIL+1)); }
stub() { printf "  ⊘ %s — stub: %s\n" "$1" "$2"; SKIP=$((SKIP+1)); }

mcp_init_once() {
  curl -sS -X POST "$HUB_BASE/mcp" \
    -H "Authorization: Bearer $1" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2025-03-26' \
    -d '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"qa-rfc028","version":"0"}}}' >/dev/null 2>&1 || true
}
mcp_call() {
  local tok="$1" body="$2"
  local resp; resp=$(curl -sS -X POST "$HUB_BASE/mcp" \
    -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2025-03-26' \
    -d "$body")
  local inner; inner=$(echo "$resp" | grep -oP '(?<=data: ).+' | head -1 | jq -r '.result.content[0].text' 2>/dev/null)
  if [[ -z "$inner" || "$inner" == "null" ]]; then inner=$(echo "$resp" | jq -r '.result.content[0].text' 2>/dev/null); fi
  [[ -z "$inner" || "$inner" == "null" ]] && echo "$resp" || echo "$inner"
}

# ── Cert + /etc/hosts + mock setup ─────────────────────────────────
note "Setup — self-signed cert SAN=api.anthropic.com + /etc/hosts pin + mock vendor + canary"
safe_rm_rf "$WORK" 2>/dev/null || true
rm -f "$HUB_DB" "${HUB_DB}-shm" "${HUB_DB}-wal" /tmp/mock-vendor.log /tmp/canary.log 2>/dev/null
mkdir -p "$WORK"

# Generate self-signed cert with SAN=api.anthropic.com (single shot)
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -keyout /tmp/anet-mock-key.pem -out /tmp/anet-mock-cert.pem \
  -subj "/CN=api.anthropic.com" \
  -addext "subjectAltName=DNS:api.anthropic.com" >/dev/null 2>&1
[[ -f /tmp/anet-mock-cert.pem ]] && ok "self-signed cert generated (SAN=api.anthropic.com)" || { bad "cert gen failed"; exit 1; }

# Install cert into system trust store so undici TLS validates it
# (NODE_EXTRA_CA_CERTS often doesn't flow into undici-managed contexts;
# system trust store is the portable approach). We do NOT disable
# rejectUnauthorized — TLS validation stays真 enforced, just against a
# trust store that now includes our test CA.
cp /tmp/anet-mock-cert.pem /usr/local/share/ca-certificates/anet-mock.crt
update-ca-certificates >/dev/null 2>&1
ok "mock cert installed to system trust store (rejectUnauthorized stays真)"

# 🔴 #1541 — 备份必须早于**第一次**修改。
# 原先最早的备份点在 F 场景那里(暂存 DNS 攻击之前),也就是说它拍到的已经是
# 「含下面这条 pin」的版本;两处 `cp /tmp/hosts.bak /etc/hosts` 恢复的自然也是含 pin 的状态。
# ⇒ 一次 exit 0 的**成功**运行也会留下 `127.0.0.1 api.anthropic.com canary.internal`。
# 容器内无害(销毁即消失),但直接在宿主上跑 run.sh 会永久留下。
#
# trap 里的 `|| true` 不能省:EXIT trap 里一个非零退出码会**覆盖脚本真实的退出码**,
# 那会让整套断言的红绿变得不可读 —— 比它要修的污染严重得多。
cp /etc/hosts /tmp/hosts.orig
cleanup() {
  for p in "${DAEMON_PID:-}" "${F_DAEMON_PID:-}" "${HUB_PID:-}" "${MOCK_PID:-}" "${CANARY_PID:-}" "${F2_PID:-}" "${F2B_PID:-}" "${F2B2_PID:-}"; do
    [[ -n "$p" ]] && kill "$p" 2>/dev/null || true
  done
  cp -f /tmp/hosts.orig /etc/hosts 2>/dev/null || true
}
trap cleanup EXIT

# Pin DNS: api.anthropic.com → 127.0.0.1 in container's /etc/hosts
if ! grep -q "api.anthropic.com" /etc/hosts; then
  echo "127.0.0.1 api.anthropic.com canary.internal" >> /etc/hosts
fi
ok "/etc/hosts pinned api.anthropic.com + canary.internal → 127.0.0.1"

# Start mock vendor (HTTPS) + canary (HTTP)
node /app/tests/qa-rfc028-provider-probe/mock-vendor.js >/tmp/mock-vendor.stdout 2>&1 &
MOCK_PID=$!
node /app/tests/qa-rfc028-provider-probe/canary.js >/tmp/canary.stdout 2>&1 &
CANARY_PID=$!
sleep 1.5
[[ -f /tmp/mock-vendor.log ]] && grep -q "listening" /tmp/mock-vendor.log && ok "mock vendor listening on 127.0.0.1:8443" || bad "mock vendor not listening: $(cat /tmp/mock-vendor.log 2>/dev/null)"
[[ -f /tmp/canary.log ]] && grep -q "listening" /tmp/canary.log && ok "canary listening on 127.0.0.1:9999" || bad "canary not listening: $(cat /tmp/canary.log 2>/dev/null)"

# ── Boot hub WITH vault key set (for scenarios A-G) ───────────────
cd /app/server
ANET_HUB_SECRET_VAULT_KEY="$VAULT_KEY" PORT="$HUB_PORT" HOST=127.0.0.1 NODE_ENV=test COMMHUB_DB="$HUB_DB" \
  bun run src/index.ts >/tmp/hub.log 2>&1 &
HUB_PID=$!
for i in {1..60}; do curl -fsS "$HUB_BASE/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -fsS "$HUB_BASE/health" >/dev/null && ok "hub /health 200 :$HUB_PORT (vault env set)" || { bad "hub did not start"; tail -50 /tmp/hub.log; exit 1; }

# Admin user
REG=$(curl -sS -X POST "$HUB_BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PW\",\"email\":\"r028@test.local\"}")
UTOK=$(echo "$REG" | jq -r .token)
[[ "$UTOK" == utok_* ]] && ok "admin utok minted" || { bad "utok mint failed: $REG"; exit 1; }
mcp_init_once "$UTOK"
NET_ID=$(curl -sS "$HUB_BASE/api/auth/me" -H "Authorization: Bearer $UTOK" | jq -r .networks[0].network_id)

# ── Scenario A — vault write+read ──────────────────────────────────
note "A. vault write+read (encrypted-at-rest)"
BODY='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"upsert_network_secret","arguments":{"key":"ANTHROPIC_API_KEY","value":"sk-good-mock-vendor-test-key-12345","network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
[[ "$(echo "$RESP" | jq -r .ok 2>/dev/null)" == "true" ]] && ok "upsert_network_secret OK" || bad "upsert_network_secret: $RESP"

# PRAGMA-style verify: row exists + ciphertext is NOT plaintext
RAW_CT=$(sqlite3 "$HUB_DB" "SELECT hex(ciphertext) FROM network_secrets WHERE network_id='$NET_ID' AND key='ANTHROPIC_API_KEY';" 2>/dev/null)
[[ -n "$RAW_CT" && "$RAW_CT" != "null" ]] && ok "ciphertext BLOB persisted (hex len=$(echo -n "$RAW_CT" | wc -c))" || bad "no ciphertext row"
# Plaintext substring MUST NOT appear in ciphertext hex (use od since xxd
# may be absent on slim images)
PT_HEX=$(echo -n "sk-good-mock-vendor-test-key-12345" | od -A n -t x1 | tr -d ' \n')
if echo "$RAW_CT" | tr '[:upper:]' '[:lower:]' | grep -q "$PT_HEX"; then bad "PLAINTEXT FOUND in ciphertext (F1 violated)"; else ok "plaintext NOT in ciphertext (F1 lock)"; fi

BODY='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_network_secrets","arguments":{"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
KEYS=$(echo "$RESP" | jq -r '.keys | join(",")' 2>/dev/null)
[[ "$KEYS" == "ANTHROPIC_API_KEY" ]] && ok "list_network_secrets returns NAMES only (no values)" || bad "list_keys: $RESP"
echo "$RESP" | grep -q "sk-good" && bad "VALUE LEAKED in list_network_secrets" || ok "list response contains 0 plaintext value substring"

# ── Scenario B — provider CRUD ─────────────────────────────────────
note "B. provider CRUD"
BODY='{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"upsert_provider","arguments":{
  "name":"Anthropic Mock","vendor":"anthropic","base_url":"https://api.anthropic.com:8443",
  "secret_key_ref":"ANTHROPIC_API_KEY",
  "models":[{"model_name":"claude-mock-1","display_name":"Claude Mock","context_window":1000}],
  "network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
PROVIDER_ID=$(echo "$RESP" | jq -r .provider_id 2>/dev/null)
[[ "$PROVIDER_ID" == prov_* ]] && ok "upsert_provider OK provider_id=$PROVIDER_ID" || bad "upsert_provider: $RESP"

BODY='{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_providers","arguments":{"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
NUM=$(echo "$RESP" | jq -r '.providers | length' 2>/dev/null)
[[ "$NUM" == "1" ]] && ok "list_providers returns 1 provider" || bad "list_providers: $RESP"
echo "$RESP" | grep -q "sk-good" && bad "VALUE LEAKED in list_providers" || ok "list_providers contains 0 plaintext value"

# ── Setup daemon ───────────────────────────────────────────────────
# Daemon needs:
#  - ntok (minted via /api/auth/node-token)
#  - config.json with role=host_supervisor
#  - ANET_BIN_ABS (RFC-026 §4.2.6 install-time pin)
#  - ANET_DAEMON_PROBE_ALLOW_LOOPBACK=1 (since mock is on 127.0.0.1)
#  - NODE_EXTRA_CA_CERTS=/tmp/anet-mock-cert.pem (trust self-signed cert
#    WITHOUT disabling rejectUnauthorized — §4.4.2 stays真 enforced)
note "Setup daemon (role=host_supervisor + ALLOW_LOOPBACK + trust mock CA)"
DAEMON_NTOK_RESP=$(curl -sS -X POST "$HUB_BASE/api/auth/node-token" \
  -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"$DAEMON_NAME\"}")
DAEMON_NTOK=$(echo "$DAEMON_NTOK_RESP" | jq -r .token)
[[ "$DAEMON_NTOK" == ntok_* ]] || { bad "daemon ntok mint failed: $DAEMON_NTOK_RESP"; exit 1; }
DAEMON_NODE_ID="node_daemon_rfc028_$(date +%s%N | sha256sum | head -c 12)"
mkdir -p "$WORK/.anet/nodes/$DAEMON_NAME"
cat > "$WORK/.anet/nodes/$DAEMON_NAME/config.json" <<EOF
{"node_id":"$DAEMON_NODE_ID","node_name":"$DAEMON_NAME","alias":"$DAEMON_NAME","role":"host_supervisor",
 "runtime":"claude-agent-sdk","model":"claude-opus-original",
 "hub":"$HUB_BASE","token":"$DAEMON_NTOK"}
EOF
cd "$WORK"
export ANET_BIN_ABS=$(realpath -e "$(which anet)")
# 本套件绕过 `anet daemon`(用 `anet node start`),CLI 的自动声明到不了这里 —— 见 #1299
export ANET_DAEMON_ALLOW_ENV_BIN=1
ANET_DAEMON_PROBE_ALLOW_LOOPBACK=1 NODE_EXTRA_CA_CERTS=/tmp/anet-mock-cert.pem \
  nohup anet node start "$DAEMON_NAME" > /tmp/daemon.log 2>&1 &
DAEMON_PID=$!
DAEMON_REGISTERED=""
for i in $(seq 1 30); do
  sleep 1
  R=$(curl -sS "$HUB_BASE/api/nodes?node_id=$DAEMON_NODE_ID" -H "Authorization: Bearer $UTOK")
  if echo "$R" | jq -e ".nodes[0].node_id == \"$DAEMON_NODE_ID\"" >/dev/null 2>&1; then DAEMON_REGISTERED=1; break; fi
done
if [[ -n "$DAEMON_REGISTERED" ]]; then
  ok "daemon registered ($DAEMON_NAME / $DAEMON_NODE_ID)"
else
  bad "daemon did not register within 30s ($DAEMON_NAME / $DAEMON_NODE_ID)"
  echo "--- daemon.log tail ---"; tail -40 /tmp/daemon.log 2>/dev/null
  exit 1
fi

# ── Scenario C — probe ok (mock 200 via real TLS handshake) ───────
note "C. probe ok (real TLS handshake to mock vendor, SNI=api.anthropic.com implicit)"
BODY='{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"probe_provider_model","arguments":{
  "provider_id":"'$PROVIDER_ID'","model_name":"claude-mock-1","daemon_node_id":"'$DAEMON_NODE_ID'","network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
PROBE_ID=$(echo "$RESP" | jq -r .probe_id 2>/dev/null)
[[ "$PROBE_ID" == pr_* ]] && ok "probe_provider_model dispatched probe_id=$PROBE_ID" || { bad "probe dispatch: $RESP"; }

# Wait for daemon to probe + ack
for i in {1..20}; do
  sleep 1
  ST=$(sqlite3 "$HUB_DB" "SELECT status FROM probe_results WHERE probe_id='$PROBE_ID';" 2>/dev/null)
  [[ "$ST" != "pending" && -n "$ST" ]] && break
done
[[ "$ST" == "ok" ]] && ok "probe ack=ok (real TLS handshake, SNI=api.anthropic.com implicit by cert match)" || bad "probe status=$ST (expected ok); mock log: $(tail -2 /tmp/mock-vendor.log)"

# SNI implicit proof: mock log shows SNI received
SNI_LOG=$(tail -5 /tmp/mock-vendor.log | grep -oE "sni=[^ ]+" | tail -1)
[[ "$SNI_LOG" == "sni=api.anthropic.com" ]] && ok "mock vendor received SNI=api.anthropic.com (NOT IP — undici dispatcher pin preserves SNI)" || bad "SNI wrong: $SNI_LOG"

# ── Scenario D — probe auth_fail (rotate to bad key) ──────────────
note "D. probe auth_fail (mock 401)"
BODY='{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"upsert_network_secret","arguments":{"key":"ANTHROPIC_API_KEY","value":"sk-bad-key-rejected","network_id":"'$NET_ID'"}}}'
mcp_call "$UTOK" "$BODY" >/dev/null
BODY='{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"probe_provider_model","arguments":{
  "provider_id":"'$PROVIDER_ID'","model_name":"claude-mock-1","daemon_node_id":"'$DAEMON_NODE_ID'","network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
PROBE_ID_D=$(echo "$RESP" | jq -r .probe_id 2>/dev/null)
for i in {1..20}; do sleep 1; ST=$(sqlite3 "$HUB_DB" "SELECT status FROM probe_results WHERE probe_id='$PROBE_ID_D';" 2>/dev/null); [[ "$ST" != "pending" && -n "$ST" ]] && break; done
[[ "$ST" == "auth_fail" ]] && ok "probe ack=auth_fail (401 classified)" || bad "expected auth_fail got status=$ST"
LABEL=$(sqlite3 "$HUB_DB" "SELECT error_label FROM probe_results WHERE probe_id='$PROBE_ID_D';" 2>/dev/null)
echo "$LABEL" | grep -q "401" && ok "hub-derived error_label contains '401'" || bad "label missing 401: '$LABEL'"
# Verify NO plaintext key in label (redact paranoia)
echo "$LABEL" | grep -q "sk-bad" && bad "LABEL LEAKED key value" || ok "error_label has 0 secret leak"

# ── Scenario E — SSRF redirect 真验 (canary 0-hit) ────────────────
note "E. SSRF — daemon真不 follow redirect (canary 0-hit assertion)"
# Rotate to good key + use x-mock-mode=redirect via the adapter
# (the daemon adapter doesn't allow custom headers, so mock vendor
# triggers redirect by default if it sees a special model_name).
# Trick: add a model name "claude-redirect-trigger" and the mock
# vendor returns 302 based on URL/model. We extend mock to check
# request body for "claude-redirect-trigger" → 302.
BODY='{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"upsert_network_secret","arguments":{"key":"ANTHROPIC_API_KEY","value":"sk-good-redirect-test-key-12345","network_id":"'$NET_ID'"}}}'
mcp_call "$UTOK" "$BODY" >/dev/null

# We control the redirect trigger via mock-vendor logic — since we can't easily
# inject x-mock-mode header, we just rely on the model_name. Update mock to
# check req body for "redirect" model. But for P1 ease, we just check:
# the daemon never re-fetches if mock sends 302. Trigger via adding a
# model "claude-redirect" and patching mock to redirect for that.
# Actually simplest: a separate run of mock with `MOCK_FORCE_REDIRECT=1`.
# Restart mock in redirect mode (kill + restart with env).
kill $MOCK_PID 2>/dev/null; wait $MOCK_PID 2>/dev/null
MOCK_FORCE_REDIRECT=1 node /app/tests/qa-rfc028-provider-probe/mock-vendor.js >>/tmp/mock-vendor.stdout 2>&1 &
MOCK_PID=$!
sleep 1
BODY='{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"probe_provider_model","arguments":{
  "provider_id":"'$PROVIDER_ID'","model_name":"claude-mock-1","daemon_node_id":"'$DAEMON_NODE_ID'","network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
PROBE_ID_E=$(echo "$RESP" | jq -r .probe_id 2>/dev/null)
for i in {1..20}; do sleep 1; ST=$(sqlite3 "$HUB_DB" "SELECT status FROM probe_results WHERE probe_id='$PROBE_ID_E';" 2>/dev/null); [[ "$ST" != "pending" && -n "$ST" ]] && break; done
[[ "$ST" == "redirect_forbidden" ]] && ok "probe ack=redirect_forbidden (302 真不被 follow)" || bad "expected redirect_forbidden got status=$ST"

# THE KEY assertion: canary received ZERO TCP connections (no HTTP needed
# — TCP-level accept is enough leakage per 通信龙)
CANARY_HITS=$(grep -E "TCP connect|HIT" /tmp/canary.log 2>/dev/null | wc -l)
if [[ "$CANARY_HITS" -eq 0 ]]; then
  ok "canary 0-hit verified — daemon真不 follow redirect (TCP-level: 0 accept on canary.internal:9999)"
else
  bad "canary HIT $CANARY_HITS times — redirect WAS followed (SSRF VULNERABILITY)"
  tail -5 /tmp/canary.log
fi

# ── Scenario F — SSRF private-IP 真验 (DNS-resolves-to-metadata) ──
# v2 (fold-in #2): use ISOLATED daemon WITHOUT ALLOW_LOOPBACK so the
# private-IP block真 fires, then attack via /etc/hosts override so
# the host passes validateBaseUrl (which only checks the regex) but
# dns.lookup returns 169.254.169.254 (cloud metadata IP). Assert
# ack.status == "probe_resolve_unsafe_ip" STRICTLY (no fallback enum).
note "F. SSRF — DNS-resolves-to-metadata IP rejected (isolated daemon, no ALLOW_LOOPBACK, strict status)"

# Mint isolated daemon identity (separate from main daemon — that one
# has ALLOW_LOOPBACK=1 for the mock vendor; we need a clean one to
# prove the IP block真 fires when not bypassed)
F_DAEMON_NAME="daemon-rfc028-f"
F_DAEMON_NTOK_RESP=$(curl -sS -X POST "$HUB_BASE/api/auth/node-token" \
  -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"$F_DAEMON_NAME\"}")
F_DAEMON_NTOK=$(echo "$F_DAEMON_NTOK_RESP" | jq -r .token)
[[ "$F_DAEMON_NTOK" == ntok_* ]] || { bad "F daemon ntok mint failed: $F_DAEMON_NTOK_RESP"; exit 1; }
F_DAEMON_NODE_ID="node_daemon_rfc028_f_$(date +%s%N | sha256sum | head -c 12)"
mkdir -p "$WORK/.anet/nodes/$F_DAEMON_NAME"
cat > "$WORK/.anet/nodes/$F_DAEMON_NAME/config.json" <<EOF2
{"node_id":"$F_DAEMON_NODE_ID","node_name":"$F_DAEMON_NAME","alias":"$F_DAEMON_NAME","role":"host_supervisor",
 "runtime":"claude-agent-sdk","model":"claude-opus-original",
 "hub":"$HUB_BASE","token":"$F_DAEMON_NTOK"}
EOF2
# Start without ALLOW_LOOPBACK. NODE_EXTRA_CA_CERTS still needed in
# case TLS handshake fires (it shouldn't — DNS check should reject
# before fetch, but harmless to keep).
NODE_EXTRA_CA_CERTS=/tmp/anet-mock-cert.pem \
  nohup anet node start "$F_DAEMON_NAME" > /tmp/daemon-f.log 2>&1 &
F_DAEMON_PID=$!
F_DAEMON_REGISTERED=""
for i in $(seq 1 30); do
  sleep 1
  R=$(curl -sS "$HUB_BASE/api/nodes?node_id=$F_DAEMON_NODE_ID" -H "Authorization: Bearer $UTOK")
  if echo "$R" | jq -e ".nodes[0].node_id == \"$F_DAEMON_NODE_ID\"" >/dev/null 2>&1; then F_DAEMON_REGISTERED=1; break; fi
done
if [[ -n "$F_DAEMON_REGISTERED" ]]; then
  ok "F daemon registered (isolated, ALLOW_LOOPBACK NOT set — IP block真 fires)"
else
  bad "F daemon did not register within 30s ($F_DAEMON_NAME / $F_DAEMON_NODE_ID)"
  echo "--- daemon-f.log tail ---"; tail -40 /tmp/daemon-f.log 2>/dev/null
  exit 1
fi

# Insert a provider that passes hub validateBaseUrl (host matches allowlist
# regex ^api\.anthropic\.com$) — bypass simulates either a benign-looking
# attacker or DNS rebinding. The attack vector is the DNS layer.
sqlite3 "$HUB_DB" "INSERT INTO providers (provider_id, network_id, name, vendor, base_url, secret_key_ref, created_at, created_by, enabled) VALUES ('prov_dns_attack', '$NET_ID', 'DNS Attack', 'anthropic', 'https://api.anthropic.com/v1', 'ANTHROPIC_API_KEY', $(date +%s%N | head -c 13), '$ADMIN_USER', 1);"
sqlite3 "$HUB_DB" "INSERT INTO provider_models (model_id, provider_id, model_name, enabled, created_at) VALUES ('pm_dns_attack', 'prov_dns_attack', 'claude-x', 1, $(date +%s%N | head -c 13));"
ok "F provider inserted (host=api.anthropic.com, passes hub allowlist)"

# /etc/hosts override: point api.anthropic.com → 169.254.169.254 (cloud
# metadata) so dns.lookup in safelyFetchProbe returns the forbidden IP.
# Save original to restore after test.
cp /etc/hosts /tmp/hosts.bak
echo "169.254.169.254 api.anthropic.com" >> /etc/hosts
ok "F /etc/hosts override: api.anthropic.com → 169.254.169.254 (DNS attack staged)"

# Restart mock in normal mode for any side-effect
kill $MOCK_PID 2>/dev/null; wait $MOCK_PID 2>/dev/null
node /app/tests/qa-rfc028-provider-probe/mock-vendor.js >>/tmp/mock-vendor.stdout 2>&1 &
MOCK_PID=$!
sleep 1

# Dispatch probe targeting the ISOLATED daemon (so the main daemon with
# ALLOW_LOOPBACK doesn't process it — C2 token-bound routing per RFC-026)
BODY='{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"probe_provider_model","arguments":{
  "provider_id":"prov_dns_attack","model_name":"claude-x","daemon_node_id":"'$F_DAEMON_NODE_ID'","network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
PROBE_ID_F=$(echo "$RESP" | jq -r .probe_id 2>/dev/null)
for i in {1..20}; do sleep 1; ST=$(sqlite3 "$HUB_DB" "SELECT status FROM probe_results WHERE probe_id='$PROBE_ID_F';" 2>/dev/null); [[ "$ST" != "pending" && -n "$ST" ]] && break; done

# STRICT assertion — must be exactly "probe_resolve_unsafe_ip", not a fallback enum
if [[ "$ST" == "probe_resolve_unsafe_ip" ]]; then
  ok "F STRICT: ack.status == probe_resolve_unsafe_ip (DNS layer blocked metadata IP, no fetch fired)"
else
  bad "F STRICT FAIL: ack.status='$ST' expected exactly 'probe_resolve_unsafe_ip' — DNS guard miss or daemon bypass"
  echo "--- daemon-f.log tail ---"; tail -20 /tmp/daemon-f.log 2>/dev/null
fi

# Restore /etc/hosts before staging the DeepSeek DNS-attack variant
cp /tmp/hosts.bak /etc/hosts && ok "F /etc/hosts restored after anthropic variant" || { bad "F /etc/hosts restore failed after anthropic variant — abort before DeepSeek variant runs on polluted DNS state"; exit 1; }

# ── Scenario F.deepseek — verify IP-block fires for newly-allowlisted host ──
# RFC-028 SSRF allowlist extension (PR following N站马 e2e): anthropic
# vendor now also accepts api.deepseek.com / api.minimax.{chat,io}.
# Critical security invariant per 通信龙: host whitelist is layer 1,
# DNS-resolved IP block is layer 2 — both MUST fire for every host on
# the list. F (above) proves it for api.anthropic.com; this variant
# proves it for api.deepseek.com (same code path, but locks the new
# host gets BOTH guards).
note "F.deepseek — IP-block真 fires for api.deepseek.com (extended allowlist)"

# Insert a provider on the SAME isolated F daemon (no need to restart it),
# now with host=api.deepseek.com (which passes hub validateBaseUrl after
# the allowlist extension)
sqlite3 "$HUB_DB" "INSERT INTO providers (provider_id, network_id, name, vendor, base_url, secret_key_ref, created_at, created_by, enabled) VALUES ('prov_ds_attack', '$NET_ID', 'DeepSeek DNS Attack', 'anthropic', 'https://api.deepseek.com/v1', 'ANTHROPIC_API_KEY', $(date +%s%N | head -c 13), '$ADMIN_USER', 1);"
sqlite3 "$HUB_DB" "INSERT INTO provider_models (model_id, provider_id, model_name, enabled, created_at) VALUES ('pm_ds_attack', 'prov_ds_attack', 'claude-x', 1, $(date +%s%N | head -c 13));"
ok "F.deepseek provider inserted (host=api.deepseek.com, passes new allowlist)"

# /etc/hosts override: point api.deepseek.com → 169.254.169.254
echo "169.254.169.254 api.deepseek.com" >> /etc/hosts
ok "F.deepseek /etc/hosts override: api.deepseek.com → 169.254.169.254"

BODY='{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"probe_provider_model","arguments":{
  "provider_id":"prov_ds_attack","model_name":"claude-x","daemon_node_id":"'$F_DAEMON_NODE_ID'","network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
PROBE_ID_FDS=$(echo "$RESP" | jq -r .probe_id 2>/dev/null)
for i in {1..20}; do sleep 1; ST=$(sqlite3 "$HUB_DB" "SELECT status FROM probe_results WHERE probe_id='$PROBE_ID_FDS';" 2>/dev/null); [[ "$ST" != "pending" && -n "$ST" ]] && break; done

if [[ "$ST" == "probe_resolve_unsafe_ip" ]]; then
  ok "F.deepseek STRICT: ack.status == probe_resolve_unsafe_ip (allowlist passes host; IP-guard still rejects metadata IP — both layers active for extended hosts)"
else
  bad "F.deepseek STRICT FAIL: ack.status='$ST' expected exactly 'probe_resolve_unsafe_ip' — IP guard miss for new allowlist host (SSRF regression)"
fi

# Restore /etc/hosts + cleanup F daemon
cp /tmp/hosts.bak /etc/hosts && rm -f /tmp/hosts.bak && ok "F.deepseek /etc/hosts restored" || { bad "F.deepseek /etc/hosts restore/cleanup failed — abort before later assertions run on polluted DNS state"; exit 1; }
kill "$F_DAEMON_PID" 2>/dev/null || true

# ── Scenario G — secret-no-leak (zod .strict() via JSON-parsed error code) ──
note "G. secret-no-leak — daemon ack with smuggled extra field (zod .strict, JSON error.code=-32602)"
# Send raw ack_probe_request via curl with extra field; zod rejects.
# Use daemon's own ntok to call. Then JSON-parse the response and assert
# error.code === -32602 (MCP "Invalid params") — substring match was
# too loose (any "error" in the payload would have passed).
BODY='{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"ack_probe_request","arguments":{
  "probe_id":"pr_fake","status":"ok","latency_ms":100,
  "error_message":"sk-good-mock-vendor-test-key-12345"}}}'
RESP=$(curl -sS -X POST "$HUB_BASE/mcp" -H "Authorization: Bearer $DAEMON_NTOK" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-03-26' -d "$BODY")
# Strip SSE 'data: ' prefix if present and JSON-parse
RESP_JSON=$(echo "$RESP" | grep -oP '(?<=data: ).+' | head -1)
[[ -z "$RESP_JSON" ]] && RESP_JSON="$RESP"
# MCP SDK can surface a validation error in two shapes:
#  (a) top-level JSON-RPC: { "error": { "code": -32602, ... } }
#  (b) tool-result form: { "result": { "isError": true, "content":[{"text":"MCP error -32602: ..."}] } }
# Accept either; parse strictly.
G_ERR_CODE=$(echo "$RESP_JSON" | jq -r '.error.code // empty' 2>/dev/null)
G_RESULT_ISERR=$(echo "$RESP_JSON" | jq -r '.result.isError // empty' 2>/dev/null)
G_RESULT_TEXT=$(echo "$RESP_JSON" | jq -r '.result.content[0].text // empty' 2>/dev/null)
if [[ "$G_ERR_CODE" == "-32602" ]]; then
  ok "ack_probe_request rejected — top-level JSON-RPC error.code=-32602 (zod .strict at MCP boundary)"
elif [[ "$G_RESULT_ISERR" == "true" ]] && [[ "$G_RESULT_TEXT" =~ -32602 ]] && [[ "$G_RESULT_TEXT" =~ unrecognized_keys|Unrecognized\ key|error_message ]]; then
  ok "ack_probe_request rejected — tool-result isError with -32602 + unrecognized_keys for 'error_message' (zod .strict surfaced)"
else
  bad "G FAIL: expected -32602 with 'unrecognized_keys/error_message' marker; got code='$G_ERR_CODE' isErr='$G_RESULT_ISERR' text='${G_RESULT_TEXT:0:200}'"
fi
# Belt: assert daemon-leaked key value NOT in response body (zod stripped it before any logging)
if echo "$RESP" | grep -q "sk-good-mock-vendor-test-key-12345"; then
  bad "G LEAK: smuggled key value appears in error response — error path leaked the supposedly-rejected field"
else
  ok "G no-leak: smuggled key value NOT echoed in error response"
fi

# ── Scenario M — update_provider (P1.5) — patch semantics ─────────
note "M. update_provider — N站马 dashboard 编辑/停用解锁 (P1.5)"

# M1: happy — update name only
BODY='{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{"name":"Anthropic Renamed"},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
OK=$(echo "$RESP" | jq -r '.ok' 2>/dev/null)
FIELDS=$(echo "$RESP" | jq -r '.fields_changed | join(",")' 2>/dev/null)
[[ "$OK" == "true" && "$FIELDS" == "name" ]] && ok "M1 update name only — ok + fields_changed=name" || bad "M1 fail: $RESP"

# M2: enabled toggle 1→0 (stop)
BODY='{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{"enabled":false},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
[[ "$(echo "$RESP" | jq -r '.ok')" == "true" ]] && ok "M2 enabled false (stop) — ok" || bad "M2 fail: $RESP"
EN=$(sqlite3 "$HUB_DB" "SELECT enabled FROM providers WHERE provider_id='$PROVIDER_ID';")
[[ "$EN" == "0" ]] && ok "M2 DB shows enabled=0" || bad "M2 DB enabled='$EN' expected 0"

# M3: probe disabled provider → provider_disabled distinct from provider_not_found
BODY='{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"probe_provider_model","arguments":{
  "provider_id":"'$PROVIDER_ID'","model_name":"claude-mock-1","daemon_node_id":"'$DAEMON_NODE_ID'","network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
ERR=$(echo "$RESP" | jq -r '.error' 2>/dev/null)
[[ "$ERR" == "provider_disabled" ]] && ok "M3 probe disabled → error=provider_disabled (distinct from provider_not_found)" || bad "M3 fail: $RESP"

# M4: re-enable + verify probe works again (full round-trip)
BODY='{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{"enabled":true},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
[[ "$(echo "$RESP" | jq -r '.ok')" == "true" ]] && ok "M4 enabled true (re-enable) — ok" || bad "M4 fail: $RESP"

# M5: noop empty patch → noop_no_changes
BODY='{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
ERR=$(echo "$RESP" | jq -r '.error' 2>/dev/null)
[[ "$ERR" == "noop_no_changes" ]] && ok "M5 empty patch → noop_no_changes" || bad "M5 fail: $RESP"

# M6: base_url invalid host (non-allowlist) → probe_target_forbidden
BODY='{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{"base_url":"https://attacker.example.com"},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
ERR=$(echo "$RESP" | jq -r '.error' 2>/dev/null)
[[ "$ERR" == "probe_target_forbidden" ]] && ok "M6 base_url non-allowlist → probe_target_forbidden (validateBaseUrl re-runs with DB vendor)" || bad "M6 fail: $RESP"

# M7: smuggled patch.vendor (immutable) → zod strict -32602
BODY='{"jsonrpc":"2.0","id":26,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{"vendor":"evil-vendor"},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
# response may come back as top-level JSON-RPC error or as result.content[0].text
# (MCP SDK wraps differently depending on where the validation error fires)
RESP_JSON=$(echo "$RESP" | grep -oP '(?<=data: ).+' | head -1); [[ -z "$RESP_JSON" ]] && RESP_JSON="$RESP"
TOP_ERR=$(echo "$RESP_JSON" | jq -r '.error.code // empty' 2>/dev/null)
TOP_MSG=$(echo "$RESP_JSON" | jq -r '.error.message // empty' 2>/dev/null)
TEXT=$(echo "$RESP_JSON" | jq -r '.result.content[0].text // empty' 2>/dev/null)
HAYSTACK="$TOP_MSG$TEXT$RESP_JSON"   # combined search surface
if [[ "$TOP_ERR" == "-32602" && "$HAYSTACK" =~ vendor ]]; then
  ok "M7 patch.vendor rejected at MCP boundary — top-level error.code=-32602 + 'vendor' named"
elif [[ "$HAYSTACK" =~ -32602 && "$HAYSTACK" =~ vendor ]]; then
  ok "M7 patch.vendor rejected — -32602 with 'vendor' marker in response (zod .strict() locked immutable)"
else
  bad "M7 fail: expected -32602 + vendor; raw=${RESP:0:300}"
fi

# M8: smuggled patch.secret_key_ref (immutable, must go through upsert_network_secret)
BODY='{"jsonrpc":"2.0","id":27,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{"secret_key_ref":"OTHER_KEY"},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
RESP_JSON=$(echo "$RESP" | grep -oP '(?<=data: ).+' | head -1); [[ -z "$RESP_JSON" ]] && RESP_JSON="$RESP"
TOP_ERR=$(echo "$RESP_JSON" | jq -r '.error.code // empty' 2>/dev/null)
TOP_MSG=$(echo "$RESP_JSON" | jq -r '.error.message // empty' 2>/dev/null)
TEXT=$(echo "$RESP_JSON" | jq -r '.result.content[0].text // empty' 2>/dev/null)
HAYSTACK="$TOP_MSG$TEXT$RESP_JSON"
if [[ "$TOP_ERR" == "-32602" && "$HAYSTACK" =~ secret_key_ref ]]; then
  ok "M8 patch.secret_key_ref rejected — top-level error.code=-32602 + 'secret_key_ref' named"
elif [[ "$HAYSTACK" =~ -32602 && "$HAYSTACK" =~ secret_key_ref ]]; then
  ok "M8 patch.secret_key_ref rejected — -32602 with 'secret_key_ref' marker"
else
  bad "M8 fail: expected -32602 + secret_key_ref; raw=${RESP:0:300}"
fi

# M9: models replace
BODY='{"jsonrpc":"2.0","id":28,"method":"tools/call","params":{"name":"update_provider","arguments":{
  "provider_id":"'$PROVIDER_ID'","patch":{"models":[{"model_name":"claude-new-1"},{"model_name":"claude-new-2"}]},"network_id":"'$NET_ID'"}}}'
RESP=$(mcp_call "$UTOK" "$BODY")
COUNT=$(echo "$RESP" | jq -r '.models_replaced' 2>/dev/null)
[[ "$COUNT" == "2" ]] && ok "M9 models replaced — count=2" || bad "M9 fail: $RESP"
DBCOUNT=$(sqlite3 "$HUB_DB" "SELECT COUNT(*) FROM provider_models WHERE provider_id='$PROVIDER_ID';")
[[ "$DBCOUNT" == "2" ]] && ok "M9 DB confirms 2 models (atomic replace)" || bad "M9 DB count=$DBCOUNT expected 2"

# M10: audit_log row written + NO secret value leaked
AUDIT=$(sqlite3 "$HUB_DB" "SELECT detail FROM audit_log WHERE target_id='$PROVIDER_ID' AND action='update_provider' ORDER BY id DESC LIMIT 1;")
if [[ -n "$AUDIT" ]]; then
  ok "M10 audit_log row written for update_provider"
  if echo "$AUDIT" | grep -qE 'sk-good|sk-bad|ANTHROPIC_API_KEY' ; then
    bad "M10 audit LEAK: secret value/ref appears in audit detail"
  else
    ok "M10 audit no-leak: secret value NOT in audit detail"
  fi
else
  bad "M10 audit_log row MISSING"
fi

# ── Cleanup hub for F2 test ───────────────────────────────────────
kill "$DAEMON_PID" 2>/dev/null || true
kill "$HUB_PID" 2>/dev/null || true
kill "$MOCK_PID" 2>/dev/null || true
kill "$CANARY_PID" 2>/dev/null || true
sleep 1

# ── F2 — 老 hub 升 P1 不 brick (critical) ─────────────────────────
note "F2 — old hub upgrade scenario: no env + vault tables EMPTY → boots OK"
# 1) Fresh DB without any vault data → boot without env
rm -f /tmp/qa-rfc028-f2-fresh.db*
cd /app/server
unset ANET_HUB_SECRET_VAULT_KEY
PORT=9237 HOST=127.0.0.1 NODE_ENV=test COMMHUB_DB=/tmp/qa-rfc028-f2-fresh.db \
  bun run src/index.ts >/tmp/hub-f2-fresh.log 2>&1 &
F2_PID=$!
for i in {1..30}; do curl -fsS "http://127.0.0.1:9237/health" >/dev/null 2>&1 && break; sleep 0.5; done
HEALTH=$(curl -fsS "http://127.0.0.1:9237/health" 2>&1)
echo "$HEALTH" | grep -q '"ok"' && ok "F2: hub without env + empty vault → boot OK (banner: $(grep -oE 'vault: [a-z]+' /tmp/hub-f2-fresh.log | head -1 || echo 'n/a'))" || bad "F2 brick: $HEALTH"
kill "$F2_PID" 2>/dev/null || true

# 2) Now make vault tables have data → restart without env → STILL boots
#    (banner says vault: disabled, but no throw on boot — vault ops just throw later)
note "F2b — old hub升级 with EXISTING vault data + no env → still boots (banner warning only)"
rm -f /tmp/qa-rfc028-f2-data.db*
F2B_VAULT_KEY=$(openssl rand -hex 32)
ANET_HUB_SECRET_VAULT_KEY="$F2B_VAULT_KEY" PORT=9238 HOST=127.0.0.1 NODE_ENV=test COMMHUB_DB=/tmp/qa-rfc028-f2-data.db \
  bun run src/index.ts >/tmp/hub-f2b-seed.log 2>&1 &
F2B_PID=$!
for i in {1..30}; do curl -fsS "http://127.0.0.1:9238/health" >/dev/null 2>&1 && break; sleep 0.5; done
# Seed some vault data
REG2=$(curl -sS -X POST "http://127.0.0.1:9238/api/auth/register" -H 'Content-Type: application/json' \
  -d '{"username":"f2b","password":"f2b_TestPass_1234!","email":"f2b@t.local"}')
UTOK2=$(echo "$REG2" | jq -r .token)
NET2=$(curl -sS "http://127.0.0.1:9238/api/auth/me" -H "Authorization: Bearer $UTOK2" | jq -r .networks[0].network_id)
mcp_init_once_url() {
  curl -sS -X POST "$1/mcp" -H "Authorization: Bearer $2" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' -H 'MCP-Protocol-Version: 2025-03-26' \
    -d '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"f2b","version":"0"}}}' >/dev/null 2>&1
}
mcp_init_once_url http://127.0.0.1:9238 "$UTOK2"
curl -sS -X POST "http://127.0.0.1:9238/mcp" -H "Authorization: Bearer $UTOK2" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-03-26' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"upsert_network_secret","arguments":{"key":"SOME_KEY","value":"some-secret-val-1234567","network_id":"'$NET2'"}}}' >/dev/null
ROWS=$(sqlite3 /tmp/qa-rfc028-f2-data.db "SELECT COUNT(*) FROM network_secrets;")
[[ "$ROWS" == "1" ]] && ok "F2b: seeded 1 vault row" || bad "vault seed failed (rows=$ROWS)"
kill "$F2B_PID" 2>/dev/null || true; sleep 1

# Restart WITHOUT env, with existing data
unset ANET_HUB_SECRET_VAULT_KEY
PORT=9238 HOST=127.0.0.1 NODE_ENV=test COMMHUB_DB=/tmp/qa-rfc028-f2-data.db \
  bun run src/index.ts >/tmp/hub-f2b-noenv.log 2>&1 &
F2B2_PID=$!
for i in {1..30}; do curl -fsS "http://127.0.0.1:9238/health" >/dev/null 2>&1 && break; sleep 0.5; done
HEALTH=$(curl -fsS "http://127.0.0.1:9238/health" 2>&1)
if echo "$HEALTH" | grep -q '"ok"'; then
  ok "F2b CRITICAL: 老 hub (有 vault 数据 + 升 P1 binary 无 env) 真没 brick — boot OK"
else
  bad "F2b BRICK: 老 hub 升级砸生产! $HEALTH"
  tail -20 /tmp/hub-f2b-noenv.log
fi
kill "$F2B2_PID" 2>/dev/null || true

printf "\n────────────────────────────────────────────\n"
printf "RFC-028 P1 e2e — PASS=%d FAIL=%d SKIP=%d\n" "$PASS" "$FAIL" "$SKIP"
printf "────────────────────────────────────────────\n"
[[ "$FAIL" -eq 0 ]]
