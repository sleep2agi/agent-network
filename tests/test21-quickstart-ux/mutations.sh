#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT="${TEST21_ROOT:?TEST21_ROOT required}"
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

  # Pre-edit baseline must pass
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

  # Restore exact original bytes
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

  # Post-restore probe must pass again
  if ! bash "$here/ux.sh" "${PROBES}/${id}-post" "$mode" >"${PROBES}/${id}-post.log" 2>&1; then
    echo "FAIL: ${id} post-restore probe failed"
    cat "${PROBES}/${id}-post.log"
    return 1
  fi

  echo "WITNESSED-RED: ${id} - ${desc} (restored PASS)"
}

# M1: Removing non-zero exit on `anet quickstart` (#45) must fail Q1
run_mutation \
  "M1" \
  "letting removed anet quickstart exit 0 in agent-network/bin/cli.ts caught by Q1" \
  "${ROOT}/agent-network/bin/cli.ts" \
  $'或一键 demo: cd demos/hello-world && docker compose up`);\n    process.exit(1);' \
  $'或一键 demo: cd demos/hello-world && docker compose up`);\n    break;' \
  "probe_m1" \
  "FAIL: Q1 removed anet quickstart did not exit non-zero with migration guidance"

# M2: Bypassing #766 bunx preflight in `anet hub start` must fail Q4
run_mutation \
  "M2" \
  "bypassing #766 missing-bunx preflight in agent-network/bin/cli.ts caught by Q4" \
  "${ROOT}/agent-network/bin/cli.ts" \
  'if (!commandExists("bunx")) {' \
  'if (false && !commandExists("bunx")) {' \
  "probe_m2" \
  "FAIL: Q4 missing-bunx preflight guidance did not trigger"

# M3: Skipping #513 hub-switch credential drop/revocation in `anet init` must fail Q14/Q15
run_mutation \
  "M3" \
  "skipping #513 dropCredentialsForHubSwitch on anet init hub switch caught by Q14/Q15" \
  "${ROOT}/agent-network/bin/cli.ts" \
  'if (gc.hub && !sameHub(gc.hub, hub)) await dropCredentialsForHubSwitch(gc, hub, !!token);' \
  '// mutated: skipped #513 dropCredentialsForHubSwitch' \
  "probe_m3" \
  "FAIL: Q14/Q15 #513 hub switch failed to drop or revoke old credentials"
