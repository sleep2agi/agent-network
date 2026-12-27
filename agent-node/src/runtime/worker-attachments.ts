import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ParallelInputs } from "./parallel-sessions";
import { appendReadableAttachmentPaths } from "./readable-attachment-prompt";

type WorkerFile = ParallelInputs["files"][number];

/** A queued source can disappear or be replaced before its worker starts.
 * Copy from the checked descriptor, bounded by the size the resolver approved. */
async function copyInput(file: WorkerFile, dir: string, signal?: AbortSignal) {
  const ext = extname(file.path);
  const dest = join(dir, String(file.position) + (/^\.[a-z0-9]{1,10}$/i.test(ext) ? ext : ""));
  if (await realpath(file.path) !== resolve(file.path)) throw new Error("invalid source");
  const src = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await src.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== file.bytes) throw new Error("invalid source");
    const version = file.version;
    if ("ctimeMs" in version && info.ctimeMs !== version.ctimeMs) throw new Error("changed source");
    const hash = "sha256" in version ? createHash("sha256") : undefined;
    const stream = src.createReadStream({ autoClose: false, end: file.bytes });
    if (hash) stream.on("data", chunk => hash.update(chunk));
    await pipeline(stream, createWriteStream(dest, { flags: "wx", mode: 0o400 }), { signal });
    if ((await stat(dest)).size !== file.bytes) throw new Error("changed source");
    if ("sha256" in version ? hash?.digest("hex") !== version.sha256 : (await src.stat()).ctimeMs !== version.ctimeMs) {
      throw new Error("changed source");
    }
    return dest;
  } finally {
    await src.close();
  }
}

/** Keep inputs inside the assigned worktree and out of git, verification,
 * handoff and other turns. Each repair gets a clean copy of the same inputs. */
export async function withWorkerFiles<T>(
  workDir: string, files: readonly WorkerFile[], prompt: string, signal: AbortSignal | undefined,
  run: (prompt: string) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(workDir, ".anet-inputs-"));
  try {
    const paths: string[] = [];
    try {
      await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 });
      for (const file of files) paths.push(await copyInput(file, dir, signal));
    } catch {
      signal?.throwIfAborted();
      throw new Error("副会话无法读取附件，请重新发送。");
    }
    signal?.throwIfAborted();
    return await run(appendReadableAttachmentPaths(prompt, paths));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
