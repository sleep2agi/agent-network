#!/usr/bin/env bash
set -euo pipefail

cd /workspace/server
echo "# test630 — file download header-only authentication"
echo "source_commit=${TEST630_SOURCE_COMMIT}"

echo "L0 production file authorization suite"
bun test src/file-download-authz.test.ts

mutate_once() {
  local file=$1 anchor=$2 replacement=$3
  bun -e '
    import { readFileSync, writeFileSync } from "node:fs";
    const [file, anchor, replacement] = process.argv.slice(1);
    const before = readFileSync(file, "utf8");
    const count = before.split(anchor).length - 1;
    if (count !== 1) throw new Error(`mutation anchor count=${count}: ${anchor}`);
    const after = before.replace(anchor, replacement);
    if (after === before) throw new Error(`mutation made no byte change: ${anchor}`);
    writeFileSync(file, after);
  ' "$file" "$anchor" "$replacement"
}

echo "L1 witnessed-red: remove the file endpoint's query-token opt-out"
cp src/server.ts /tmp/test630-server.ts
# Scope strictly to GET/HEAD /api/files/:id (earlier routes like /api/files/presign
# also opt out of query tokens, so a greedy first-match sed hits the wrong handler).
mutate_once src/server.ts \
  "      // fallback for now; file GET/HEAD deliberately opt out here.
      const authErr = requireAuth(req, { allowQueryToken: false });" \
  "      // fallback for now; file GET/HEAD deliberately opt out here.
      const authErr = requireAuth(req);"
mutate_once src/server.ts \
  "      // status code and headers are the authoritative signal).
      if (!authorizeFileDownload(resolvePrincipal(req, { allowQueryToken: false }), normalizeEntry(entry), fileId)) {" \
  "      // status code and headers are the authoritative signal).
      if (!authorizeFileDownload(resolvePrincipal(req), normalizeEntry(entry), fileId)) {"
grep -Fq 'const authErr = requireAuth(req);' src/server.ts
set +e
bun test src/file-download-authz.test.ts >/tmp/test630-red.log 2>&1
mutation_rc=$?
set -e
if [[ "$mutation_rc" -eq 0 ]]; then
  echo "MUTATION_FALSE_GREEN: file query-token authentication was accepted" >&2
  exit 1
fi
grep -Fq 'valid query token is refused on file GET' /tmp/test630-red.log
grep -Fq 'valid query token is refused on file HEAD' /tmp/test630-red.log
echo "MUTATION_RED: file-query-token-opt-out rc=${mutation_rc}"

echo "L2 restored green"
cp /tmp/test630-server.ts src/server.ts
bun test src/file-download-authz.test.ts

echo "RESULT: PASS"
