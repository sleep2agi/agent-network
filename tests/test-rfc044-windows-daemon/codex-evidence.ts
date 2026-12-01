import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

function errorEvidence(text: string, hash: typeof createHash) {
  const patterns: [string, RegExp][] = [
    ["SEND_REQUEST", /send(?:ing)? (?:the )?request/i], ["BUILDER", /builder/i],
    ["DNS", /dns|failed to lookup address|name resolution|ENOTFOUND|EAI_AGAIN/i], ["CONNECT_REFUSED", /connection refused|ECONNREFUSED/i],
    ["EPERM", /operation not permitted|\bEPERM\b/i], ["TLS_CERT", /certificate|\bTLS\b|\bSSL\b/i],
    ["KEYCHAIN", /keychain|securityd|SecurityServer/i], ["PROXY", /proxy/i], ["TIMEOUT", /timed? ?out|ETIMEDOUT/i],
    ["AUTH_401", /\b401\b|unauthorized/i], ["MODEL_UNSUPPORTED", /model.{0,40}(?:unsupported|not supported|not found)|unsupported model/i],
    ["SANDBOX", /sandbox/i], ["WEBSOCKET", /websocket/i], ["RETRYING", /retry|reconnecting/i],
  ];
  const codes = patterns.filter(([, pattern]) => pattern.test(text)).map(([code]) => code);
  const os = /\bos error\s*[:=]?\s*(-?\d{1,10})\b/i.exec(text)?.[1] ?? "NONE";
  const http = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|status(?: code)?)\s*[:=]?\s*([1-5]\d\d)\b/i.exec(text)?.[1] ?? "NONE";
  const host = /\bhttps?:\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?=[:/\s)"']|$)/i.exec(text)?.[1]?.toLowerCase();
  const target = host === "127.0.0.1" || host === "localhost" || host === "[::1]" ? "LOOPBACK" : host === "api.openai.com" ? "OPENAI" : "OTHER";
  return `codes=${codes.join(",") || "OTHER"}; target=${target}; os_error=${os}; http=${http}; length=${text.length}; sha256_8=${hash("sha256").update(text).digest("hex").slice(0, 8)}`;
}

export function codexEventError(event: { type?: string; message?: unknown; error?: { message?: unknown } }, hash: typeof createHash = createHash) {
  const text = event.type === "error" ? event.message : event.type === "turn.failed" ? event.error?.message : undefined;
  return typeof text === "string" ? errorEvidence(text, hash) : undefined;
}

/** Instrument only the private CI copy of the pinned SDK, not the CLI binary or product. */
export function installCodexEvidence(privateAgentNode: string, evidence: string) {
  const pkg = join(privateAgentNode, "node_modules", "@openai", "codex-sdk");
  assert.equal(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version, "0.133.0");
  const entry = join(pkg, "dist", "index.js");
  let code = readFileSync(entry, "utf8");
  const before = (anchor: string, insert: string) => {
    assert(code.includes(anchor) && code.indexOf(anchor) === code.lastIndexOf(anchor), "pinned SDK evidence anchor mismatch");
    code = code.replace(anchor, () => insert + "\n" + anchor);
  };
  before("        yield parsed;", `        if (["thread.started", "turn.started", "error", "turn.failed"].includes(parsed?.type)) __anetEvidence(parsed.type);
        const summary = __anetEventError(parsed ?? {}, __anetHash);
        if (summary) __anetEvidence("DIAG " + summary);`);
  before('    child.once("error", (err) => spawnError = err);', `    child.once("spawn", () => __anetEvidence("SPAWN " + child.pid));
    child.once("exit", () => __anetEvidence("EXIT " + child.pid));
    child.once("error", () => __anetEvidence("SPAWN_ERROR"));`);
  writeFileSync(evidence, "", { mode: 0o600, flag: "wx" });
  writeFileSync(entry, `import { appendFileSync as __anetAppend } from "node:fs";
import { createHash as __anetHash } from "node:crypto";
const errorEvidence = ${errorEvidence.toString()};
const __anetEventError = ${codexEventError.toString()};
function __anetEvidence(line) { try { __anetAppend(${JSON.stringify(evidence)}, line + "\\n"); } catch {} }
${code}`);
}

export function codexSdkEvidence(file: string) {
  const events = new Set<string>();
  const diagnostics = new Set<string>();
  const live = new Set<number>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (["thread.started", "turn.started", "error", "turn.failed"].includes(line)) events.add(line);
    if (/^DIAG codes=[A-Z0-9_,]+; target=(?:LOOPBACK|OPENAI|OTHER); os_error=(?:NONE|-?[0-9]{1,10}); http=(?:NONE|[1-5][0-9]{2}); length=[0-9]+; sha256_8=[a-f0-9]{8}$/.test(line)) diagnostics.add(line.slice(5));
    const pid = /^(SPAWN|EXIT) ([1-9][0-9]{0,8})$/.exec(line);
    if (pid?.[1] === "SPAWN") live.add(Number(pid[2]));
    if (pid?.[1] === "EXIT") live.delete(Number(pid[2]));
  }
  const alive = [...live].some(pid => {
    try { process.kill(pid, 0); return true; }
    catch { return false; }
  });
  return { summary: `sdk_events=${[...events].join(",") || "NONE"}; child_alive=${alive ? "YES" : "NO"}`, diagnostics };
}
