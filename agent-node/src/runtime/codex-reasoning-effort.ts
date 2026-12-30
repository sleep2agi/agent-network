// Mirror of agent-network/src/codex-reasoning-effort.ts (packages do not cross-import).

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CODEX_MODEL_REASONING_EFFORT_KEY = "model_reasoning_effort";

import { isModelReasoningEffort, REASONING_EFFORT_VALUES, type ModelReasoningEffort } from "./codex-config-flags.js";

export { REASONING_EFFORT_VALUES, type ModelReasoningEffort };
export type ReasoningEffortValue = ModelReasoningEffort;

export function isReasoningEffortValue(v: unknown): v is ReasoningEffortValue {
  return isModelReasoningEffort(v);
}

export function reasoningEffortValidationReason(): string {
  return `must be one of ${REASONING_EFFORT_VALUES.join("/")}`;
}

export function mergeModelReasoningEffortIntoToml(existing: string, effort: ReasoningEffortValue): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const trimmed = existing.endsWith("\n") ? existing.slice(0, -1) : existing;
  const lines = trimmed.length ? trimmed.split(/\r?\n/) : [];
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const keyRe = new RegExp(`^\\s*${CODEX_MODEL_REASONING_EFFORT_KEY}\\s*=`);
  const newLine = `${CODEX_MODEL_REASONING_EFFORT_KEY} = ${JSON.stringify(effort)}`;
  let inSection = false;
  let replaced = false;
  const out: string[] = [];

  for (const line of lines) {
    const header = headerRe.exec(line);
    if (header) {
      inSection = true;
      out.push(line);
      continue;
    }
    if (!inSection && keyRe.test(line)) {
      out.push(newLine);
      replaced = true;
      continue;
    }
    out.push(line);
  }
  if (!replaced) {
    if (out.length > 0 && out[out.length - 1] !== "") out.push("");
    out.unshift(newLine);
  }
  const body = out.join(eol);
  return body.endsWith("\n") || body.length === 0 ? body + (body.length ? "" : eol) : body + eol;
}

/** Write `model_reasoning_effort` into `<codexHome>/config.toml` (0600, dir 0700). */
export function applyReasoningEffortToCodexHome(codexHome: string, effort: ReasoningEffortValue): void {
  const path = join(codexHome, "config.toml");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  let existing = "";
  try {
    if (existsSync(path)) existing = readFileSync(path, "utf8");
  } catch { /* first write */ }
  const next = mergeModelReasoningEffortIntoToml(existing, effort);
  writeFileSync(path, next, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* win32 */ }
}

export type SyncCodexHomeReasoningEffortResult =
  | { written: true; path: string }
  | { written: false; reason: "no_codex_home" | "invalid_effort" };

/**
 * Sync `model_reasoning_effort` into `<codexHome>/config.toml` only when the
 * node owns a dedicated `codexHome` directory. When `codexHome` is null/empty,
 * skip writing (never crash with ERR_INVALID_ARG_TYPE and never touch shared
 * `~/.codex/config.toml`); per-turn `getTurnOverrides` applies the flag via `turn/start`.
 */
export function syncReasoningEffortToCodexHome(
  codexHome: string | null | undefined,
  effort: unknown,
  writeFn: (codexHome: string, effort: ReasoningEffortValue) => void = applyReasoningEffortToCodexHome,
): SyncCodexHomeReasoningEffortResult {
  if (!isReasoningEffortValue(effort)) {
    return { written: false, reason: "invalid_effort" };
  }
  const trimmed = typeof codexHome === "string" ? codexHome.trim() : "";
  if (!trimmed) {
    return { written: false, reason: "no_codex_home" };
  }
  writeFn(trimmed, effort);
  return { written: true, path: join(trimmed, "config.toml") };
}
