#!/bin/sh
set -eu
test -f /.dockerenv
unset TMUX TMUX_PANE TMUX_TMPDIR
testdir="$(cd "$(dirname "$0")" && pwd)"
root="$(pwd)/.."
h="$(mktemp -d /tmp/r-XXXXXXXX)"
export HOME="$h" COMMHUB_DB="$h/hub.db" NODE_ENV=test ANET_TMUX_SOCKET="$h/server.sock"
mkdir -p "$h/agent-network/dist/bin" "$h/agent-node/dist" "$h/stubs"
cp package.json "$h/agent-network/"
cp bin/anet.cjs "$h/agent-network/dist/bin/"
chmod 755 "$h/agent-network/dist/bin/anet.cjs"
chmod 644 "$h/agent-network/package.json"
bun build bin/cli.ts --target node --outfile "$h/agent-network/dist/bin/cli.js" --external @sleep2agi/commhub-server --external bun:sqlite --external '../../server/*'
cd ../agent-node
cp package.json "$h/agent-node/"
ln -s "$root/agent-node/node_modules" "$h/agent-node/node_modules"
bun build src/cli.ts --outdir "$h/agent-node/dist" --entry-naming cli.js --target node --minify --external @anthropic-ai/claude-agent-sdk --external '@anthropic-ai/claude-agent-sdk-*' --external @openai/codex-sdk --external node-pty
printf '#!/bin/sh\necho started >>started\nexec cat\n' > "$h/stubs/agent-node"
chmod 755 "$h/stubs/agent-node"
cd "$h"
exec env -u TMUX -u TMUX_PANE bun run "$testdir/reconnect.ts"
