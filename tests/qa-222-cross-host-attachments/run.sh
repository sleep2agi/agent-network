#!/usr/bin/env bash
# Issue #222 cross-host attachment fetch e2e.
#
# Drives the real hub /api/upload + /api/files/<id> HTTP endpoints
# against the agent-side `resolveAttachmentToLocalPath` (via `bun -e`
# direct invocation, so we don't need a real LLM in the loop). Proves:
#   - file_id present → real HTTP GET pulls bytes to local cache,
#     chmod 600, atomic write
#   - cache hit on second call (one authenticated metadata probe, no second blob download)
#   - size cap refuses before materialization
#   - cross-tenant file, metadata and populated cache access are rejected
#   - path-only compatibility inside trusted roots
#   - sweeper purges cache files past TTL

set -uo pipefail
[[ ${SOURCE_COMMIT:-} =~ ^[0-9a-f]{40}$ && ${RUNSH_BLOB:-} =~ ^[0-9a-f]{40}$ ]] || {
  echo "FAIL: build with SOURCE_COMMIT and RUNSH_BLOB" >&2
  exit 1
}
actual=$( { printf 'blob %d\0' "$(wc -c < "$0")"; cat "$0"; } | sha1sum | cut -d' ' -f1 )
[[ "$actual" == "$RUNSH_BLOB" ]] || { echo "FAIL: run.sh blob mismatch" >&2; exit 1; }
echo "source_commit=$SOURCE_COMMIT runsh_blob=$actual"

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck disable=SC1091
source "$SCRIPT_DIR/../lib/safe-rm.sh"

HUB_PORT=9238
HUB_BASE="http://127.0.0.1:$HUB_PORT"
HUB_DB=/tmp/qa-222-hub.db
HUB_UPLOADS=/tmp/qa-222-hub-uploads
ADMIN_USER="qa222admin"
ADMIN_PW="qa222_TestPass_1234!"
STRANGER_USER="qa222stranger"
STRANGER_PW="qa222_Stranger_5678!"
NODE_ALIAS="qa222-agent"
CACHE_DIR=/tmp/qa-222-agent-cache

PASS=0; FAIL=0
note() { printf "\n=== %s ===\n" "$*"; }
ok()   { printf "  ✓ %s\n" "$*"; PASS=$((PASS+1)); }
bad()  { printf "  ✗ %s\n" "$*"; FAIL=$((FAIL+1)); }

# ── 0. boot hub with isolated uploads root ────────────────────────
note "0. boot hub + register admin + mint ntok for agent"
safe_rm_rf "$HUB_UPLOADS" "$CACHE_DIR" 2>/dev/null || true
rm -f "$HUB_DB" "${HUB_DB}-shm" "${HUB_DB}-wal" 2>/dev/null
mkdir -p "$HUB_UPLOADS" "$CACHE_DIR"
cd /app/server
PORT="$HUB_PORT" HOST=127.0.0.1 NODE_ENV=test COMMHUB_DB="$HUB_DB" COMMHUB_UPLOADS_DIR="$HUB_UPLOADS" \
  bun run src/index.ts >/tmp/hub-222.log 2>&1 &
HUB_PID=$!
trap 'kill "$HUB_PID" 2>/dev/null || true' EXIT
curl --retry 12 --retry-connrefused --retry-delay 1 --max-time 3 -fsS "$HUB_BASE/health" >/dev/null 2>&1 \
  && ok "hub /health 200 :$HUB_PORT" || { bad "hub did not start"; exit 1; }

REG=$(curl -sS -X POST "$HUB_BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PW\",\"email\":\"a222@test.local\"}")
UTOK=$(echo "$REG" | jq -r .token)
[[ "$UTOK" == utok_* ]] && ok "admin utok minted" || { bad "utok mint failed"; exit 1; }

NET_ID=$(curl -sS "$HUB_BASE/api/auth/me" -H "Authorization: Bearer $UTOK" | jq -r .networks[0].network_id)
NTOK_RESP=$(curl -sS -X POST "$HUB_BASE/api/auth/node-token" \
  -H "Authorization: Bearer $UTOK" -H 'Content-Type: application/json' \
  -d "{\"network_id\":\"$NET_ID\",\"node_name\":\"$NODE_ALIAS\"}")
NTOK=$(echo "$NTOK_RESP" | jq -r .token)
[[ "$NTOK" == ntok_* ]] && ok "agent ntok minted" || { bad "ntok mint failed"; exit 1; }

# Stranger user — same hub, different network. For the cross-tenant
# documentation test of /api/files/<id>'s auth model.
REG_S=$(curl -sS -X POST "$HUB_BASE/api/auth/register" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$STRANGER_USER\",\"password\":\"$STRANGER_PW\",\"email\":\"s222@test.local\"}")
STRANGER_UTOK=$(echo "$REG_S" | jq -r .token)
[[ "$STRANGER_UTOK" == utok_* ]] && ok "stranger utok minted" || bad "stranger utok mint failed"

# ── 1. upload a real file via POST /api/upload ────────────────────
note "1. POST /api/upload — get a real file_id from the hub"
PAYLOAD_TEXT="hello from cross-host attachment fetch e2e $(date +%s%N)"
echo -n "$PAYLOAD_TEXT" > /tmp/qa-222-payload.png
UPLOAD_RESP=$(curl -sS -X POST "$HUB_BASE/api/upload" \
  -H "Authorization: Bearer $UTOK" \
  -F "file=@/tmp/qa-222-payload.png;type=image/png")
FILE_ID=$(echo "$UPLOAD_RESP" | jq -r .file_id)
SIZE=$(echo "$UPLOAD_RESP" | jq -r .size)
[[ -n "$FILE_ID" && "$FILE_ID" != "null" ]] && ok "uploaded file_id=$FILE_ID size=$SIZE" || { bad "upload failed"; exit 1; }

# ── 2. agent-side resolveAttachmentToLocalPath — happy path ──────
note "2. agent fetches via /api/files/<id> with ntok → cache file written"
FETCH_OUT=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then(async (m) => {
    const r = await m.resolveAttachmentToLocalPath(
      { file_id: '$FILE_ID', size: $SIZE, name: 'hello.png', mime: 'image/png' },
      { hubUrl: '$HUB_BASE', authToken: '$NTOK', cacheDir: '$CACHE_DIR' },
    );
    console.log(JSON.stringify(r));
  }).catch(e => { console.error('ERR:', e?.message || e); process.exit(2); });
" 2>&1 | tail -1)
FETCH_OK=$(echo "$FETCH_OUT" | jq -r '.ok')
LOCAL_PATH=$(echo "$FETCH_OUT" | jq -r '.localPath')
CACHED=$(echo "$FETCH_OUT" | jq -r '.cached')
BYTES=$(echo "$FETCH_OUT" | jq -r '.bytes')
if [[ "$FETCH_OK" == "true" ]]; then
  ok "agent fetch returned ok=true (localPath=$LOCAL_PATH cached=$CACHED bytes=$BYTES)"
else
  bad "agent fetch failed"
fi
[[ -f "$LOCAL_PATH" ]] && ok "cache file exists on disk: $LOCAL_PATH" || bad "cache file missing: $LOCAL_PATH"
MODE=$(stat -c '%a' "$LOCAL_PATH" 2>/dev/null)
[[ "$MODE" == "600" ]] && ok "cache file mode = 600 (per-file chmod proof)" || bad "cache file mode = $MODE (expected 600)"
ACTUAL_CONTENT=$(cat "$LOCAL_PATH")
[[ "$ACTUAL_CONTENT" == "$PAYLOAD_TEXT" ]] && ok "cache file content matches uploaded bytes (real HTTP fetch end-to-end)" \
  || bad "cache content mismatch: '$ACTUAL_CONTENT' vs '$PAYLOAD_TEXT'"
[[ "$BYTES" == "$SIZE" ]] && ok "reported bytes ($BYTES) match upload size ($SIZE)" || bad "size mismatch"

# ── 3. cache hit — second fetch should not re-download ───────────
note "3. cache hit — second call rechecks authorization and digest → cached:true"
FETCH_OUT2=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then(async (m) => {
    let probes = 0, downloads = 0;
    const countedFetch = (url, opts) => {
      if (url.endsWith('/direct')) probes++;
      else downloads++;
      return fetch(url, opts);
    };
    const r = await m.resolveAttachmentToLocalPath(
      { file_id: '$FILE_ID', size: $SIZE, name: 'hello.png', mime: 'image/png' },
      { hubUrl: '$HUB_BASE', authToken: '$NTOK', cacheDir: '$CACHE_DIR', fetch: countedFetch },
    );
    console.log(JSON.stringify({ ...r, probes, downloads }));
  }).catch(e => { console.error('ERR:', e?.message || e); process.exit(2); });
" 2>&1 | tail -1)
CACHED2=$(echo "$FETCH_OUT2" | jq -r '.cached and .probes == 1 and .downloads == 0')
[[ "$CACHED2" == "true" ]] && ok "second fetch cached=true (metadata only)" || bad "expected one metadata read and no repeat download"

# Same length and populated cache, but a conflicting digest must fail closed.
EXPECTED_SHA=$(sha256sum /tmp/qa-222-payload.png | cut -d' ' -f1)
HUB_META=$(curl -fsS "$HUB_BASE/api/files/$FILE_ID/direct" -H "Authorization: Bearer $NTOK")
[[ "$(jq -r .sha256 <<<"$HUB_META")" == "$EXPECTED_SHA" ]] \
  && ok "authorized metadata matches the uploaded bytes" || bad "wrong Hub digest"
MISMATCH=$(cd /app/agent-node && bun -e "
  import { resolveAttachmentToLocalPath } from './src/runtime/fetch-attachment.ts';
  const result = await resolveAttachmentToLocalPath(
    { file_id: '$FILE_ID', size: $SIZE, sha256: '0'.repeat(64), name: 'hello.png', mime: 'image/png' },
    { hubUrl: '$HUB_BASE', authToken: '$NTOK', cacheDir: '$CACHE_DIR' },
  );
  console.log(result.ok ? 'unexpected' : result.code);
")
[[ "$MISMATCH" == "integrity_failed" ]] && ok "refused conflicting digest on warm cache" \
  || bad "expected integrity_failed on conflicting digest"

# ── 4. 🔴 size cap — Content-Length pre-check triggers refuse ────
note "4. size cap pre-check — maxBytes < declared size → size_exceeded"
SMALL_CAP_OUT=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then(async (m) => {
    const r = await m.resolveAttachmentToLocalPath(
      { file_id: '$FILE_ID', name: 'hello.png', mime: 'image/png' },
      { hubUrl: '$HUB_BASE', authToken: '$NTOK', cacheDir: '$CACHE_DIR-small', maxBytes: 5 },
    );
    console.log(JSON.stringify(r));
  }).catch(e => { console.error('ERR:', e?.message || e); process.exit(2); });
" 2>&1 | tail -1)
SC_OK=$(echo "$SMALL_CAP_OUT" | jq -r '.ok')
SC_CODE=$(echo "$SMALL_CAP_OUT" | jq -r '.code')
SC_ERR=$(echo "$SMALL_CAP_OUT" | jq -r '.error')
if [[ "$SC_OK" == "false" && "$SC_CODE" == "size_exceeded" ]]; then
  ok "size cap pre-check refused real download: code=$SC_CODE (error=$SC_ERR | actual file=$SIZE bytes, cap=5 bytes)"
else
  bad "size cap pre-check did NOT refuse: $SMALL_CAP_OUT"
fi
# No cache file should have been written under the small-cap dir
if [[ -d "$CACHE_DIR-small" ]] && [[ -n "$(find "$CACHE_DIR-small" -type f -print -quit)" ]]; then
  bad "cache file leaked despite size cap refusal"
else
  ok "no blob or temp file in the size-limited cache"
fi

# ── 5. cross-tenant proof, including a warm cache ─────────
note "5. stranger cannot access this attachment"
for suffix in "" "/direct"; do
  CT_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' "$HUB_BASE/api/files/$FILE_ID$suffix" \
    -H "Authorization: Bearer $STRANGER_UTOK")
  [[ "$CT_STATUS" == "404" ]] && ok "cross-tenant endpoint $suffix returned HTTP 404" \
    || bad "expected cross-tenant 404 for $suffix, got HTTP $CT_STATUS"
done
CT_RESULT=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then(async (m) => {
    const r = await m.resolveAttachmentToLocalPath(
      { file_id: '$FILE_ID', size: $SIZE, name: 'hello.png', mime: 'image/png' },
      { hubUrl: '$HUB_BASE', authToken: '$STRANGER_UTOK', cacheDir: '$CACHE_DIR' },
    );
    console.log(r.ok ? 'unexpected' : r.code);
  });
" 2>&1 | tail -1)
[[ "$CT_RESULT" == "not_found" ]] && ok "stranger denied on warm cache" \
  || bad "stranger cache lookup did not fail closed"
# Unauthenticated fetch must be refused (basic auth gate works)
UA_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' "$HUB_BASE/api/files/$FILE_ID")
[[ "$UA_STATUS" == "401" ]] && ok "unauthenticated fetch returns HTTP 401 (requireAuth gate works)" \
  || bad "unauthenticated fetch returned HTTP $UA_STATUS (expected 401)"

# ── 6. path-only fallback (single-host / feishu compat) ──────────
note "6. path-only attachment (no file_id) — trusted root only"
mkdir -p "$CACHE_DIR-pathonly"
echo "local-host content" > "$CACHE_DIR-pathonly/localfile.png"
PATH_OUT=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then(async (m) => {
    const r = await m.resolveAttachmentToLocalPath(
      { path: '$CACHE_DIR-pathonly/localfile.png', mime: 'image/png' },
      { hubUrl: '$HUB_BASE', authToken: '$NTOK', cacheDir: '$CACHE_DIR-pathonly' },
    );
    console.log(JSON.stringify(r));
  }).catch(e => { console.error('ERR:', e?.message || e); process.exit(2); });
" 2>&1 | tail -1)
PO_OK=$(echo "$PATH_OUT" | jq -r '.ok')
PO_PATH=$(echo "$PATH_OUT" | jq -r '.localPath')
[[ "$PO_OK" == "true" && "$PO_PATH" == "$CACHE_DIR-pathonly/localfile.png" ]] \
  && ok "path-only attachment returns the local path as-is (feishu single-host compat preserved)" \
  || bad "path-only fallback broken: $PATH_OUT"
PO_OUTSIDE=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then(async (m) => {
    const r = await m.resolveAttachmentToLocalPath(
      { path: '$CACHE_DIR-pathonly/localfile.png', mime: 'image/png' },
      { hubUrl: '$HUB_BASE', authToken: '$NTOK', cacheDir: '$CACHE_DIR' },
    );
    console.log(r.ok ? 'unexpected' : r.code);
  });
" 2>&1 | tail -1)
[[ "$PO_OUTSIDE" == "untrusted_local_path" ]] && ok "existing file outside trust root is refused" \
  || bad "outside path should be refused"
PO_MISS_OUT=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then(async (m) => {
    const r = await m.resolveAttachmentToLocalPath(
      { path: '/nonexistent/path/missing-file.png', mime: 'image/png' },
      { hubUrl: '$HUB_BASE', authToken: '$NTOK', cacheDir: '$CACHE_DIR-pathmiss' },
    );
    console.log(JSON.stringify(r));
  }).catch(e => { console.error('ERR:', e?.message || e); process.exit(2); });
" 2>&1 | tail -1)
PO_MISS_CODE=$(echo "$PO_MISS_OUT" | jq -r '.code')
[[ "$PO_MISS_CODE" == "not_found" ]] \
  && ok "path-only with missing file returns not_found (cross-host scenario without file_id surfaces honestly)" \
  || bad "path-only missing returned $PO_MISS_OUT (expected code=not_found)"

# ── 7. sweeper — purges files past TTL ───────────────────────────
note "7. sweeper — backdate cache mtime, sweep, verify purged"
# Use the real localPath written in §2, backdate mtime to >24h ago.
touch -d "2 days ago" "$LOCAL_PATH"
SWEEP_OUT=$(cd /app/agent-node && bun -e "
  import('./src/runtime/fetch-attachment.ts').then((m) => {
    const r = m.sweepAttachmentCacheOnce({ cacheDir: '$CACHE_DIR' });
    console.log(JSON.stringify(r));
  }).catch(e => { console.error('ERR:', e?.message || e); process.exit(2); });
" 2>&1 | tail -1)
PURGED=$(echo "$SWEEP_OUT" | jq -r '.purged | length')
[[ "$PURGED" -ge 1 ]] && ok "sweeper purged ≥1 expired cache file (count=$PURGED, schema $SWEEP_OUT)" \
  || bad "sweeper purged $PURGED (expected ≥1)"
[[ ! -f "$LOCAL_PATH" ]] && ok "cache file removed by sweeper (TTL enforced)" \
  || bad "cache file still present after sweep"

printf "\n────────────────────────────────────────────\n"
printf "issue #222 cross-host attachment e2e — PASS=%d FAIL=%d\n" "$PASS" "$FAIL"
printf "────────────────────────────────────────────\n"
[[ "$PASS" -eq 24 && "$FAIL" -eq 0 ]]
