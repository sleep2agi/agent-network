// Controlled local-file delivery for the DSH CommHub plugin.
//
// The agent may only send files that already live under an explicit upload
// root (the DSH workspace by default). Paths are resolved and realpath-checked
// before any bytes leave the machine, so `..` and symlink escapes fail closed.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

const MIME_BY_EXT = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
};

export function guessMime(name) {
  return MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream";
}

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Resolve a user-supplied path to a regular file under one of `roots`. */
export function resolveControlledFile(inputPath, roots, cwd = process.cwd()) {
  if (typeof inputPath !== "string" || !inputPath.trim()) throw new Error("path is required");
  if (inputPath.includes("\0")) throw new Error("path contains a NUL byte");
  const allowed = (Array.isArray(roots) ? roots : [roots]).filter(Boolean).map((root) => realpathSync(resolve(root)));
  if (!allowed.length) throw new Error("no upload roots configured");

  const absolute = resolve(cwd, inputPath);
  let real;
  try { real = realpathSync(absolute); } catch { throw new Error(`file not found: ${inputPath}`); }
  if (!allowed.some((root) => inside(root, real))) {
    throw new Error("file is outside the configured upload roots");
  }
  const st = statSync(real);
  if (!st.isFile()) throw new Error("path is not a regular file");
  if (st.size > MAX_UPLOAD_BYTES) throw new Error(`file exceeds the ${MAX_UPLOAD_BYTES}-byte upload limit`);
  return { path: real, size: st.size };
}

export function describeControlledFile(file, { name, mime } = {}) {
  const displayName = typeof name === "string" && name.trim() ? name.trim() : file.path.split(/[\\/]/).pop();
  return {
    path: file.path,
    size: file.size,
    name: displayName,
    mime: typeof mime === "string" && mime.trim() ? mime.trim() : guessMime(displayName),
  };
}

/** Read once after validation; callers upload the returned buffer immediately. */
export function readControlledFile(file) {
  return readFileSync(file.path);
}
