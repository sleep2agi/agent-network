import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, writeSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, normalize, parse, sep } from "node:path";

function safeWindowsPath(path: string): boolean {
  const root = parse(path).root;
  return /^[a-z]:\\$/i.test(root) && path.slice(root.length).split("\\").every(part =>
    !/[:<>"|?*\x00-\x1f]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part));
}

export const sameCloneFile = (a: BigIntStats, b: BigIntStats) => a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
export function sameClonePath(a: string, b: string): boolean {
  return process.platform === "win32" ? normalize(a).toLowerCase() === normalize(b).toLowerCase() : a === b;
}

/** APFS decides which spellings resolve to the same entry. Never fold or normalize names here. */
export function sameCloneEntry(a: string, b: string): boolean {
  if (a === b) return true;
  if (process.platform !== "darwin") return sameClonePath(a, b);
  try {
    const left = lstatSync(a, { bigint: true });
    const right = lstatSync(b, { bigint: true });
    return !left.isSymbolicLink() && !right.isSymbolicLink() &&
      (left.mode & 0o170000n) === (right.mode & 0o170000n) && sameCloneFile(left, right);
  } catch {
    return false;
  }
}

function noLinkEntry(path: string, directory: boolean): BigIntStats {
  const entry = lstatSync(path, { bigint: true });
  if (entry.isSymbolicLink() || (directory ? !entry.isDirectory() : !entry.isFile())) throw Error("source_path_unsafe");
  return entry;
}

/** Do not silently canonicalize a recorded path after it has moved. */
function proveClonePath(path: string, directory: boolean): { leaf: BigIntStats; canonical: string } {
  if (!isAbsolute(path) || normalize(path) !== path || (process.platform === "win32" && !safeWindowsPath(path))) throw Error("source_path_unsafe");
  const leaf = noLinkEntry(path, directory);
  const windowsAncestors = process.platform === "win32" ? new Map<string, BigIntStats>() : undefined;
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const entry = noLinkEntry(parent, true);
    windowsAncestors?.set(parent, entry);
    if (dirname(parent) === parent) break;
  }
  const canonical = realpathSync.native(path);
  if (process.platform === "win32") {
    if (!safeWindowsPath(canonical) || normalize(canonical) !== canonical) throw Error("source_path_unsafe");
    if (canonical !== path) {
      // NTFS short names are aliases, not links. Prove identity at each
      // component on both spellings before trusting the long spelling.
      if (!sameCloneFile(leaf, noLinkEntry(canonical, directory))) throw Error("source_path_unsafe");
      for (let a = dirname(path), b = dirname(canonical); ; a = dirname(a), b = dirname(b)) {
        const before = windowsAncestors?.get(a);
        if (!before || !sameCloneFile(before, noLinkEntry(a, true)) ||
            !sameCloneFile(before, noLinkEntry(b, true))) throw Error("source_path_unsafe");
        const atRoot = dirname(a) === a;
        if (atRoot !== (dirname(b) === b)) throw Error("source_path_unsafe");
        if (atRoot) break;
      }
      if (!sameCloneFile(leaf, noLinkEntry(path, directory))) throw Error("source_path_unsafe");
    }
  } else if (!sameCloneEntry(canonical, path)) throw Error("source_path_unsafe");
  return { leaf, canonical };
}

export function assertClonePath(path: string, directory: boolean): BigIntStats {
  return proveClonePath(path, directory).leaf;
}

export function canonicalWindowsClonePath(path: string, directory: boolean): string {
  const proof = proveClonePath(path, directory);
  return process.platform === "win32" ? proof.canonical : path;
}

function withCloneFile<T>(path: string, use: (fd: number, opened: BigIntStats) => T, privateFile = false, allowOwnedLinks = false): T {
  if (privateFile && process.platform === "win32") throw Error("source_secret_permissions_unverified");
  const before = assertClonePath(path, false);
  const parents: number[] = [];
  let fd: number | undefined;
  try {
    let openPath = path;
    if (process.platform === "linux") {
      const O_PATH = 0o10000000; // Linux: pin ancestors without requiring directory read permission.
      const dirFlags = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
      parents.push(openSync("/", dirFlags));
      for (const part of dirname(path).split(sep).filter(Boolean)) {
        parents.push(openSync(`/proc/self/fd/${parents.at(-1)}/${part}`, dirFlags));
      }
      openPath = `/proc/self/fd/${parents.at(-1)}/${basename(path)}`;
    }
    fd = openSync(openPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink < 1n || (!allowOwnedLinks && opened.nlink !== 1n) ||
        (allowOwnedLinks && process.getuid && opened.uid !== BigInt(process.getuid())) ||
        (privateFile && ((opened.mode & 0o077n) !== 0n || Number(opened.uid) !== process.getuid?.()))) throw Error("source_path_unsafe");
    if (opened.uid !== before.uid || !sameCloneFile(before, opened) ||
        !sameCloneFile(opened, assertClonePath(path, false))) throw Error("source_changed_since_registration");
    if (process.platform === "linux" && realpathSync.native(`/proc/self/fd/${fd}`) !== path) throw Error("source_path_unsafe");
    const result = use(fd, opened);
    const after = fstatSync(fd, { bigint: true });
    if (!sameCloneFile(after, assertClonePath(path, false)) || !sameCloneFile(after, opened) || after.nlink < 1n ||
        (!allowOwnedLinks && after.nlink !== 1n) || after.uid !== opened.uid)
      throw Error("source_changed_since_registration");
    return result;
  } finally {
    if (fd !== undefined) closeSync(fd);
    for (const parent of parents.reverse()) closeSync(parent);
  }
}

/** Config/registry/secret state must not change while being read. */
export function readCloneFile(path: string, maxBytes: number, privateFile = false): Buffer {
  return readStable(path, maxBytes, privateFile, false);
}

export function readCloneInstructions(path: string, maxBytes: number): Buffer {
  return readStable(path, maxBytes, false, true);
}

function readStable(path: string, maxBytes: number, privateFile: boolean, allowOwnedLinks: boolean): Buffer {
  return withCloneFile(path, (fd, opened) => {
    if (opened.size > BigInt(maxBytes)) throw Error("source_path_unsafe");
    const data = Buffer.allocUnsafe(Number(opened.size) + 1);
    let length = 0;
    while (length < data.length) {
      const count = readSync(fd, data, length, data.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (BigInt(length) !== opened.size || after.ctimeNs !== opened.ctimeNs || after.mtimeNs !== opened.mtimeNs)
      throw Error("source_changed_since_registration");
    return data.subarray(0, length);
  }, privateFile, allowOwnedLinks);
}

/** Fixed-length snapshot of append-only vendor state, with bounded memory. */
export function streamCloneSnapshot(path: string, out: number, jsonl: boolean): void {
  withCloneFile(path, (fd, opened) => {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let offset = 0n;
    let complete = 0n;
    while (offset < opened.size) {
      const remaining = opened.size - offset;
      const count = readSync(fd, buf, 0, remaining < BigInt(buf.length) ? Number(remaining) : buf.length, null);
      if (!count) throw Error("source_changed_since_registration");
      if (jsonl) {
        const newline = buf.subarray(0, count).lastIndexOf(10);
        if (newline >= 0) complete = offset + BigInt(newline + 1);
      }
      for (let written = 0; written < count;) {
        const n = writeSync(out, buf, written, count - written, null);
        if (!n) throw Error("session_write_failed");
        written += n;
      }
      offset += BigInt(count);
    }
    if (fstatSync(fd, { bigint: true }).size < opened.size) throw Error("source_changed_since_registration");
    if (jsonl && complete !== offset) {
      if (complete === 0n) throw Error("session_no_complete_lines");
      if (complete > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("session_size_unsupported");
      ftruncateSync(out, Number(complete));
    }
  }, false, true);
}
