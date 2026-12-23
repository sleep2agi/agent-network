#!/usr/bin/env bash
# Self-test for test2123-hub-postgres-ladder failure output preservation (#5953).
# Runs purely locally without Docker or PostgreSQL.
set -euo pipefail

SUITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash -n "$SUITE_DIR/run.sh" "$SUITE_DIR/feature-output.sh"

# Verify run.sh PG_TEST_DBS auto-discovery still finds both test and script DBs.
PG_TEST_DBS="$(grep -oE '^run_pg_(tests|script)_rc [a-z0-9_]+' "$SUITE_DIR/run.sh" | awk '{print $2}' | sort -u)"
printf '%s\n' "$PG_TEST_DBS" | grep -qx 'anet_req_errors_test'
printf '%s\n' "$PG_TEST_DBS" | grep -qx 'anet_rowid_tables_test'

# shellcheck source=feature-output.sh
source "$SUITE_DIR/feature-output.sh"

WORK="$(mktemp -d /tmp/test2123-output-test.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

TEST_PW="tester-deadbeef01234567"
LADDER_PW="ladder-89abcdef76543210"
SUMMARY_RE='^\((pass|fail)\)|^ *[0-9]+ (pass|fail)$|^error:'

# 1. Passing run: stays concise, no fail log created, features_rc remains 0.
features_rc=0
pass_sample=$'bun test v1.3.14\nverbose debug line that should stay filtered\n(pass) case A [10.00ms]\n 1 pass\n 0 fail'
pass_out="$(report_pg_feature_output "src/sample-pass.test.ts" "$SUMMARY_RE" 0 "$pass_sample")"
[ "$features_rc" -eq 0 ]
printf '%s\n' "$pass_out" | grep -q '(pass) case A'
printf '%s\n' "$pass_out" | grep -q '\[features\] src/sample-pass.test.ts rc=0'
if printf '%s\n' "$pass_out" | grep -q 'verbose debug line'; then
  echo "FAIL: passing run should keep summary filtering" >&2
  exit 1
fi
if compgen -G "$WORK/features-fail-*.log" >/dev/null; then
  echo "FAIL: passing run must not create features-fail-*.log" >&2
  exit 1
fi

# 2. Failing run: prints full Expected/Received + HTTP 500 body + stack, redacts
#    passwords, writes features-fail-*.log, and sets features_rc=1.
fail_sample="$(cat <<EOF
bun test v1.3.14
(pass) invalid_due [46.00ms]
error: MCP requirements_update HTTP 500: {"error":"internal_pg_error","detail":"simulated cascade"}
  Expected: 400
  Received: 500
  at mcp (src/requirements-errors-mcp-http.test.ts:34:11)
  conn=postgres://anet_tester:${TEST_PW}@127.0.0.1:25433/anet_req_errors_test
  ladder=postgres://anet_ladder:${LADDER_PW}@127.0.0.1:25433/commhub
(fail) person_not_in_network [46.00ms]
 1 pass
 1 fail
EOF
)"

fail_out_file="$WORK/captured-stdout.txt"
report_pg_feature_output "src/requirements-errors-mcp-http.test.ts" "$SUMMARY_RE" 1 "$fail_sample" >"$fail_out_file"

[ "$features_rc" -eq 1 ]
grep -q -- '--- \[features FAIL full output: src/requirements-errors-mcp-http.test.ts (rc=1)\] ---' "$fail_out_file"
grep -q 'Expected: 400' "$fail_out_file"
grep -q 'Received: 500' "$fail_out_file"
grep -q 'HTTP 500: {"error":"internal_pg_error"' "$fail_out_file"
grep -q 'at mcp (src/requirements-errors-mcp-http.test.ts:34:11)' "$fail_out_file"
grep -q '\[REDACTED_PW\]' "$fail_out_file"
grep -q '\[features\] src/requirements-errors-mcp-http.test.ts rc=1' "$fail_out_file"

saved_log="$WORK/features-fail-src_requirements-errors-mcp-http.test.ts.log"
[ -f "$saved_log" ]
grep -q 'Expected: 400' "$saved_log"
grep -q 'Received: 500' "$saved_log"
grep -q 'HTTP 500: {"error":"internal_pg_error"' "$saved_log"

for check_file in "$fail_out_file" "$saved_log"; do
  if grep -q "$TEST_PW" "$check_file" || grep -q "$LADDER_PW" "$check_file"; then
    echo "FAIL: password leaked into $check_file" >&2
    exit 1
  fi
done

echo "PASS: test2123 feature-output preservation + redaction verified"
