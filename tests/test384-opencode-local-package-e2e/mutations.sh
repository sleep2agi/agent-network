#!/usr/bin/env bash
set -euo pipefail

# 3 live security/lifecycle mutation witnesses against writable copies of the
# checked-out agent-network source tree (zero modifications to /repo).
MUT_ROOT=$(mktemp -d /tmp/test384-mut.XXXXXXXX)
cleanup() {
  local rc=$?
  rm -rf "$MUT_ROOT" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT

REPO_ROOT="${TEST384_REPO_ROOT:-/repo}"
BUN_BIN="$(command -v bun)"

mkdir -p "$MUT_ROOT/agent-network" "$MUT_ROOT/bin"
ln -s "$REPO_ROOT/contracts" "$MUT_ROOT/contracts"
ln -s "$REPO_ROOT/server" "$MUT_ROOT/server"
cp -R "$REPO_ROOT/agent-network/bin" "$MUT_ROOT/agent-network/bin"
cp -R "$REPO_ROOT/agent-network/src" "$MUT_ROOT/agent-network/src"
cp "$REPO_ROOT/agent-network/package.json" "$REPO_ROOT/agent-network/tsconfig.json" "$MUT_ROOT/agent-network/"
ln -s "$REPO_ROOT/agent-network/node_modules" "$MUT_ROOT/agent-network/node_modules"

cat >"$MUT_ROOT/bin/anet" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec "${BUN_BIN}" --no-install "${MUT_ROOT}/agent-network/bin/cli.ts" "\$@"
EOF
chmod 755 "$MUT_ROOT/bin/anet"

apply_unique_edit() {
  local file="$1"
  local old="$2"
  local new="$3"
  python3 - "$file" "$old" "$new" <<'PY'
import sys
path, old, new = sys.argv[1], sys.argv[2], sys.argv[3]
data = open(path, "r", encoding="utf-8").read()
count = data.count(old)
if count != 1:
    sys.stderr.write(f"FAIL: anchor count={count} in {path}\n")
    sys.exit(2)
open(path, "w", encoding="utf-8").write(data.replace(old, new, 1))
PY
}

# ── Probe M1: L8 external OpenCode runtime binding refuses downgraded rename ──
probe_m1() {
  local work="$1"
  mkdir -p -m 700 "$work" "$work/home" "$work/home/.anet" "$work/proj/.anet/nodes/bound-node"
  chmod 700 "$work" "$work/home" "$work/home/.anet" "$work/proj/.anet/nodes/bound-node"
  cat >"$work/home/.anet/config.json" <<'JSON'
{"hub":"http://127.0.0.1:1","token":"utok_mut_m1_probe","user":{"username":"mut"},"network_id":"net_mut_m1"}
JSON
  chmod 600 "$work/home/.anet/config.json"
  cat >"$work/proj/.anet/nodes/bound-node/config.json" <<'JSON'
{"node_id":"n_mut_m1","node_name":"bound-node","alias":"bound-node","runtime":"claude-code-cli"}
JSON
  chmod 600 "$work/proj/.anet/nodes/bound-node/config.json"
  # Write an authentic external OpenCode runtime binding for this node directory
  HOME="$work/home" "$BUN_BIN" -e '
    import { writeOpencodeRuntimeBinding } from "'"$MUT_ROOT"'/agent-network/src/opencode-runtime-binding.ts";
    writeOpencodeRuntimeBinding("'"$work"'/proj/.anet/nodes/bound-node", "'"$work"'/home");
  '
  set +e
  local out
  out=$(cd "$work/proj" && HOME="$work/home" PATH="$MUT_ROOT/bin:$PATH" anet node rename bound-node laundered-node 2>&1)
  local rc=$?
  set -e
  if [[ "$rc" -ne 0 ]] && grep -q 'Refusing to rename externally-bound OpenCode node' <<<"$out" && [[ ! -e "$work/proj/.anet/nodes/laundered-node" ]]; then
    return 0
  fi
  echo "FAIL: M1 downgraded OpenCode rename was not refused (rc=$rc)"
  printf '%s\n' "$out"
  return 1
}

# ── Probe M2: L1.6 anet opencode auth-login rejects ../outside-node traversal ──
probe_m2() {
  local work="$1"
  mkdir -p "$work/home/.anet" "$work/proj/.anet/nodes" "$work/proj/.anet/outside-node/.local/share/opencode"
  chmod 700 "$work/proj/.anet/outside-node" "$work/proj/.anet/outside-node/.local/share/opencode"
  printf '%s\n' '{"runtime":"opencode-cli","node_name":"outside-node"}' >"$work/proj/.anet/outside-node/config.json"
  printf '%s\n' '{"anthropic":{"type":"api","key":"sk-ant-traversal-guard"}}' >"$work/proj/.anet/outside-node/.local/share/opencode/auth.json"
  chmod 600 "$work/proj/.anet/outside-node/config.json" "$work/proj/.anet/outside-node/.local/share/opencode/auth.json"
  set +e
  local out
  out=$(cd "$work/proj" && HOME="$work/home" PATH="$MUT_ROOT/bin:$PATH" timeout 4 anet opencode auth-login ../outside-node --provider anthropic </dev/null 2>&1)
  local rc=$?
  set -e
  if [[ "$rc" -ne 0 ]] && grep -Fq 'node not found' <<<"$out"; then
    return 0
  fi
  echo "FAIL: M2 auth-login traversal was not rejected with node not found (rc=$rc)"
  printf '%s\n' "$out"
  return 1
}

# ── Probe M3: L5.5 external safe-base ancestor candidate refuses before spawn ──
probe_m3() {
  local work="$1"
  local base_parent="/run/user/$(id -u)"
  local safe_base="${base_parent}/anet-test384-mut-m3-$$-$(basename "$work")"
  mkdir -p -m 700 "$work/home" "$safe_base"
  chmod 700 "$work/home" "$safe_base"
  printf '%s\n' '{}' >"$safe_base/opencode.json"
  chmod 600 "$safe_base/opencode.json"
  local rc=0 out=""
  out=$(HOME="$work/home" ANET_OPENCODE_SAFE_BASE="$safe_base" "$BUN_BIN" -e '
    import { createOpencodeSafeExternalRoot, cleanupOpencodeSafeExternalRoot } from "'"$MUT_ROOT"'/agent-network/src/opencode-safe-root.ts";
    const r = createOpencodeSafeExternalRoot({ prefix: ".anet-mut-m3-", env: process.env });
    cleanupOpencodeSafeExternalRoot(r);
  ' 2>&1) || rc=$?
  rm -rf "$safe_base"
  if [[ "$rc" -ne 0 ]] && grep -Fq 'ancestor discovery candidate' <<<"$out"; then
    return 0
  fi
  echo "FAIL: M3 ancestor discovery candidate in safe-base was not refused (rc=$rc)"
  printf '%s\n' "$out"
  return 1
}

run_mutation() {
  local id="$1"
  local desc="$2"
  local target="$3"
  local old="$4"
  local new="$5"
  local fn="$6"
  local expected_fail="$7"

  local backup="$MUT_ROOT/${id}.orig"
  cp -p "$target" "$backup"
  restore() { cp -p "$backup" "$target" 2>/dev/null || true; }
  trap restore RETURN

  if ! "$fn" "$MUT_ROOT/${id}-pre" >"$MUT_ROOT/${id}-pre.log" 2>&1; then
    echo "FAIL: ${id} pre-edit probe failed"
    cat "$MUT_ROOT/${id}-pre.log"
    return 1
  fi

  apply_unique_edit "$target" "$old" "$new"

  local rc=0
  "$fn" "$MUT_ROOT/${id}-mut" >"$MUT_ROOT/${id}-mut.log" 2>&1 || rc=$?

  cp -p "$backup" "$target"
  cmp -s "$backup" "$target" || { echo "FAIL: ${id} byte restoration mismatch"; return 1; }
  trap - RETURN

  if [[ "$rc" -eq 0 ]]; then
    echo "FAIL: ${id} mutation unexpectedly passed"
    return 1
  fi
  if ! grep -Fq "$expected_fail" "$MUT_ROOT/${id}-mut.log"; then
    echo "FAIL: ${id} failed for wrong reason (expected: ${expected_fail})"
    cat "$MUT_ROOT/${id}-mut.log"
    return 1
  fi

  if ! "$fn" "$MUT_ROOT/${id}-post" >"$MUT_ROOT/${id}-post.log" 2>&1; then
    echo "FAIL: ${id} post-restore probe failed"
    cat "$MUT_ROOT/${id}-post.log"
    return 1
  fi

  echo "WITNESSED-RED: ${id} - ${desc} (restored PASS)"
}

run_mutation \
  "M1" \
  "bypassing external OpenCode binding check in anet node rename caught by L8 downgrade guard" \
  "$MUT_ROOT/agent-network/bin/cli.ts" \
  'const binding = readOpencodeRuntimeBinding(oldDir, opencodeBindingHome());' \
  'const binding = null;' \
  probe_m1 \
  "FAIL: M1 downgraded OpenCode rename was not refused"

run_mutation \
  "M2" \
  "bypassing localProfileIds traversal guard in anet opencode auth-login caught by L1.6 guard" \
  "$MUT_ROOT/agent-network/bin/cli.ts" \
  'if (!resolved || !localProfileIds.has(resolved.id)) {' \
  'if (!resolved) {' \
  probe_m2 \
  "FAIL: M2 auth-login traversal was not rejected with node not found"

run_mutation \
  "M3" \
  "skipping OPENCODE_SAFE_ANCESTOR_CANDIDATES scan in opencode-safe-root.ts caught by L5.5 guard" \
  "$MUT_ROOT/agent-network/src/opencode-safe-root.ts" \
  'for (const name of OPENCODE_SAFE_ANCESTOR_CANDIDATES) {' \
  'for (const name of [] as string[]) {' \
  probe_m3 \
  "FAIL: M3 ancestor discovery candidate in safe-base was not refused"
