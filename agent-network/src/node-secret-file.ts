/**
 * #2056 (#909) — `anet node secret` reads the node's own `secrets.env`.
 *
 * This file only ever exposes the **names** of the keys the node will load.
 * Values are parsed and dropped in `readNodeSecretKeys`; every function here
 * returns names or a count, never a value.
 *
 * Why a small local reader instead of importing agent-node's loader: the `anet`
 * CLI lives in the agent-network package, which does not depend on agent-node
 * (same split as `os-user.ts`). The on-disk contract is shared by #637's
 * loader in agent-node: `<node dir>/secrets.env`, 0600, one `KEY=VALUE` per
 * line, reserved keys ignored.
 *
 * Safety rules, same as the node-side collector:
 *   * `lstat` — symlinks and non-regular files report nothing instead of
 *     following a path this node may not own;
 *   * reserved keys (PATH / LD_* / NODE_* …) are not secrets;
 *   * names are sorted and capped so a pathological file cannot flood output.
 */
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isReservedEnvKey } from "./shared/reserved-env.js";

export const SECRET_KEYS_FILE = "secrets.env";
export const NODE_SECRET_KEYS_MAX = 50;
export const NODE_SECRETS_MAX_BYTES = 256 * 1024;
const KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const SECRET_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SECRET_VALUE_MAX_BYTES = 8 * 1024;

export function nodeSecretFilePath(nodeDir: string): string {
  return join(nodeDir, SECRET_KEYS_FILE);
}

export type NodeSecretKeysRead =
  | { kind: "ok"; keys: string[] }
  | { kind: "missing" }
  | { kind: "unsafe"; reason: string };

export type NodeSecretsUnsafeCode =
  | "symlink"
  | "not_regular_file"
  | "hardlinked"
  | "wrong_owner"
  | "bad_mode"
  | "too_large"
  | "parse_error"
  | "unreadable";

export type NodeSecretsEnvRead =
  | { kind: "ok"; values: Record<string, string> }
  | { kind: "missing" }
  | { kind: "unsafe"; code: NodeSecretsUnsafeCode; reason: string; hint: string };

export interface ReadNodeSecretsEnvOptions {
  /** Override expected owner uid (test-only; defaults to process.getuid?.()). */
  expectedUid?: number;
  /** Override platform (test-only; defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Override max file size in bytes (defaults to NODE_SECRETS_MAX_BYTES). */
  maxBytes?: number;
}

function parseSecretsEnvLine(line: string): { key: string; value: string } | null | string {
  let t = line.replace(/^\s+/, "");
  if (t === "" || t.startsWith("#")) return null;
  t = t.replace(/^export\s+/, "");
  const eq = t.indexOf("=");
  if (eq < 0) return "not a KEY=value line";
  const key = t.slice(0, eq).trim();
  if (!SECRET_ENV_KEY_RE.test(key)) return "key must match ^[A-Z_][A-Z0-9_]{0,127}$";
  const rest = t.slice(eq + 1).replace(/^\s+/, "");
  const q = rest[0];
  if (q === "'" || q === '"') {
    let value = "";
    let i = 1;
    let closed = false;
    for (; i < rest.length; i++) {
      const c = rest[i]!;
      if (c === q) { closed = true; i++; break; }
      if (q === '"' && c === "\\" && i + 1 < rest.length) {
        const n = rest[++i]!;
        value += n === "n" ? "\n" : n === "r" ? "\r" : n === "t" ? "\t" : n;
        continue;
      }
      value += c;
    }
    if (!closed) return "unterminated quote";
    const tail = rest.slice(i).trim();
    if (tail !== "" && !tail.startsWith("#")) return "text after the closing quote";
    return { key, value };
  }
  return { key, value: rest.trim() };
}

/**
 * #5944 — Launcher-internal reader for `<nodeDir>/secrets.env`.
 * Mirrors agent-node's #637 security contract (0600, regular non-symlink file,
 * current-user owner, single link, bounded size) so `anet node start` can
 * validate and delegate `_envRef` entries backed by `secrets.env` without ever
 * leaking secret values into errors, logs, or launcher `childEnv`.
 */
export function readNodeSecretsEnv(
  nodeDir: string,
  options: ReadNodeSecretsEnvOptions = {},
): NodeSecretsEnvRead {
  const path = nodeSecretFilePath(nodeDir);
  const platform = options.platform ?? process.platform;
  const expectedUid = options.expectedUid ?? process.getuid?.();
  const maxBytes = options.maxBytes ?? NODE_SECRETS_MAX_BYTES;

  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(path);
  } catch (e: any) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return { kind: "missing" };
    return {
      kind: "unsafe",
      code: "unreadable",
      reason: `无法读取密钥文件 ${path}（${e?.code ?? "unknown"}），已拒绝读取`,
      hint: `请检查文件权限（chmod 600 ${path}）后重试 anet node start`,
    };
  }
  if (lst.isSymbolicLink()) {
    return {
      kind: "unsafe",
      code: "symlink",
      reason: `密钥文件 ${path} 是符号链接（symlink），已拒绝读取`,
      hint: `请移除该软链并重建 0600 普通文件：rm ${path} && anet node secret set <alias> <KEY>`,
    };
  }
  if (!lst.isFile()) {
    return {
      kind: "unsafe",
      code: "not_regular_file",
      reason: `密钥文件 ${path} 不是普通文件，已拒绝读取`,
      hint: `请移除该路径并重建 0600 普通文件：rm -rf ${path} && anet node secret set <alias> <KEY>`,
    };
  }

  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  } catch (e: any) {
    if (e && e.code === "ENOENT") return { kind: "missing" };
    if (e && e.code === "ELOOP") {
      return {
        kind: "unsafe",
        code: "symlink",
        reason: `密钥文件 ${path} 是符号链接（symlink），已拒绝读取`,
        hint: `请移除该软链并重建 0600 普通文件：rm ${path} && anet node secret set <alias> <KEY>`,
      };
    }
    return {
      kind: "unsafe",
      code: "unreadable",
      reason: `无法打开密钥文件 ${path}（${e?.code ?? "unknown"}），已拒绝读取`,
      hint: `请检查文件属主与权限（chmod 600 ${path}）后重试 anet node start`,
    };
  }

  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
      return {
        kind: "unsafe",
        code: "not_regular_file",
        reason: `密钥文件 ${path} 不是稳定的普通文件，已拒绝读取`,
        hint: `请确认没有并发替换该路径并重建 0600 普通文件后重试`,
      };
    }
    if (st.nlink !== 1) {
      return {
        kind: "unsafe",
        code: "hardlinked",
        reason: `密钥文件 ${path} 存在多个硬链接（nlink=${st.nlink}），已拒绝读取`,
        hint: `请重建独立 0600 文件：cp ${path} ${path}.new && chmod 600 ${path}.new && mv ${path}.new ${path}`,
      };
    }
    if (platform !== "win32" && expectedUid !== undefined && st.uid !== expectedUid) {
      return {
        kind: "unsafe",
        code: "wrong_owner",
        reason: `密钥文件 ${path} 属主（uid=${st.uid}）与当前用户（uid=${expectedUid}）不一致，已拒绝读取`,
        hint: `请修复属主与权限后重试：chown ${expectedUid} ${path} && chmod 600 ${path}`,
      };
    }
    if (platform !== "win32" && (st.mode & 0o777) !== 0o600) {
      const modeText = "0" + (st.mode & 0o777).toString(8).padStart(3, "0");
      return {
        kind: "unsafe",
        code: "bad_mode",
        reason: `密钥文件 ${path} 权限不对（当前 ${modeText}，要求 0600），已拒绝读取`,
        hint: `请运行 chmod 600 ${path} 后重试 anet node start`,
      };
    }
    if (st.size > maxBytes) {
      return {
        kind: "unsafe",
        code: "too_large",
        reason: `密钥文件 ${path} 体积过大（${st.size} bytes，上限 ${maxBytes} bytes），已拒绝读取`,
        hint: `请清理 ${path} 中多余条目（保持不超过 ${maxBytes} bytes 且权限 0600）后重试`,
      };
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  const values: Record<string, string> = Object.create(null);
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseSecretsEnvLine(lines[i]!);
    if (parsed === null) continue;
    if (typeof parsed === "string") {
      return {
        kind: "unsafe",
        code: "parse_error",
        reason: `密钥文件 ${path} 第 ${i + 1} 行格式无效（${parsed}），已拒绝读取`,
        hint: `请修正 ${path} 第 ${i + 1} 行（每行 KEY=value 或 KEY="value"；报错不含密钥值）后重试`,
      };
    }
    if (Buffer.byteLength(parsed.value, "utf8") > SECRET_VALUE_MAX_BYTES) {
      return {
        kind: "unsafe",
        code: "parse_error",
        reason: `密钥文件 ${path} 第 ${i + 1} 行的值超过 ${SECRET_VALUE_MAX_BYTES} bytes 上限，已拒绝读取`,
        hint: `请检查并缩短 ${path} 第 ${i + 1} 行的值后重试`,
      };
    }
    if (isReservedEnvKey(parsed.key)) continue;
    values[parsed.key] = parsed.value;
  }
  return { kind: "ok", values };
}

/** Names only. Never returns values, and never throws. */
export function readNodeSecretKeys(nodeDir: string): NodeSecretKeysRead {
  let raw: string;
  let st: ReturnType<typeof lstatSync>;
  try {
    const path = nodeSecretFilePath(nodeDir);
    st = lstatSync(path);
    if (st.isSymbolicLink()) return { kind: "unsafe", reason: "secrets.env is a symlink; not following it" };
    if (!st.isFile()) return { kind: "unsafe", reason: "secrets.env is not a regular file" };
    raw = readFileSync(path, "utf8");
  } catch (e: any) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return { kind: "missing" };
    return { kind: "unsafe", reason: `cannot read secrets.env: ${e?.code ?? e?.message ?? "unknown"}` };
  }
  const keys = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!KEY_RE.test(key)) continue;
    if (isReservedEnvKey(key)) continue;
    keys.add(key);
  }
  return { kind: "ok", keys: [...keys].sort().slice(0, NODE_SECRET_KEYS_MAX) };
}

/** File mode warning: the loader refuses a secrets.env that is not 0600, so the
 *  CLI should say so instead of printing a list the node will silently skip. */
export function nodeSecretFileModeWarning(nodeDir: string): string | null {
  try {
    const st = lstatSync(nodeSecretFilePath(nodeDir));
    if (!st.isFile()) return null;
    const mode = st.mode & 0o777;
    if (mode === 0o600) return null;
    return `secrets.env is mode ${mode.toString(8).padStart(3, "0")}; the node loader only applies 0600 (run: chmod 600 <path>)`;
  } catch {
    return null;
  }
}

export type NodeSecretWriteResult =
  | { kind: "ok"; changed: boolean }
  | { kind: "rejected"; reason: string };

/** Replace the value of one key, or append it. Line-based so comments and the
 *  operator's own ordering survive; only the matching line is rewritten.
 *
 *  The value arrives from the caller (CLI reads stdin) — it is never logged,
 *  never echoed, and never put in an error message. */
export function writeNodeSecret(nodeDir: string, key: string, value: string): NodeSecretWriteResult {
  const bad = validateKeyValue(key, value);
  if (bad) return bad;
  const read = readForEdit(nodeDir);
  if (read.kind === "unsafe") return { kind: "rejected", reason: read.reason };
  const lines = read.kind === "ok" ? [...read.lines] : [];
  const rendered = `${key}=${quoteIfNeeded(value)}`;
  const hits = lines.map((line, index) => (lineKey(line) === key ? index : -1)).filter(i => i >= 0);
  if (hits.length === 0) {
    lines.push(rendered);
  } else {
    // Keep the operator's position; collapse duplicates (the loader would take
    // the last one, which makes "why is my value ignored" impossible to see).
    lines[hits[0]] = rendered;
    for (const index of hits.slice(1).reverse()) lines.splice(index, 1);
  }
  const wrote = writeAll(nodeDir, lines);
  return wrote ?? { kind: "ok", changed: true };
}

function lineKey(line: string): string | null {
  const eq = line.indexOf("=");
  if (eq <= 0) return null;
  const candidate = line.slice(0, eq).trim();
  return KEY_RE.test(candidate) ? candidate : null;
}

/** Drop the key's line(s). Returns changed=false when the key was not present. */
export function removeNodeSecret(nodeDir: string, key: string): NodeSecretWriteResult {
  const check = validateKeyValue(key, "x");
  if (check) return check;
  const read = readForEdit(nodeDir);
  if (read.kind === "unsafe") return { kind: "rejected", reason: read.reason };
  if (read.kind === "missing") return { kind: "ok", changed: false };
  let changed = false;
  const out = read.lines.filter(line => {
    const eq = line.indexOf("=");
    if (eq <= 0) return true;
    if (line.slice(0, eq).trim() !== key) return true;
    changed = true;
    return false;
  });
  if (!changed) return { kind: "ok", changed: false };
  const wrote = writeAll(nodeDir, out);
  if (wrote) return wrote;
  return { kind: "ok", changed: true };
}

function validateKeyValue(key: string, value: string): { kind: "rejected"; reason: string } | null {
  if (!KEY_RE.test(key)) return { kind: "rejected", reason: "key must match ^[A-Z_][A-Z0-9_]{0,63}$" };
  if (isReservedEnvKey(key)) return { kind: "rejected", reason: `${key} is a reserved key, not a secret` };
  if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
    return { kind: "rejected", reason: "value must be a single line (no newline / NUL)" };
  }
  if (value.length > 8192) return { kind: "rejected", reason: "value is longer than 8192 bytes" };
  return null;
}

/** Keep simple values unquoted so the file stays readable; quote anything with
 *  spaces or shell-significant characters the loader would otherwise trim. */
function quoteIfNeeded(value: string): string {
  if (value === "") return "";
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function readForEdit(nodeDir: string): { kind: "ok"; lines: string[] } | { kind: "missing" } | { kind: "unsafe"; reason: string } {
  try {
    const path = nodeSecretFilePath(nodeDir);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return { kind: "unsafe", reason: "secrets.env is a symlink; refusing to write through it" };
    if (!st.isFile()) return { kind: "unsafe", reason: "secrets.env is not a regular file" };
    const raw = readFileSync(path, "utf8");
    const lines = raw.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return { kind: "ok", lines };
  } catch (e: any) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return { kind: "missing" };
    return { kind: "unsafe", reason: `cannot read secrets.env: ${e?.code ?? e?.message ?? "unknown"}` };
  }
}

/** Write via a sibling temp file + rename, so a crash cannot leave a half file.
 *  The temp file is created 0600 and the final chmod is 0600 as well. */
function writeAll(nodeDir: string, lines: string[]): { kind: "rejected"; reason: string } | null {
  try {
    mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
    const target = nodeSecretFilePath(nodeDir);
    const tmp = `${target}.tmp-${process.pid}`;
    try { unlinkSync(tmp); } catch {}
    const fd = openSync(tmp, "w", 0o600);
    try {
      const body = lines.length ? `${lines.join("\n")}\n` : "";
      writeSync(fd, body);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, target);
    return null;
  } catch (e: any) {
    return { kind: "rejected", reason: `cannot write secrets.env: ${e?.code ?? e?.message ?? "unknown"}` };
  }
}
