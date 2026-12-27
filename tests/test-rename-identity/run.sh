#!/usr/bin/env bash
set -euo pipefail
umask 077
cd /app
sh tests/lib/verify-l1-source.sh "$0" "${SOURCE_COMMIT:-}" "${RUNSH_BLOB:-}"
[[ $(id -u) == 1001 && $(id -g) == 1001 && ! -w /app ]]
unset "${!ANET_@}" "${!COMMHUB_@}" DATABASE_URL
export SAFE_RM_ALLOW_PREFIXES=/work/ NODE_ENV=test
mkdir -p /tmp/work /tmp/artifacts
if (($#)); then exec bash /harness/run-case.sh "$1"; fi
bash /harness/run-all.sh

# Exercise the pending inbox and in-flight reply guarantees from #6853.
# Only the tmpfs copy is mutated. A boot failure or an unrelated red is not evidence.
scratch=$(mktemp -d /tmp/rename.XXXXXXXX)
export HOME=$scratch
ln -s /app/contracts "$scratch/contracts"
mkdir "$scratch/server"
ln -s /app/server/node_modules "$scratch/server/node_modules"
cp -R server/src server/package.json "$scratch/server/"
cd "$scratch/server"
probe() {
  bun test ./src/rename-identity-inbox-reply-http.test.ts > "$scratch/$1.log" 2>&1
}
probe green
grep -Eq '^ *3 pass$' "$scratch/green.log"
sed -i 's/UPDATE sessions SET alias = ?1, updated_at/UPDATE sessions SET alias = alias, updated_at/' src/rename.ts
if cmp -s src/rename.ts /app/server/src/rename.ts; then echo 'Mutation anchor missing'; exit 1; fi
if probe mutant; then echo 'Mutation escaped'; exit 1; fi
grep -E '^\(fail\).*pre-rename pending task' "$scratch/mutant.log"
echo 'WITNESSED-RED: stale sessions.alias after rename'
cp /app/server/src/rename.ts src/rename.ts
cmp src/rename.ts /app/server/src/rename.ts
probe restored
grep -Eq '^ *3 pass$' "$scratch/restored.log"
echo 'RESTORED-GREEN: 3/3'
