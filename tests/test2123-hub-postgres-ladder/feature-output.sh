#!/usr/bin/env bash
# Helper functions for test2123-hub-postgres-ladder gated-feature output reporting.
# Kept separate from run.sh so unit tests can source and verify pass/fail behavior
# without starting PostgreSQL or Docker.

redact_pg_passwords() {
  local text=$1
  if [ -n "${TEST_PW:-}" ]; then
    text="${text//"$TEST_PW"/[REDACTED_PW]}"
  fi
  if [ -n "${LADDER_PW:-}" ]; then
    text="${text//"$LADDER_PW"/[REDACTED_PW]}"
  fi
  printf '%s' "$text"
}

report_pg_feature_output() {
  local label=$1 summary_re=$2 rc=$3 out=$4
  local safe_out safe_label log_file
  safe_out="$(redact_pg_passwords "$out")"
  if [ "$rc" -eq 0 ]; then
    printf '%s\n' "$safe_out" | grep -E "$summary_re" || true
    echo "[features] $label rc=$rc"
    return 0
  fi

  # #5953: On failure, never swallow Expected/Received, stack traces, or HTTP 500
  # response bodies behind a narrow grep filter. Print the full redacted output
  # and persist it under $WORK so cleanup() copies it into $ARTIFACT_DIR.
  echo "--- [features FAIL full output: $label (rc=$rc)] ---"
  printf '%s\n' "$safe_out"
  echo "--- [end features FAIL full output: $label] ---"
  if [ -n "${WORK:-}" ] && [ -d "$WORK" ]; then
    safe_label="$(printf '%s' "$label" | sed -E 's/[^A-Za-z0-9._-]+/_/g; s/^_+//; s/_+$//')"
    [ -n "$safe_label" ] || safe_label="unknown"
    log_file="$WORK/features-fail-${safe_label}.log"
    printf '%s\n' "$safe_out" >"$log_file"
    echo "[features] saved full failure log: $(basename "$log_file")"
  fi
  echo "[features] $label rc=$rc"
  features_rc=1
}
