#!/bin/sh
set -eu
sh "$(dirname "$0")/../lib/verify-l1-source.sh" "$0" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
unset TMUX TMUX_PANE TMUX_TMPDIR
root="$(mktemp -d)"
export HOME="$root" ANET_TMUX_SOCKET="$root/private.sock"
export PATH="$root/bin:$PATH"
mkdir "$HOME/bin"
bun build ../agent-node/src/runtime/recover-on-connect.ts --target node --outfile "$root/connect.mjs"
bun build src/opencode-runtime-binding.ts --target node --outfile "$root/binding.mjs"
bun build bin/cli.ts --target node --outfile "$root/cli.mjs" --external @sleep2agi/commhub-server --external bun:sqlite --external '../../server/*'
exec env -u TMUX -u TMUX_PANE node --test "$(dirname "$0")/recovery.mjs"
