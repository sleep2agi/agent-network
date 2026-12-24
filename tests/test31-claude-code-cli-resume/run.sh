#!/usr/bin/env bash
set -Eeuo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sh "$here/../lib/verify-l1-source.sh" "$here/run.sh" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
source "$here/../lib/safe-rm.sh"
umask 077
unset "${!COMMHUB_@}" "${!ANET_@}" "${!HUB_@}" "${!ANTHROPIC_@}" "${!CLAUDE_@}" \
  GH_TOKEN GITHUB_TOKEN DATABASE_URL SAFE_RM_ALLOW_PREFIXES
tmp=$(mktemp -d /tmp/test31-XXXXXXXX)
cleanup() {
  local rc=$?
  safe_rm_rf "$tmp" || { if (( rc == 0 )); then rc=1; fi; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export HOME="$tmp/home" TMPDIR="$tmp/tmp"
WORK="$tmp/anet-r13-probe"
CLI="$tmp/agent-network/bin/cli.ts"
ORIGINAL=/workspace/agent-network/bin/cli.ts
NODE_DIR="$WORK/.anet/nodes/claude-bot"
CONFIG="$NODE_DIR/config.json"
ARGS_LOG="$tmp/claude-args"
LOG="$tmp/start.log"
WARN_LOG="$tmp/start.err"

# Only the private copy is ever mutated. Reuse the locked SDK for the MCP probe.
cd "$tmp"
mkdir -p "$HOME" "$TMPDIR" "$tmp/bin" "$NODE_DIR"
cp -R /workspace/agent-network .
ln -s /workspace/contracts /workspace/server .
ln -s /deps/agent-network/node_modules agent-network/node_modules
ln -s /deps/agent-network/node_modules "$WORK/.anet/node_modules"

cat >"$tmp/bin/claude" <<'SH'
#!/usr/bin/env bash
set -eu
case "${1:-}" in
  --version) echo "claude 2.1.139"; exit 0 ;;
  --help)
    echo "$FAKE_CLAUDE_SUPPORTS_SESSION_ID" >"$ARGS_LOG.help"
    if [[ "$FAKE_CLAUDE_SUPPORTS_SESSION_ID" == 1 ]]; then
      echo "Usage: claude [--session-id <uuid>] [--resume <uuid>]"
    else
      echo "Usage: claude [--resume <uuid>]"
    fi
    exit 0 ;;
esac
[[ -t 0 && ! -s "$ARGS_LOG" ]] || exit 61
printf '%s\0' "$@" >"$ARGS_LOG"
SH
chmod 0755 "$tmp/bin/claude"

write_config() {
  local session_json="$1"
  cat >"$CONFIG" <<JSON
{
  "anet_version": "0.1.0",
  "node_id": "n_test31",
  "node_name": "claude-bot",
  "alias": "claude-bot",
  "runtime": "claude-code-cli",
  "token": "ntok_test31",
  "channels": ["server:commhub"],
  "env": {},
  "flags": {
    "dangerouslySkipPermissions": true,
    "teammateMode": "in-process"
  }$session_json
}
JSON
}

fail() { echo "FAIL: $*" >&2; exit 1; }
encoded_cwd() {
  bun -e 'process.stdout.write(require("./agent-network/src/project-key.ts").claudeProjectKey(process.argv[1]))' "$1"
}

run_start() {
  local supports=$1 extra=${2:-} rc=0 i
  local -a args
  : >"$ARGS_LOG"
  : >"$ARGS_LOG.help"
  : >"$WARN_LOG"
  # node start requires a PTY on stdin. Keep stderr separate for the L3 warning.
  (
    cd "$WORK" || exit 125
    timeout 30 env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$tmp/bin:$PATH" \
      CLI="$CLI" EXTRA="$extra" WARN_LOG="$WARN_LOG" ARGS_LOG="$ARGS_LOG" FAKE_CLAUDE_SUPPORTS_SESSION_ID="$supports" \
      script -qec 'exec bun "$CLI" node start claude-bot ${EXTRA:+"$EXTRA"} 2>"$WARN_LOG"' /dev/null </dev/null
  ) >"$LOG" 2>&1 || rc=$?
  if (( rc != 0 )); then echo "FAIL: node start exited $rc" >&2; exit "$rc"; fi
  [[ $(cat "$ARGS_LOG.help") == "$supports" && -s "$ARGS_LOG" ]] || fail "missing probe or launch"
  if grep -Fq 'repairing (bun install' "$LOG" "$WARN_LOG"; then fail "unexpected dependency repair"; fi
  [[ ! -e "$NODE_DIR/.pid" ]] || fail "stale PID after launch"

  # Match complete argv elements. Missing, duplicate and conflicting flags all fail.
  saved=$(bun -e 'process.stdout.write((await Bun.file(process.argv[1]).json()).session)' "$CONFIG")
  flag= value=
  mapfile -d '' -t args <"$ARGS_LOG"
  for i in "${!args[@]}"; do
    case "${args[i]}" in
      --resume|--session-id)
        [[ -z "$flag" ]] || fail "multiple session arguments"
        flag=${args[i]}
        value=${args[i+1]:-} ;;
      --resume=*|--session-id=*) fail "unexpected inline session argument" ;;
    esac
  done
  [[ -n "$saved" && "$value" == "$saved" ]] || fail "argv and persisted session differ"
}

is_uuid() { [[ "$saved" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-4[[:xdigit:]]{3}-[89ab][[:xdigit:]]{3}-[[:xdigit:]]{12}$ ]]; }
first_start() { is_uuid && [[ "$flag" == --session-id ]]; }
resumed() { [[ "$flag" == --resume && "$saved" == "$SESSION1" ]]; }
new_session() { first_start && [[ "$saved" != "$SESSION1" ]]; }
legacy() {
  [[ "$flag" == --resume && "$saved" == legacy-session-uuid ]] &&
    grep -Fq 'does not advertise --session-id' "$WARN_LOG"
}

echo "[L0] old config without session gets session-id on first start"
write_config ""
run_start 1
first_start || fail "expected --session-id with a generated UUID"
SESSION1=$saved

echo "[L1] existing Claude jsonl uses --resume"
PROJECT_DIR="$HOME/.claude/projects/${WORK//\//-}"
mkdir -p "$PROJECT_DIR"
touch "$PROJECT_DIR/$SESSION1.jsonl"
run_start 1
resumed || fail "expected --resume with the archived UUID"

echo "[L2] --new-session writes a new UUID and uses --session-id"
run_start 1 --new-session
new_session || fail "expected a different UUID and --session-id"

echo "[L3] legacy Claude CLI without --session-id falls back to --resume"
write_config ', "session": "legacy-session-uuid"'
run_start 0
legacy || fail "expected legacy --resume and upgrade warning"

echo "[L4] cwd encoding matches Claude projects path"
test "$(encoded_cwd /tmp/anet-r13-probe)" = "-tmp-anet-r13-probe"
test "$(encoded_cwd "$WORK")" = "${PROJECT_DIR##*/}"
echo "PASS test31 claude-code-cli resume"

# A startup failure must never earn credit. Run the same predicate as above and
# require both its rejection and the exact opposite flag on the expected ID.
red=0
witness() {
  local level=$1 predicate=$2 wrong_flag=$3 expected_id=$4 rc=0
  local diff_rc=0
  diff "$ORIGINAL" "$CLI" >"$tmp/mutation.diff" || diff_rc=$?
  [[ $diff_rc == 1 && $(grep -c '^< ' "$tmp/mutation.diff") == 1 &&
      $(grep -c '^> ' "$tmp/mutation.diff") == 1 ]] || fail "$level expected one changed line"
  "$predicate" || rc=$?
  [[ "$rc" == 1 && "$flag" == "$wrong_flag" && "$saved" == "$expected_id" ]] ||
    fail "$level mutation did not reproduce the expected wrong argument"
  cp "$ORIGINAL" "$CLI"
  cmp "$CLI" "$ORIGINAL"
  red=$((red + 1))
  echo "WITNESSED-RED: $level $predicate rejected $flag (assertion rc=$rc, launch rc=0)"
}

# L0: claim that even a brand-new UUID has an archive.
sed -i 's/^    } else if (sessionFileExists(profile\.session)) {$/    } else if (true) {/' agent-network/bin/cli.ts
write_config ""
run_start 1
is_uuid && [[ ! -e "$PROJECT_DIR/$saved.jsonl" ]] || fail "expected unarchived first UUID"
witness L0 first_start --resume "$saved"

# L1: ignore the real archive.
sed -i 's/^  return claudeProjectDirs(cwd)\.some(.*$/  return false;/' agent-network/bin/cli.ts
write_config ", \"session\": \"$SESSION1\""
test -f "$PROJECT_DIR/$SESSION1.jsonl"
run_start 1
witness L1 resumed --session-id "$SESSION1"

# L2: let the archived session override an explicit reset.
sed -i 's/^    } else if (forceNewSession) {$/    } else if (false) {/' agent-network/bin/cli.ts
run_start 1 --new-session
witness L2 new_session --resume "$SESSION1"

# L3: bypass the compatibility branch even when --help lacks --session-id.
sed -i 's/^    if (!supportsSessionId) {$/    if (false) {/' agent-network/bin/cli.ts
write_config ', "session": "legacy-session-uuid"'
run_start 0
witness L3 legacy --session-id legacy-session-uuid

test "$red" -eq 4
write_config ", \"session\": \"$SESSION1\""
run_start 1
resumed || fail "archive did not resume after restoring CLI"
echo "PASS restored CLI resumes original archive"
echo "RESULT: PASS (L0-L4, $red/4 mutations)"
