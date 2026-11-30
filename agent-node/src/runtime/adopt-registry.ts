import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "./config-apply.js";
import type { CodexStartInputs } from "./adopt-codex-start-inputs.js";

export interface AdoptedChild {
  adopted: true;
  request_id: string;
  node_id: string;
  workdir: string;
  nodeDir: string;
  launch_mode: "bare" | "tmux";
  codex_v2?: { version: 1; layout: "native" | "external-appserver"; socket: string; marker: string; config_hash: string; start_inputs?: CodexStartInputs };
  /** OpenCode V2 co-presence: registered for source reads (fork); daemon start/stop not yet supported. */
  opencode_v2?: { version: 1; config_hash: string };
  launch_evidence?: { mode: "bare" | "tmux"; config_hash: string; socket?: string; session?: string; pane?: string };
  /** The node's own Hub URL, proven at adoption to be the daemon's Hub (proveSameHubByToken). */
  proven_hub?: string;
}
/** Node reports synthetic mode bits and no uid on Windows (`lstat().mode & 0o022` is never 0 there,
 * `process.getuid` does not exist), so an owner/mode check can only ever say "unsafe". */
const ownerCheckable = (platform: NodeJS.Platform) => platform !== "win32";

export function readWorkdirRegistry(root: string, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const path = join(root, ".anet", "child-workdirs.json");
  if (!existsSync(path)) return Object.create(null);
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink()) throw Error("adopt_registry_unsafe");
  if (ownerCheckable(platform) && ((st.mode & 0o022) || st.uid !== process.getuid?.())) throw Error("adopt_registry_unsafe");
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("adopt_registry_invalid");
  // Adopted entries can make the daemon launch a recorded command line. Adoption is Linux-only, so
  // without an owner check only the plain `alias -> workdir` strings this daemon writes are accepted.
  if (!ownerCheckable(platform) && Object.values(value).some((entry) => typeof entry !== "string")) throw Error("adopt_registry_unsafe");
  return Object.assign(Object.create(null), value);
}
export function adoptedChild(root: string, alias: string): AdoptedChild | null {
  const entry = readWorkdirRegistry(root)[alias] as Partial<AdoptedChild> | undefined;
  if (!entry || typeof entry !== "object" || entry.adopted !== true) return null;
  if (typeof entry.node_id !== "string" || typeof entry.workdir !== "string" || typeof entry.nodeDir !== "string" ||
      typeof entry.request_id !== "string" || !["bare", "tmux"].includes(entry.launch_mode || "")) throw Error("adopt_registry_entry_invalid");
  return entry as AdoptedChild;
}
export function writeAdoptedChild(root: string, alias: string, entry: AdoptedChild): void {
  const path = join(root, ".anet");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o022) || st.uid !== process.getuid?.()) throw Error("adopt_registry_unsafe");
  const entries = readWorkdirRegistry(root);
  const prior = entries[alias] as any;
  if (prior !== undefined && (prior?.adopted !== true || prior.request_id !== entry.request_id)) throw Error("adopt_registry_conflict");
  entries[alias] = entry;
  atomicWriteJson(join(path, "child-workdirs.json"), entries);
}
export function forgetAdoptedChild(root: string, alias: string, requestId: string): void {
  const entries = readWorkdirRegistry(root);
  const entry = entries[alias] as any;
  if (entry?.adopted !== true || entry.request_id !== requestId) return;
  delete entries[alias];
  atomicWriteJson(join(root, ".anet", "child-workdirs.json"), entries);
}
/** Update evidence only for a still-current adoption; never resurrect a revoke. */
export function refreshAdoptedChild(root: string, alias: string, entry: AdoptedChild): void {
  if (adoptedChild(root, alias)?.request_id !== entry.request_id) throw Error("adopt_binding_revoked_during_start");
  writeAdoptedChild(root, alias, entry);
}

/** Project directory of a child this daemon manages: an adopted entry's `workdir`
 * (object entry), else the plain registry / legacy layout (`childWorkDirFor`). A
 * malformed adopted entry falls back to the plain lookup, never throws. */
export function managedChildWorkdirFor(daemonWorkDir: string, alias: string,
  plain: (daemonWorkDir: string, alias: string) => string): string {
  try {
    const entry = adoptedChild(daemonWorkDir, alias);
    if (entry?.workdir) return entry.workdir;
  } catch { /* fall back */ }
  return plain(daemonWorkDir, alias);
}
