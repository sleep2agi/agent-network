#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT="${TEST22_ROOT:?TEST22_ROOT required}"
PROBES="${ROOT}/probes"
mkdir -p "$PROBES"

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

run_mutation() {
  local id="$1"
  local desc="$2"
  local target="$3"
  local old="$4"
  local new="$5"
  local mode="$6"
  local expected_fail="$7"

  local backup="${PROBES}/${id}.orig"
  cp -p "$target" "$backup"
  restore() { cp -p "$backup" "$target" 2>/dev/null || true; }
  trap restore RETURN

  # Baseline before edit must pass
  if ! bash "$here/ux.sh" "${PROBES}/${id}-pre" "$mode" >"${PROBES}/${id}-pre.log" 2>&1; then
    echo "FAIL: ${id} pre-edit probe failed unexpectedly"
    cat "${PROBES}/${id}-pre.log"
    return 1
  fi

  # Apply live mutation
  apply_unique_edit "$target" "$old" "$new"

  set +e
  bash "$here/ux.sh" "${PROBES}/${id}-mut" "$mode" >"${PROBES}/${id}-mut.log" 2>&1
  local rc=$?
  set -e

  # Restore exact original bytes immediately
  cp -p "$backup" "$target"
  cmp -s "$backup" "$target" || { echo "FAIL: ${id} byte restoration mismatch"; return 1; }
  trap - RETURN

  if [[ "$rc" -eq 0 ]]; then
    echo "FAIL: ${id} mutation unexpectedly passed (missed defect: ${desc})"
    cat "${PROBES}/${id}-mut.log"
    return 1
  fi
  if ! grep -Fq "$expected_fail" "${PROBES}/${id}-mut.log"; then
    echo "FAIL: ${id} failed for wrong reason (expected: ${expected_fail})"
    cat "${PROBES}/${id}-mut.log"
    return 1
  fi

  # Verify post-restore probe passes again
  if ! bash "$here/ux.sh" "${PROBES}/${id}-post" "$mode" >"${PROBES}/${id}-post.log" 2>&1; then
    echo "FAIL: ${id} post-restore probe failed"
    cat "${PROBES}/${id}-post.log"
    return 1
  fi

  echo "WITNESSED-RED: ${id} - ${desc} (restored PASS)"
}

# M1: Suppressing no-token warning in agent-node/src/cli.ts must fail A4
run_mutation \
  "M1" \
  "suppressing no-token warning in agent-node/src/cli.ts caught by A4" \
  "${ROOT}/agent-node/src/cli.ts" \
  'warn(`  未配置 token — agent 数据不隔离。运行: anet login`);' \
  '// mutated: suppressed no-token warning' \
  "probe_m1" \
  "FAIL: A4 no-token friendly warning missing"

# M2: Removing utok_ SSE credential gate in agent-network/bin/cli.ts must fail B6b
run_mutation \
  "M2" \
  "removing utok_/atok_ SSE token gate in agent-network/bin/cli.ts caught by B6b" \
  "${ROOT}/agent-network/bin/cli.ts" \
  'if (token.startsWith("utok_") || token.startsWith("atok_")) {' \
  'if (false && (token.startsWith("utok_") || token.startsWith("atok_"))) {' \
  "probe_m2" \
  "FAIL: B6b utok_ SSE token rejection missing"

# M3: Removing secret masking in anet config (agent-network/bin/cli.ts) must fail C12
run_mutation \
  "M3" \
  "removing #516 token masking in anet config caught by C12" \
  "${ROOT}/agent-network/bin/cli.ts" \
  'console.log(`  token:        ${gc.token ? maskSecret(gc.token) : "(not set — run: anet login)"}`);' \
  'console.log(`  token:        ${gc.token ? gc.token : "(not set — run: anet login)"}`);' \
  "probe_m3" \
  "FAIL: C12 anet config leaked plaintext utok_ or missed fields"
