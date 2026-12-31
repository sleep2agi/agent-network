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
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "fs";
import { join } from "path";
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

export interface PrepareGrokIsolatedCwdResult {
  /** The cwd to pass into ACP `session/new`. Falls back to `userCwd` on failure. */
  cwd: string;
  /** True when isolated dir was successfully prepared. */
  isolated: boolean;
  /** Number of entries symlinked this call (excludes already-existing). */
  symlinked: number;
  /** Number of entries skipped (only `.mcp.json` today). */
  skipped: number;
  /** Failure message if `isolated === false`. */
  error?: string;
}

/**
 * Reconciles the farm against the current `readdir(userCwd)` on every call:
 * existing symlinks are left as-is only when they still point at the right
 * source and the source still exists; dangling, stale, or wrong-target
 * symlinks are removed and rebuilt; real files/dirs that happen to sit at a
 * farm path are left untouched (and warned about) so a stray copy written
 * through the farm is never silently deleted; and farm symlinks whose source
 * entry no longer exists in `userCwd` are pruned, so a deleted/renamed
 * project entry never leaves a dangling link behind.
 *
 * Per-entry try/catch ensures a single bad symlink (permission denied,
 * cross-device, etc.) doesn't break the whole loop — we warn and move on.
 *
 * Top-level mirroring only (no recursion). Mid-session new files in the
 * user cwd are picked up on the next `prepare` call — which runs once per
 * `processWithGrok` turn, so a new entry is visible on the current turn
 * rather than only after a restart.
 */
export function prepareGrokIsolatedCwd(
  opts: PrepareGrokIsolatedCwdInput,
): PrepareGrokIsolatedCwdResult {
  const userCwd = opts.userCwd;
  const home = opts.home ?? homedir();
  const warn = opts.onWarn ?? (() => {});
  const rawKey = opts.nodeId || opts.alias || "default";
  const nodeKey = rawKey.replace(/[^A-Za-z0-9._-]/g, "_");
  const isolatedCwd = join(home, ".anet", "nodes", nodeKey, "grok-cwd");

  try {
    mkdirSync(isolatedCwd, { recursive: true });
  } catch (e: any) {
    return {
      cwd: userCwd,
      isolated: false,
      symlinked: 0,
      skipped: 0,
      error: `mkdir failed: ${e?.message || e}`,
    };
  }

  let entries: string[];
  try {
    entries = readdirSync(userCwd);
  } catch (e: any) {
    return {
      cwd: userCwd,
      isolated: false,
      symlinked: 0,
      skipped: 0,
      error: `readdir userCwd failed: ${e?.message || e}`,
    };
  }

  let symlinked = 0;
  let skipped = 0;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry === ".mcp.json") {
      skipped++;
      continue;
    }
    seen.add(entry);
    const src = join(userCwd, entry);
    const dst = join(isolatedCwd, entry);
    try {
      const dstStat = lstatSync(dst);
      if (dstStat.isSymbolicLink()) {
        // Keep only a link that still resolves to this entry's source.
        // A dangling link (source deleted/renamed) or a link pointing
        // elsewhere is rebuilt below; `existsSync` alone can't tell these
        // apart, which is why the old `if (existsSync(dst)) continue`
        // left dangling links behind forever.
        if (existsSync(dst) && dstStat.isSymbolicLink()) {
          try {
            if (statSync(dst).ino === statSync(src).ino) continue;
          } catch {
            // Source vanished between readdir and stat — fall through and
            // rebuild; the statSync(src) below will warn and skip.
          }
        }
        rmSync(dst, { force: true });
      } else {
        // A real file/dir landed at the farm path (e.g. written through
        // the farm before it was a symlink). Never clobber user data.
        warn(`#204 keep non-symlink ${entry} in isolated cwd (not a symlink)`);
        continue;
      }
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        warn(`#204 lstat ${entry}: ${e?.message || e}`);
        continue;
      }
      // ENOENT: no farm entry yet — create it below.
    }
    try {
      const st = statSync(src);
      symlinkSync(src, dst, st.isDirectory() ? "dir" : "file");
      symlinked++;
    } catch (e: any) {
      warn(`#204 skip symlink ${entry}: ${e?.message || e}`);
    }
  }

  // Prune farm symlinks whose source entry no longer exists in userCwd
  // (deleted or renamed since the last prepare). Real files/dirs are left
  // alone — only symlinks are farm-owned.
  try {
    for (const farmEntry of readdirSync(isolatedCwd)) {
      if (seen.has(farmEntry)) continue;
      const dst = join(isolatedCwd, farmEntry);
      try {
        if (lstatSync(dst).isSymbolicLink()) rmSync(dst, { force: true });
      } catch {
        // Vanished between readdir and lstat — nothing to prune.
      }
    }
  } catch (e: any) {
    warn(`#204 prune farm failed: ${e?.message || e}`);
  }

  return { cwd: isolatedCwd, isolated: true, symlinked, skipped };
}
