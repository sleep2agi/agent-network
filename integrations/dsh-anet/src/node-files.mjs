// Read-only project folder transport for the ANet App.
// Ported from agent-node/src/runtime/node-files.ts with extra DSH/ANet secret roots.
import { promises as fs } from "node:fs";
import path from "node:path";

export const NODE_FILE_READ_MAX_BYTES = 256 * 1024;
export const NODE_FILES_LIST_MAX = 1000;
export const NODE_FILE_PATH_MAX = 1024;
export const NODE_FILES_RESULT_MAX_CHARS = 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

const SECRET_DIRS = new Set([
  ".git", ".dsh", ".anet", ".ssh", ".gnupg", ".aws", ".codex", ".grok",
  ".claude", ".gemini", "codex-home",
]);
const SKIPPED_DIRS = new Set(["node_modules"]);
const SECRET_EXACT = new Set(["auth.json", ".npmrc", ".netrc", ".git-credentials"]);

const splitSegs = (p) => p.split("/").filter((s) => s !== "" && s !== ".").map((s) => s.toLowerCase());

export function secretReasonFor(relPosix, rootAbs = "") {
  const rootSegs = splitSegs(rootAbs);
  const lower = splitSegs(relPosix);
  for (const s of rootSegs) if (SECRET_DIRS.has(s)) return "secret";
  if (lower.length === 0) return null;
  for (const s of lower) if (SECRET_DIRS.has(s)) return "secret";
  const base = lower[lower.length - 1];
  if (base.startsWith(".env")) return "secret";
  if (SECRET_EXACT.has(base)) return "secret";
  if (base.endsWith(".npmrc") || base.endsWith(".netrc")) return "secret";
  if (base.startsWith("id_")) return "secret";
  if (base.startsWith("credentials")) return "secret";
  if (/\.(pem|key|p12|pfx)$/.test(base)) return "secret";
  if (base.startsWith("config.json") && [...rootSegs, ...lower.slice(0, -1)].some((s) => s === ".anet" || s === ".dsh")) return "secret";
  return null;
}

export function noDescendReasonFor(relPosix, rootAbs = "") {
  if (secretReasonFor(relPosix, rootAbs)) return "secret";
  const segs = relPosix.split("/").filter((s) => s !== "" && s !== ".");
  for (const s of segs) if (SKIPPED_DIRS.has(s.toLowerCase())) return "skipped";
  return null;
}

export function normalizeNodeRelPath(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") throw new Error("invalid path: not a string");
  if (raw.length > NODE_FILE_PATH_MAX) throw new Error("invalid path: too long");
  if (raw.includes("\0") || raw.includes("\\")) throw new Error("invalid path: NUL or backslash");
  if (raw.startsWith("/") || raw.startsWith("~") || /^[A-Za-z]:/.test(raw)) throw new Error("invalid path: must be relative to the work dir");
  const segs = raw.split("/").filter((s) => s !== "" && s !== ".");
  if (segs.some((s) => s === "..")) throw new Error("invalid path: .. is not allowed");
  return segs.join("/");
}

function isInsideOrSame(child, parent) {
  if (child === parent) return true;
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const toPosix = (p) => p.split(path.sep).join("/");

async function resolveInsideWorkDir(workDir, rel) {
  const rootReal = await fs.realpath(path.resolve(workDir));
  let real;
  try {
    real = await fs.realpath(path.join(rootReal, rel));
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw new Error(`not found: ${rel || "."}`);
    throw err;
  }
  if (!isInsideOrSame(real, rootReal)) throw new Error(`refused: ${rel} resolves outside the work dir`);
  return { rootReal, real, relReal: toPosix(path.relative(rootReal, real)) };
}

function entryType(d) {
  if (d.isSymbolicLink()) return "symlink";
  if (d.isDirectory()) return "dir";
  if (d.isFile()) return "file";
  return "other";
}

export async function listNodeFiles(workDir, rawPath) {
  const rel = normalizeNodeRelPath(rawPath);
  const { rootReal, real, relReal } = await resolveInsideWorkDir(workDir, rel);
  const root = toPosix(rootReal);
  const blocked = noDescendReasonFor(rel, root);
  if (blocked) throw new Error(`refused: ${rel || "."} is not browsable (${blocked})`);
  const blockedReal = noDescendReasonFor(relReal, root);
  if (blockedReal) throw new Error(`refused: ${rel} is not browsable (${blockedReal})`);
  const st = await fs.stat(real);
  if (!st.isDirectory()) throw new Error(`not a directory: ${rel || "."}`);

  const dirents = await fs.readdir(real, { withFileTypes: true });
  const rows = dirents.map((d) => ({ name: d.name, type: entryType(d) }));
  rows.sort((a, b) => {
    const da = a.type === "dir" ? 0 : 1;
    const db = b.type === "dir" ? 0 : 1;
    if (da !== db) return da - db;
    const x = a.name.toLowerCase();
    const y = b.name.toLowerCase();
    if (x !== y) return x < y ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const total = rows.length;
  const picked = rows.slice(0, NODE_FILES_LIST_MAX);
  const entries = [];
  for (const r of picked) {
    const childRel = rel ? `${rel}/${r.name}` : r.name;
    const abs = path.join(real, r.name);
    const e = { name: r.name, type: r.type };
    let lst = null;
    try { lst = await fs.lstat(abs); } catch { lst = null; }
    if (lst) e.mtime = Math.round(lst.mtimeMs);
    let secret = secretReasonFor(childRel, root);
    if (r.type === "symlink") {
      e.link_type = null;
      try {
        const target = await fs.realpath(abs);
        if (isInsideOrSame(target, rootReal)) {
          const tst = await fs.stat(target);
          e.link_type = tst.isDirectory() ? "dir" : tst.isFile() ? "file" : null;
          const targetRel = toPosix(path.relative(rootReal, target));
          if (!secret) secret = secretReasonFor(targetRel, root);
          if (e.link_type === "dir" && noDescendReasonFor(targetRel, root)) e.no_descend = true;
        }
      } catch {
        e.link_type = null;
      }
    }
    if (secret) {
      e.hidden_reason = "secret";
      if (r.type === "dir" || e.link_type === "dir") e.no_descend = true;
    } else if (r.type === "dir" && noDescendReasonFor(childRel, root)) {
      e.hidden_reason = "skipped";
      e.no_descend = true;
    } else if (r.type === "file" && lst) {
      e.size = lst.size;
    }
    entries.push(e);
  }
  return { path: rel, entries, truncated: total > picked.length, total };
}

function looksBinary(buf) {
  const n = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

export async function readNodeFile(workDir, rawPath) {
  const rel = normalizeNodeRelPath(rawPath);
  if (rel === "") throw new Error("invalid path: a file path is required");
  const name = rel.split("/").pop();
  if (secretReasonFor(rel)) return { path: rel, name, kind: "secret", hidden_reason: "secret" };
  const { rootReal, real, relReal } = await resolveInsideWorkDir(workDir, rel);
  const root = toPosix(rootReal);
  if (secretReasonFor(rel, root) || secretReasonFor(relReal, root)) {
    return { path: rel, name, kind: "secret", hidden_reason: "secret" };
  }
  if (noDescendReasonFor(relReal, root) || noDescendReasonFor(rel, root)) {
    throw new Error(`refused: ${rel} is inside a directory that is not browsable`);
  }
  const st = await fs.stat(real);
  if (!st.isFile()) throw new Error(`not a regular file: ${rel}`);
  const base = { path: rel, name, size: st.size, mtime: Math.round(st.mtimeMs) };
  if (st.size > NODE_FILE_READ_MAX_BYTES) return { ...base, kind: "too_large" };
  const buf = await fs.readFile(real);
  if (looksBinary(buf)) return { ...base, kind: "binary" };
  const result = { ...base, kind: "text", content: buf.toString("utf8") };
  if (JSON.stringify(result).length > NODE_FILES_RESULT_MAX_CHARS) return { ...base, kind: "too_large" };
  return result;
}
