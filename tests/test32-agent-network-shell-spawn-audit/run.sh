#!/usr/bin/env bash
# agent-network CLI shell-spawn & command-injection security audit gate (#6482, Refs #1532)
# Verifies (100% offline --network none):
#   L1: agent-network TypeScript typecheck (`bun tsc --noEmit`)
#   L2: no spawn/execSync(... shell: ...) in agent-network/bin/cli.ts
#   L3: no shell-string tmux execSync in agent-network/bin/cli.ts
#   L4: safe shellQuote + startNodeTmuxSession + quoted alias payload present
#   L5: no execSync(... JSON.stringify ...) in agent-network/bin/cli.ts
#   L6: TypeScript AST multi-line audit across ALL non-test agent-network/{bin,src}/**/*.ts
#       (rejects any non-false `shell` option on spawn/spawnSync/execSync/execFileSync/execFile,
#        any execSync with JSON.stringify, and any shell-string tmux execSync)
#   L7: live /bin/sh command-injection proof against extracted shellQuote() from bin/cli.ts
#   L8: 2 live mutation kill-proofs against agent-network/bin/cli.ts (statically pinned)
set -Eeuo pipefail

unset COMMHUB_URL COMMHUB_TOKEN COMMHUB_NODE_ID COMMHUB_NETWORK_ID COMMHUB_ALIAS COMMHUB_AUTH_TOKEN ANET_HUB_URL

PASS=0
FAIL=0
pass() { echo "  PASS  $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL  $1" >&2; FAIL=$((FAIL + 1)); }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="${APP_ROOT:-/app}"
ANET_DIR="${APP_ROOT}/agent-network"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/test32-shell-spawn.XXXXXX")"
HOME="$WORK/home"
mkdir -p "$HOME"
chmod 700 "$HOME"
export HOME

cleanup() {
  local rc=$?
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

sh "$SCRIPT_DIR/../lib/verify-l1-source.sh" \
  "$SCRIPT_DIR/run.sh" \
  "${SOURCE_COMMIT:-}" \
  "${RUNSH_BLOB:-}" || exit 1

AST_AUDIT_JS="$WORK/ast-audit.mjs"
cat > "$AST_AUDIT_JS" <<'EOF'
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const anetRoot = process.argv[2];
const req = createRequire(path.join(anetRoot, "package.json"));
const ts = req("typescript");

const SPAWN_FNS = new Set(["spawn", "spawnSync", "execSync", "execFileSync", "execFile"]);
const files = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
}

walk(path.join(anetRoot, "bin"));
walk(path.join(anetRoot, "src"));
files.sort();

if (files.length === 0) {
  console.error("AST audit found 0 TypeScript files under " + anetRoot);
  process.exit(2);
}

let callCount = 0;
let ratchetedCount = 0;
const violations = [];

// Exact counted ratchet of pre-existing Windows .cmd / Windows console shim call sites
// audited under #6482 (Refs #1532). Any new non-false `shell` option anywhere across
// agent-network/{bin,src}/**/*.ts — or any extra call inside these functions — fails loudly.
const WINDOWS_SHELL_SHIM_RATCHET = new Map([
  ["bin/cli.ts#windowsManagedProcess#spawn", 1],
  ["bin/cli.ts#startWindowsCodexCopresence#spawn", 1],
  ["bin/cli.ts#launchAgent#spawn", 1],
  ["bin/cli.ts#opencodeUpgradePinCommand#execFileSync", 2],
  ["src/codex-rollout-history-guard.ts#probeCodexVersionCached#spawnSync", 1],
]);
const seenRatchet = new Map();

function calleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function containsJsonStringify(node) {
  let found = false;
  function visit(n) {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      if (
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "JSON" &&
        n.expression.name.text === "stringify"
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

function propKeyName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

for (const file of files) {
  const src = fs.readFileSync(file, "utf-8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const rel = path.relative(anetRoot, file);

  function visit(node, enclosingFn) {
    let curFn = enclosingFn;
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
      curFn = node.name.getText(sf);
    } else if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      curFn = node.name.getText(sf);
    }

    if (ts.isCallExpression(node)) {
      const fn = calleeName(node.expression);
      if (fn && SPAWN_FNS.has(fn)) {
        callCount += 1;
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const loc = `${rel}:${pos.line + 1}`;
        const ratchetKey = `${rel}#${curFn}#${fn}`;

        for (const arg of node.arguments) {
          if (ts.isObjectLiteralExpression(arg)) {
            for (const prop of arg.properties) {
              let shellDesc = null;
              if (ts.isPropertyAssignment(prop) && propKeyName(prop.name) === "shell") {
                if (prop.initializer.kind !== ts.SyntaxKind.FalseKeyword) {
                  shellDesc = `shell: ${prop.initializer.getText(sf)}`;
                }
              } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "shell") {
                shellDesc = "shell";
              }
              if (shellDesc !== null) {
                const limit = WINDOWS_SHELL_SHIM_RATCHET.get(ratchetKey) || 0;
                const used = (seenRatchet.get(ratchetKey) || 0) + 1;
                seenRatchet.set(ratchetKey, used);
                if (used <= limit) {
                  ratchetedCount += 1;
                } else {
                  violations.push(`${loc} [${curFn}] ${fn}(... { ${shellDesc} })`);
                }
              }
            }
          }
        }

        if (fn === "execSync" && node.arguments.length > 0) {
          const cmdArg = node.arguments[0];
          if (containsJsonStringify(cmdArg)) {
            violations.push(`${loc} [${curFn}] execSync(... JSON.stringify ...)`);
          }
          const cmdText = cmdArg.getText(sf);
          if (/tmux\s+(new-session|kill-session)/.test(cmdText)) {
            violations.push(`${loc} [${curFn}] execSync(shell-string tmux command)`);
          }
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, curFn));
  }
  visit(sf, "<top>");
}

console.log(`AST_SCANNED files=${files.length} child_process_calls=${callCount} ratcheted_win32_shims=${ratchetedCount} violations=${violations.length}`);
if (violations.length > 0) {
  for (const v of violations) console.error("VIOLATION: " + v);
  process.exit(1);
}
if (callCount === 0) {
  console.error("AST audit found 0 child_process calls (unexpected vacuous scan)");
  process.exit(2);
}
EOF

QUOTE_PROBE_JS="$WORK/quote-probe.mjs"
cat > "$QUOTE_PROBE_JS" <<'EOF'
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const cliPath = process.argv[2];
const markerPath = process.argv[3];
const src = fs.readFileSync(cliPath, "utf-8");

const match = src.match(/^function shellQuote\(value: string\): string \{[^\n]+\}$/m);
if (!match) {
  console.error("shellQuote function definition not found in " + cliPath);
  process.exit(2);
}
const jsFnSrc = match[0].replace("(value: string): string", "(value)");
const shellQuote = new Function(`${jsFnSrc}; return shellQuote;`)();

const payloads = [
  `$(touch ${markerPath})`,
  "`touch " + markerPath + "`",
  `'; touch ${markerPath}; #`,
  `a"b$HOME\\c'd`,
];

for (const payload of payloads) {
  const quoted = shellQuote(payload);
  const out = execFileSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf-8" });
  if (fs.existsSync(markerPath)) {
    console.error(`INJECTION_EXECUTED payload=${payload} quoted=${quoted}`);
    process.exit(1);
  }
  if (out !== payload) {
    console.error(`QUOTE_MISMATCH expected=${JSON.stringify(payload)} actual=${JSON.stringify(out)}`);
    process.exit(1);
  }
}
console.log(`QUOTE_OK payloads=${payloads.length}`);
EOF

echo ""
echo "========================================="
echo "  Test 32: agent-network Shell-Spawn Gate"
echo "========================================="
echo ""

echo "[L1] typecheck agent-network (offline)"
if (cd "$ANET_DIR" && bun tsc --noEmit); then
  pass "L1: agent-network bun tsc --noEmit clean"
else
  fail "L1: agent-network typecheck failed"
fi

echo "[L2] no child_process.spawn / execSync call uses shell option in bin/cli.ts"
if grep -nE '(spawn|execSync)\([^)]*shell:' "$ANET_DIR/bin/cli.ts"; then
  fail "L2: found unsafe (spawn|execSync)(... shell: ...) in bin/cli.ts"
else
  pass "L2: zero (spawn|execSync)(... shell: ...) in bin/cli.ts"
fi

echo "[L3] tmux demo commands do not use shell-string execSync"
if grep -nE 'execSync\(`tmux (new-session|kill-session)' "$ANET_DIR/bin/cli.ts"; then
  fail "L3: found shell-string tmux execSync in bin/cli.ts"
else
  pass "L3: zero shell-string tmux execSync in bin/cli.ts"
fi

echo "[L4] safe tmux helper quotes aliases for shell-command payload"
if grep -Fq 'function shellQuote' "$ANET_DIR/bin/cli.ts" \
  && grep -Fq 'function startNodeTmuxSession' "$ANET_DIR/bin/cli.ts" \
  && grep -Fq 'anet node start ${shellQuote(alias)}' "$ANET_DIR/bin/cli.ts"; then
  pass "L4: shellQuote + startNodeTmuxSession + quoted alias payload present"
else
  fail "L4: missing shellQuote or startNodeTmuxSession guard in bin/cli.ts"
fi

echo "[L5] no JSON.stringify in shell-bound execSync calls"
if grep -nE 'execSync\([^)]*JSON\.stringify' "$ANET_DIR/bin/cli.ts"; then
  fail "L5: found execSync with JSON.stringify in bin/cli.ts"
else
  pass "L5: zero execSync with JSON.stringify in bin/cli.ts"
fi

echo "[L6] TypeScript AST multi-line audit across all non-test agent-network/{bin,src}/**/*.ts"
if AST_OUT="$(bun run "$AST_AUDIT_JS" "$ANET_DIR" 2>&1)"; then
  echo "  $AST_OUT"
  pass "L6: AST audit clean across all non-test agent-network TypeScript files"
else
  echo "$AST_OUT" >&2
  fail "L6: AST audit detected unsafe child_process usage"
fi

echo "[L7] live /bin/sh command-injection proof against extracted shellQuote()"
MARKER_OK="$WORK/pwned-positive"
if Q_OUT="$(bun run "$QUOTE_PROBE_JS" "$ANET_DIR/bin/cli.ts" "$MARKER_OK" 2>&1)"; then
  echo "  $Q_OUT"
  pass "L7: shellQuote neutralized all 4 hostile shell-injection payloads under /bin/sh"
else
  echo "$Q_OUT" >&2
  fail "L7: shellQuote failed command-injection test"
fi

echo "[L8a] Live mutation 1: injecting multi-line shell: true spawn in agent-network/bin/cli.ts turns AST audit red"
MUT1_DIR="$WORK/mut1/agent-network"
mkdir -p "$MUT1_DIR/bin"
ln -s "$ANET_DIR/node_modules" "$MUT1_DIR/node_modules"
ln -s "$ANET_DIR/package.json" "$MUT1_DIR/package.json"
ln -s "$ANET_DIR/src" "$MUT1_DIR/src"
cp -a "$ANET_DIR/bin/cli.ts" "$MUT1_DIR/bin/cli.ts"
sed -i 's#execTmux(\["new-session", "-d", "-s", sessionName, `anet node start \${shellQuote(alias)}`], { stdio: "pipe" });#spawn("tmux", ["new-session", "-d", "-s", sessionName], {\n    shell: true,\n    stdio: "pipe",\n  });#' "$MUT1_DIR/bin/cli.ts"
if cmp -s "$ANET_DIR/bin/cli.ts" "$MUT1_DIR/bin/cli.ts"; then
  fail "L8a: mutation 1 anchor in agent-network/bin/cli.ts did not match"
else
  set +e
  MUT1_OUT="$(bun run "$AST_AUDIT_JS" "$MUT1_DIR" 2>&1)"
  MUT1_RC=$?
  set -e
  if [[ "$MUT1_RC" -eq 1 ]] && printf '%s\n' "$MUT1_OUT" | grep -Fq 'VIOLATION: bin/cli.ts:' && printf '%s\n' "$MUT1_OUT" | grep -Fq 'shell: true'; then
    pass "L8a: mutation 1 multi-line shell: true caught by AST audit (rc=1)"
  else
    printf 'rc=%s out=%s\n' "$MUT1_RC" "$MUT1_OUT" >&2
    fail "L8a: mutation 1 was NOT caught by AST audit"
  fi
fi

echo "[L8b] Live mutation 2: regressing shellQuote() to double-quotes in agent-network/bin/cli.ts turns injection test red"
MUT2_DIR="$WORK/mut2/agent-network"
MUT2_MARKER="$WORK/mut2-pwned"
mkdir -p "$MUT2_DIR/bin"
cp -a "$ANET_DIR/bin/cli.ts" "$MUT2_DIR/bin/cli.ts"
sed -i 's#function shellQuote(value: string): string { return `'\''\${value\.replace(/'\''/g, `'\''\\\\'\'''\''`)}'\''`; }#function shellQuote(value: string): string { return `"${value}"`; }#' "$MUT2_DIR/bin/cli.ts"
if cmp -s "$ANET_DIR/bin/cli.ts" "$MUT2_DIR/bin/cli.ts"; then
  fail "L8b: mutation 2 shellQuote anchor in agent-network/bin/cli.ts did not match"
else
  set +e
  MUT2_OUT="$(bun run "$QUOTE_PROBE_JS" "$MUT2_DIR/bin/cli.ts" "$MUT2_MARKER" 2>&1)"
  MUT2_RC=$?
  set -e
  if [[ "$MUT2_RC" -eq 1 && -f "$MUT2_MARKER" ]] && printf '%s\n' "$MUT2_OUT" | grep -Fq 'INJECTION_EXECUTED'; then
    pass "L8b: mutation 2 double-quote regression executed \$(touch ...) and turned L7 red (rc=1)"
  else
    printf 'rc=%s marker_exists=%s out=%s\n' "$MUT2_RC" "$(test -f "$MUT2_MARKER" && echo yes || echo no)" "$MUT2_OUT" >&2
    fail "L8b: mutation 2 did not trigger expected command-injection failure"
  fi
fi

echo ""
echo "========================================="
echo "  Test 32 Result: $PASS passed, $FAIL failed"
echo "========================================="
echo ""
[[ "$FAIL" -eq 0 ]]
