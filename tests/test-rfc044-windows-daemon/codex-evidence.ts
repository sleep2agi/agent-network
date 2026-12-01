import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
  before("        yield parsed;", `        if (["thread.started", "turn.started", "error"].includes(parsed?.type)) __anetEvidence(parsed.type);`);
  before('    child.once("error", (err) => spawnError = err);', `    child.once("spawn", () => __anetEvidence("SPAWN " + child.pid));
    child.once("exit", () => __anetEvidence("EXIT " + child.pid));
    child.once("error", () => __anetEvidence("SPAWN_ERROR"));`);
  writeFileSync(evidence, "", { mode: 0o600, flag: "wx" });
  writeFileSync(entry, `import { appendFileSync as __anetAppend } from "node:fs";
function __anetEvidence(line) { try { __anetAppend(${JSON.stringify(evidence)}, line + "\\n"); } catch {} }
${code}`);
}

export function codexSdkEvidence(file: string) {
  const events = new Set<string>();
  const live = new Set<number>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (["thread.started", "turn.started", "error"].includes(line)) events.add(line);
    const pid = /^(SPAWN|EXIT) ([1-9][0-9]{0,8})$/.exec(line);
    if (pid?.[1] === "SPAWN") live.add(Number(pid[2]));
    if (pid?.[1] === "EXIT") live.delete(Number(pid[2]));
  }
  const alive = [...live].some(pid => {
    try { process.kill(pid, 0); return true; }
    catch { return false; }
  });
  return `sdk_events=${[...events].join(",") || "NONE"}; child_alive=${alive ? "YES" : "NO"}`;
}
