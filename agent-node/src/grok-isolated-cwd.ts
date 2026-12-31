// #204 preview.7 — per-node isolated cwd for grok-build-acp runtime.
//
// Why this exists (in 3 lines):
//   1. Grok CLI auto-discovers MCP servers from <cwd>/.mcp.json on spawn.
//   2. Vincent's user cwd can carry a stale .mcp.json (COMMHUB_ALIAS=<old node>).
//   3. We need Grok to find NO .mcp.json — only the ACP-injected HTTP MCP.
//
// Strategy: pass `~/.anet/nodes/<nodeKey>/grok-cwd/` as the ACP session/new
// `cwd` field. That dir mirrors the user's top-level entries via symlink
// (so LLM `Read('./README.md')` still works) but explicitly omits
// `.mcp.json` so Grok's cwd-discovery finds nothing.
//
// Extracted from inline processWithGrok block to make it testable: the
// inline path was failing Docker smoke not because the algorithm is wrong
// but because exercising it end-to-end requires a real Grok binary +
// xAI auth. A direct bun-test against this helper is faster and more
// reliable; the Docker self-test then only verifies install/boot.

import {
  lstatSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
} from "fs";
import { join, relative, resolve } from "path";
import { homedir } from "os";

export interface PrepareGrokIsolatedCwdInput {
  /** User's project cwd (typically `process.cwd()`). */
  userCwd: string;
  /** Per-node key — used to construct the isolated dir. Prefers node_id; falls back to alias. */
  nodeId?: string;
  alias?: string;
  /** Override for tests so we don't always touch `~/.anet/`. Defaults to `homedir()`. */
  home?: string;
  /** Optional logger for symlink failures (test can capture). Defaults to silent. */
  onWarn?: (msg: string) => void;
}

type IsolationFailure = "mkdir" | "readdir userCwd" | "readdir isolatedCwd" | "untrusted root";

export type PrepareGrokIsolatedCwdResult = {
  symlinked: number;
  skipped: number;
  warnings: number;
} & (
  | { isolated: true; cwd: string; failure?: never; error?: never }
  | { isolated: false; cwd: null; failure: IsolationFailure; error: string }
);

/** User-facing diagnostics never include local paths or raw filesystem errors. */
export function requireGrokIsolatedCwd(result: PrepareGrokIsolatedCwdResult): string {
  if (result.isolated && !result.failure && result.cwd) return result.cwd;
  const hints: Record<IsolationFailure, string> = {
    mkdir: "请检查节点目录的写入权限和可用磁盘空间",
    "readdir userCwd": "请确认项目目录存在且节点用户可读取和进入",
    "readdir isolatedCwd": "请检查节点用户对 grok-cwd 目录的读取和进入权限",
    "untrusted root": "请检查节点标识和隔离目录，确保目录归节点用户所有、未被软链替换且同组及其他用户不可写（如 chmod 700）。若 grok-cwd 内有 .mcp.json，请先备份并移出隔离目录",
  };
  const hint = hints[result.failure ?? "untrusted root"];
  const userReplyText = "Grok 工作目录隔离失败，本回合未启动 ACP。" + hint + "，修复后请重试。";
  throw Object.assign(new Error(userReplyText), {
    code: "GROK_CWD_ISOLATION_FAILED", failure: result.failure, userReplyText,
  });
}

/**
 * Idempotent: re-running with the same userCwd/nodeId is safe and cheap.
 * Reconcile only top-level links. Real entries always take precedence.
 *
 * Per-entry try/catch ensures a single bad symlink (permission denied,
 * cross-device, etc.) doesn't break the whole loop — we warn and move on.
 *
 * Top-level mirroring only (no recursion). Mid-session new files in the
 * user cwd are NOT picked up until the next `prepare` call — acceptable
 * trade-off for #204 P0 (P3 follow-up: fs.watch + relink).
 */
export function prepareGrokIsolatedCwd(
  opts: PrepareGrokIsolatedCwdInput,
): PrepareGrokIsolatedCwdResult {
  const userCwd = resolve(opts.userCwd);
  const home = opts.home ?? homedir();
  const warn = opts.onWarn ?? (() => {});
  const rawKey = opts.nodeId || opts.alias || "default";
  const nodeKey = rawKey.replace(/[^A-Za-z0-9._-]/g, "_");
  const isolatedCwd = join(home, ".anet", "nodes", nodeKey, "grok-cwd");

  let failure: IsolationFailure = "untrusted root";
  let entries: string[];
  let existing: string[];
  try {
    if (nodeKey === "." || nodeKey === "..") throw new Error("invalid node key");
    // Never follow a substituted parent when creating or cleaning the mirror.
    if (!lstatSync(home).isDirectory()) throw new Error("unsafe home directory");
    let root = home;
    for (const part of [".anet", "nodes", nodeKey, "grok-cwd"]) {
      root = join(root, part);
      failure = "mkdir";
      try { mkdirSync(root, { mode: 0o700 }); }
      catch (e: any) { if (e.code !== "EEXIST") throw e; }
      failure = "untrusted root";
      const st = lstatSync(root);
      if (!st.isDirectory() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o022)))) {
        throw new Error("unsafe directory: " + root);
      }
    }
    failure = "readdir userCwd";
    entries = readdirSync(userCwd);
    failure = "readdir isolatedCwd";
    existing = readdirSync(isolatedCwd);
    failure = "untrusted root";
    if (existing.includes(".mcp.json") || realpathSync(userCwd) === realpathSync(isolatedCwd)) {
      throw new Error("project overlaps mirror or mirror contains .mcp.json");
    }
  } catch (e: any) {
    return { cwd: null, isolated: false, symlinked: 0, skipped: 0, warnings: 0,
      failure, error: failure + " failed: " + (e?.message || e) };
  }

  let symlinked = 0, skipped = 0, warnings = 0;
  const wanted = new Set(entries);
  for (const entry of new Set([...entries, ...existing])) {
    if (entry === ".mcp.json") {
      skipped++;
      continue;
    }
    const src = join(userCwd, entry);
    const dst = join(isolatedCwd, entry);
    try {
      const current = lstatSync(dst, { throwIfNoEntry: false });
      if (current && !current.isSymbolicLink()) {
        if (wanted.has(entry)) throw new Error("preserving real mirror entry");
        continue;
      }
      // Resolve relative links from their parent. Inodes alone cannot distinguish
      // two hard-linked paths that will diverge on the next atomic source save.
      const target = current && readlinkSync(dst);
      // A missing or symlinked component before ".." can invalidate a
      // lexically normalized path. Accept only direct routes to the source.
      const matches = target && resolve(isolatedCwd, target) === src
        && (target === src || target === relative(isolatedCwd, src));
      const removeLink = () => {
        // Revalidate immediately before unlinking, including after source IO.
        if (readlinkSync(dst) !== target) throw new Error("mirror link changed");
        unlinkSync(dst);
      };
      if (!wanted.has(entry)) {
        // No manifest: only the matching source path proves orphan ownership.
        if (matches) removeLink();
        continue;
      }
      const st = statSync(src, { throwIfNoEntry: false });
      if (!st) {
        if (matches) removeLink();
        throw new Error("source missing or dangling");
      }
      if (matches) continue;
      if (current) removeLink();
      symlinkSync(src, dst, st.isDirectory() ? "dir" : "file");
      symlinked++;
    } catch (e: any) {
      warnings++;
      warn(`#204 skip symlink ${entry}: ${e?.message || e}`);
    }
  }

  return { cwd: isolatedCwd, isolated: true, symlinked, skipped, warnings };
}
