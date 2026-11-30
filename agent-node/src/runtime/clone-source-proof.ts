import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, normalize, sep } from "node:path";

const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

/** Do not silently canonicalize a recorded path after it has moved. */
export function assertClonePath(path: string, directory: boolean): Stats {
  if (!isAbsolute(path) || normalize(path) !== path) throw Error("source_path_unsafe");
  const leaf = lstatSync(path);
  if (leaf.isSymbolicLink() || (directory ? !leaf.isDirectory() : !leaf.isFile())) throw Error("source_path_unsafe");
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const st = lstatSync(parent);
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error("source_path_unsafe");
    if (dirname(parent) === parent) break;
  }
  if (realpathSync.native(path) !== path) throw Error("source_path_unsafe");
  return leaf;
}

/** Read via the verified descriptor, not by reopening the pathname. */
export function readCloneFile(path: string, maxBytes: number, privateFile = false): Buffer {
  if (!constants.O_NOFOLLOW) throw Error("source_os_unsupported");
  const before = assertClonePath(path, false);
  const parents: number[] = [];
  let fd: number | undefined;
  try {
    let openPath = path;
    if (process.platform === "linux") {
      const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
      parents.push(openSync("/", dirFlags));
      for (const part of dirname(path).split(sep).filter(Boolean)) {
        parents.push(openSync(`/proc/self/fd/${parents.at(-1)}/${part}`, dirFlags));
      }
      openPath = `/proc/self/fd/${parents.at(-1)}/${basename(path)}`;
    }
    fd = openSync(openPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !same(before, opened) || opened.size > maxBytes ||
        (privateFile && ((opened.mode & 0o077) !== 0 || opened.uid !== process.getuid?.()))) throw Error("source_path_unsafe");
    if (process.platform === "linux" && realpathSync.native(`/proc/self/fd/${fd}`) !== path) throw Error("source_path_unsafe");
    const data = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < data.length) {
      const count = readSync(fd, data, length, data.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd);
    if (!same(after, assertClonePath(path, false)) || !same(after, opened) || length !== opened.size ||
        after.ctimeMs !== opened.ctimeMs || after.mtimeMs !== opened.mtimeMs || after.nlink !== 1)
      throw Error("source_changed_since_registration");
    return data.subarray(0, length);
  } finally {
    if (fd !== undefined) closeSync(fd);
    for (const parent of parents.reverse()) closeSync(parent);
  }
}
