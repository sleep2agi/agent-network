// Hub #938 — clone a daemon child into a new node on the SAME daemon.
//
// Contract (also what `clone_node` returns as `contract`):
//
//   Identity     new node_id (minted like create_node: `node_<request id>`),
//                new alias, new ntok_. The source token is never copied and
//                never placed in the env blob.
//   Copied       runtime, model / provider ref (the model string, including
//                `provider/model`), flags that pass the create_node flag
//                checks, and commhub channel specs (string entries that are
//                the network itself). Secret-looking flag values are dropped.
//   Not copied   token, secrets.env, inline secret env values (key names may
//                remain as env refs with no value), non-commhub channel
//                specs (those carry per-node bot credentials).
//   Session      `copy_session` defaults to true. What that can actually do
//                depends on the runtime — see `sessionContractForRuntime`.
//                The daemon performs the copy; this module only states the
//                capability so the caller is not told a deep copy happened
//                when the vendor store cannot be forked.
//   Workdir      `new_empty` (default) or `share_source`. The daemon chooses
//                the path; this module only records the policy.
//
// Workdir policy, decided on the daemon because only it knows the source
// directory:
//
//   new_empty (default)
//     A new empty directory under the same parent as the source workdir:
//     `dirname(sourceWorkdir)/<ascii folder>`. The folder name is the new
//     alias when that alias is already an ASCII directory name, otherwise
//     the usual `node-<hash>` slug. Nothing inside the source workdir is
//     copied (no rules file, no checkout).
//     When the source has no project workdir of its own — it was created
//     in the daemon cwd — there is no sibling project to sit beside. The
//     clone is then placed at `<daemon cwd>/clone-work/<ascii folder>`,
//     still a new empty directory under the daemon root. That is the only
//     case that does not use the source's parent.
//
//   share_source
//     Explicit opt-in. The clone's cwd is the source workdir. Two nodes
//     share that checkout. The token is still new. Session files that are
//     keyed by cwd do not need to be relocated.
//
// Cross-daemon: the clone is dispatched only to the daemon that created
// the source (`node_create_requests.daemon_node_id` of the succeeded row).
// Passing a different `daemon_node_id` is `cross_daemon_refused`. A node
// with no succeeded create row on a daemon is `source_not_daemon_child`.

import {
  FLAG_KEYS,
  RUNTIMES,
  validateFlagValue,
  validateFlagsForRuntime,
  validateModel,
  validateName,
  validateRuntime,
  ValidationError,
} from "./create-node-validate.js";

export const CLONE_WORKDIR_POLICIES = ["new_empty", "share_source"] as const;
export type CloneWorkdirPolicy = typeof CLONE_WORKDIR_POLICIES[number];

const SECRET_VALUE_RX = /^(sk-|utok_|ntok_|atok_|ak-|gsk_|key-|Bearer\s)/i;

/**
 * 无歧义的节点自报 runtime **标签** → daemon 能创建的唯一 runtime 名。
 *
 * 仅收录一对一映射，不把有歧义的标签（如 claude-sdk / grok-sdk）放进来靠猜，
 * 也不改变可创建 runtime 集合（集合仍由 create-node-validate 的白名单决定）。
 */
const RUNTIME_LABEL_ALIASES: Readonly<Record<string, string>> = {
  "opencode-sdk": "opencode-cli",
  opencode: "opencode-cli",
  "antigravity-sdk": "antigravity-acp",
  antigravity: "antigravity-acp",
  "antigravity-cli": "antigravity-acp",
  agy: "antigravity-acp",
  pi: "pi-cli",
  "pi-coding-agent": "pi-cli",
  "codex-app-server-sdk": "codex-app-server",
  "grok-build-cli-sdk": "grok-build-cli",
};

/** 有歧义的自报标签：缺少 snapshot.runtime 与 succeeded createRow 时一律拒，不猜。 */
const AMBIGUOUS_RUNTIME_LABELS: Readonly<Record<string, readonly string[]>> = {
  "claude-sdk": ["claude-agent-sdk", "claude-code-cli"],
  "grok-sdk": ["grok-build-acp", "grok-build-cli"],
};

type RuntimeFamily = "claude" | "codex" | "grok" | "opencode" | "antigravity" | "pi";

function runtimeFamily(raw: string | null | undefined): RuntimeFamily | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (v === "claude-agent-sdk" || v === "claude-code-cli" || v === "claude-sdk" || v === "claude") return "claude";
  if (v === "codex-sdk" || v === "codex-app-server" || v === "codex-app-server-sdk" || v === "codex") return "codex";
  if (v === "grok-build-acp" || v === "grok-build-cli" || v === "grok-sdk" || v === "grok-build-cli-sdk" || v === "grok") return "grok";
  if (v === "opencode-cli" || v === "opencode-sdk" || v === "opencode") return "opencode";
  if (v === "antigravity-acp" || v === "antigravity-sdk" || v === "antigravity" || v === "antigravity-cli" || v === "agy") return "antigravity";
  if (v === "pi-cli" || v === "pi" || v === "pi-coding-agent") return "pi";
  return null;
}

function isCanonicalRuntime(raw: string): boolean {
  return (RUNTIMES as readonly string[]).includes(raw);
}

const AMBIGUOUS_NO_CREATE_HINT =
  "这个节点不是通过本机管理进程建的，暂时不能 Fork。请在同一台机器用 App 新建一个节点，再把需要的内容交接过去。";
const AMBIGUOUS_MISMATCH_HINT =
  "节点类型和建立时的记录不一致，请在 App 里确认它的类型后重新建一个";

function resolveAmbiguousLabel(input: {
  nodeId: string;
  label: string;
  candidates: readonly string[];
  succeededCreateRuntime: string | null;
}): { runtime: string | null; runtimeError: { error: string; detail: Record<string, unknown> } | null } {
  const { nodeId, label, candidates, succeededCreateRuntime } = input;
  if (!succeededCreateRuntime) {
    return {
      runtime: null,
      runtimeError: {
        error: "source_runtime_ambiguous",
        detail: {
          source_node_id: nodeId,
          reported_runtime: label,
          candidates: [...candidates],
          hint: AMBIGUOUS_NO_CREATE_HINT,
        },
      },
    };
  }
  const createFam = runtimeFamily(succeededCreateRuntime);
  const labelFam = runtimeFamily(label);
  if (!createFam || !labelFam || createFam !== labelFam) {
    return {
      runtime: null,
      runtimeError: {
        error: "source_runtime_mismatch",
        detail: {
          source_node_id: nodeId,
          created_runtime: succeededCreateRuntime,
          reported_runtime: label,
          candidates: [...candidates],
          hint: AMBIGUOUS_MISMATCH_HINT,
        },
      },
    };
  }
  return { runtime: succeededCreateRuntime, runtimeError: null };
}

function resolveRuntimeChoice(input: {
  nodeId: string;
  snapRuntime: string | null;
  succeededCreateRuntime: string | null;
  nodeLabel: string | null;
}): { runtime: string | null; runtimeError: { error: string; detail: Record<string, unknown> } | null } {
  const { nodeId, snapRuntime, succeededCreateRuntime, nodeLabel } = input;

  // 1. Explicit runtime in live config_snapshot takes highest precedence.
  if (snapRuntime) {
    const ambiguous = AMBIGUOUS_RUNTIME_LABELS[snapRuntime];
    if (ambiguous) {
      return resolveAmbiguousLabel({ nodeId, label: snapRuntime, candidates: ambiguous, succeededCreateRuntime });
    }
    return { runtime: RUNTIME_LABEL_ALIASES[snapRuntime] ?? snapRuntime, runtimeError: null };
  }

  // 2. Unambiguous live label (canonical runtime or 1-to-1 alias) is trusted directly,
  //    matching main's behavior so a node whose local config switched runtimes is never newly refused.
  if (nodeLabel) {
    if (isCanonicalRuntime(nodeLabel)) {
      return { runtime: nodeLabel, runtimeError: null };
    }
    if (nodeLabel in RUNTIME_LABEL_ALIASES) {
      return { runtime: RUNTIME_LABEL_ALIASES[nodeLabel], runtimeError: null };
    }

    // 3. Only ambiguous labels (claude-sdk / grok-sdk) consult succeeded createRow:
    //    same family → use createRow.runtime; different family or no createRow → refuse with human hint.
    const ambiguous = AMBIGUOUS_RUNTIME_LABELS[nodeLabel];
    if (ambiguous) {
      return resolveAmbiguousLabel({ nodeId, label: nodeLabel, candidates: ambiguous, succeededCreateRuntime });
    }

    // Unsupported/unknown labels (tmwork-opencode-plugin, claude-code, dsh, ...) fall through
    // to validateRuntime() → runtime_invalid, matching main.
    return { runtime: nodeLabel, runtimeError: null };
  }

  // 4. No live label reported yet: fall back to succeeded createRow if present.
  return { runtime: succeededCreateRuntime, runtimeError: null };
}

export interface CloneSourceFacts {
  nodeId: string;
  alias: string;
  role: string | null;
  runtime: string | null;
  runtimeError?: { error: string; detail: Record<string, unknown> } | null;
  model: string | null;
  flags: Record<string, unknown>;
  channels: unknown;
  /** Daemon that owns the succeeded create row, or null if this node is not a daemon child. */
  owningDaemonId: string | null;
  /** Aliases / node names already present in the network. */
  existingNames: readonly string[];
  /** child_name values with a pending/delivered create on the owning daemon. */
  inflightNames: readonly string[];
}

export interface CloneAsk {
  newName: string;
  copySession: boolean;
  copySecrets?: boolean;
  workdirPolicy: CloneWorkdirPolicy;
  /** When set, must equal the owning daemon. */
  requestedDaemonId: string | null;
}

export interface SessionContract {
  /** Stable code. Not a claim that a private transcript fork already exists. */
  mode: "transcript_when_present" | "id_aliased" | "unsupported";
  runtime: string;
  /** What resume/continue will do, in one sentence the caller can show. */
  detail: string;
}

export type CloneDecision =
  | { ok: false; error: string; detail?: Record<string, unknown> }
  | {
      ok: true;
      daemonNodeId: string;
      name: string;
      runtime: string;
      model: string | null;
      flags: Record<string, unknown>;
      channels: string[];
      droppedChannels: string[];
      copySession: boolean;
      copySecrets: boolean;
      workdirPolicy: CloneWorkdirPolicy;
      sessionContract: SessionContract;
    };

export function sessionContractForRuntime(runtime: string): SessionContract {
  if (runtime === "claude-agent-sdk" || runtime === "claude-code-cli") {
    return {
      mode: "transcript_when_present",
      runtime,
      detail: "Claude resume is the session id plus ~/.claude/projects/<cwd>/<id>.jsonl. The daemon copies that file into the clone's cwd key and writes the same session id. If the file is not on disk, the id is not copied: a bare id would bind an empty session, not continue the old one.",
    };
  }
  if (runtime === "codex-sdk" || runtime === "codex-app-server") {
    return {
      mode: "transcript_when_present",
      runtime,
      detail: "Codex resume needs the rollout file under the new node's CODEX_HOME. The daemon copies that rollout and keeps the thread id when the file is present. auth.json is not copied. If there is no rollout, the thread id is not copied. This is not `anet node codex fork` (that rewrites a new thread id).",
    };
  }
  if (runtime === "grok-build-acp" || runtime === "grok-build-cli") {
    return {
      mode: "transcript_when_present",
      runtime,
      detail: "Grok resume needs the session directory under the grok home, keyed by cwd. The daemon copies that directory and keeps the session id when it exists. If it does not, the id is not copied: grok refuses to resume a missing directory.",
    };
  }
  if (runtime === "opencode-cli") {
    return {
      mode: "id_aliased",
      runtime,
      detail: "OpenCode sessions live in the OpenCode server, not in the node directory. The daemon copies the session id so session/load addresses that same server session. That is not a private deep copy: both nodes share one server-side transcript. There is no local transcript to fork.",
    };
  }
  if (runtime === "antigravity-acp") {
    return {
      mode: "unsupported",
      runtime,
      detail: "Antigravity (agy) has no independent session fork API. The cloned node starts a fresh session and receives a conversation handoff summary instead of reusing the source conversation id.",
    };
  }
  if (runtime === "pi-cli") {
    return {
      mode: "unsupported",
      runtime,
      detail: "Pi Coding Agent (pi-cli) starts a fresh session when cloned instead of reusing the source conversation id.",
    };
  }
  return {
    mode: "unsupported",
    runtime,
    detail: "This runtime has no clone session copy. The new node starts without a session id.",
  };
}

function safeFlags(runtime: string, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!(FLAG_KEYS as readonly string[]).includes(k)) continue;
    if (typeof v === "string" && SECRET_VALUE_RX.test(v)) continue;
    try {
      validateFlagValue(k, v);
    } catch {
      continue;
    }
    out[k] = v;
  }
  validateFlagsForRuntime(runtime, out);
  return out;
}

/** Commhub channel specs only. Anything else can carry a bot credential. */
export function safeChannels(raw: unknown): { kept: string[]; dropped: string[] } {
  if (!Array.isArray(raw)) return { kept: [], dropped: [] };
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const ch of raw) {
    if (typeof ch !== "string") {
      dropped.push(typeof ch);
      continue;
    }
    if (ch.includes("commhub") || ch.startsWith("server:")) kept.push(ch);
    else dropped.push(ch.slice(0, 80));
  }
  return { kept, dropped };
}

function readRole(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const role = (snapshot as { role?: unknown }).role;
  return typeof role === "string" ? role : null;
}

export function factsFromRows(input: {
  node: { node_id: string; alias: string | null; node_name?: string | null; runtime?: string | null; model?: string | null; channels?: string | null; config_snapshot?: string | null };
  createRow: { daemon_node_id: string; runtime: string; model: string | null; flags_json: string; child_name: string } | null;
  /** True only when createRow came from a succeeded node_create_requests row (false for adopted bindings). Defaults to Boolean(createRow). */
  hasSucceededCreateRow?: boolean;
  existingNames: readonly string[];
  inflightNames: readonly string[];
}): CloneSourceFacts {
  let snap: Record<string, unknown> = {};
  try {
    const parsed = input.node.config_snapshot ? JSON.parse(input.node.config_snapshot) : null;
    if (parsed && typeof parsed === "object") snap = parsed as Record<string, unknown>;
  } catch { /* snapshot is display state; the create row still stands */ }
  let createFlags: Record<string, unknown> = {};
  try {
    const parsed = input.createRow ? JSON.parse(input.createRow.flags_json) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) createFlags = parsed as Record<string, unknown>;
  } catch { /* ignore */ }
  const snapFlags = snap.flags && typeof snap.flags === "object" && !Array.isArray(snap.flags)
    ? snap.flags as Record<string, unknown>
    : {};
  const snapRuntime = typeof snap.runtime === "string" && snap.runtime.trim() ? snap.runtime.trim() : null;
  const hasSucceeded = input.hasSucceededCreateRow ?? Boolean(input.createRow);
  const succeededCreateRuntime = hasSucceeded && input.createRow?.runtime?.trim() ? input.createRow.runtime.trim() : null;
  const nodeLabel = typeof input.node.runtime === "string" && input.node.runtime.trim()
    ? input.node.runtime.trim()
    : (!hasSucceeded && input.createRow?.runtime?.trim() ? input.createRow.runtime.trim() : null);
  const { runtime, runtimeError } = resolveRuntimeChoice({
    nodeId: input.node.node_id,
    snapRuntime,
    succeededCreateRuntime,
    nodeLabel,
  });
  const model = (typeof snap.model === "string" || snap.model === null) ? (snap.model as string | null)
    : (input.node.model ?? input.createRow?.model ?? null);
  const channels = Array.isArray(snap.channels) ? snap.channels
    : (input.node.channels ? safeParseArray(input.node.channels) : []);
  return {
    nodeId: input.node.node_id,
    alias: input.node.alias || input.node.node_name || input.createRow?.child_name || "",
    role: readRole(snap),
    runtime,
    runtimeError,
    model,
    flags: { ...createFlags, ...snapFlags },
    channels,
    owningDaemonId: input.createRow?.daemon_node_id ?? null,
    existingNames: input.existingNames,
    inflightNames: input.inflightNames,
  };
}

function safeParseArray(raw: string): unknown[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Pure. Throws ValidationError for a bad new name, model, or runtime. */
export function decideClone(source: CloneSourceFacts, ask: CloneAsk): CloneDecision {
  if (!source.alias) {
    return { ok: false, error: "source_alias_missing", detail: { source_node_id: source.nodeId } };
  }
  if (source.role === "host_supervisor") {
    return { ok: false, error: "cannot_clone_daemon", detail: { source_node_id: source.nodeId } };
  }
  if (!source.owningDaemonId) {
    return { ok: false, error: "source_not_daemon_child", detail: { source_node_id: source.nodeId } };
  }
  if (ask.requestedDaemonId && ask.requestedDaemonId !== source.owningDaemonId) {
    return {
      ok: false,
      error: "cross_daemon_refused",
      detail: { source_daemon_node_id: source.owningDaemonId, requested_daemon_node_id: ask.requestedDaemonId },
    };
  }
  const name = validateName(ask.newName);
  if (name === source.alias) {
    return { ok: false, error: "node_name_conflict", detail: { name, reason: "same_as_source" } };
  }
  if (source.existingNames.includes(name)) {
    return { ok: false, error: "node_name_conflict", detail: { name, reason: "alias_taken" } };
  }
  if (source.inflightNames.includes(name)) {
    return { ok: false, error: "node_name_conflict", detail: { name, reason: "inflight_create" } };
  }
  if (source.runtimeError) {
    return { ok: false, error: source.runtimeError.error, detail: source.runtimeError.detail };
  }
  if (!source.runtime) {
    return { ok: false, error: "source_runtime_unknown", detail: { source_node_id: source.nodeId } };
  }
  validateRuntime(source.runtime);
  validateModel(source.model);
  const flags = safeFlags(source.runtime, source.flags);
  const channels = safeChannels(source.channels);
  return {
    ok: true,
    daemonNodeId: source.owningDaemonId,
    name,
    runtime: source.runtime,
    model: source.model ?? null,
    flags,
    channels: channels.kept,
    droppedChannels: channels.dropped,
    copySession: ask.copySession,
    copySecrets: ask.copySecrets === true,
    workdirPolicy: ask.workdirPolicy,
    sessionContract: sessionContractForRuntime(source.runtime),
  };
}

export function parseWorkdirPolicy(raw: unknown): CloneWorkdirPolicy {
  // #4826 spec（负责人 2026-11-19）：默认**共用源目录**（同路径、不复制文件），
  // 因为 fork 的语义是「同一份代码，另一个 agent」；创建页必须提示两个 agent 会同目录。
  // 想要干净目录的调用方显式传 new_empty。
  if (raw === undefined || raw === null || raw === "") return "share_source";
  if (raw === "new_empty" || raw === "share_source") return raw;
  throw new ValidationError("workdir_policy_invalid", { value: typeof raw === "string" ? raw.slice(0, 40) : typeof raw, allowed: [...CLONE_WORKDIR_POLICIES] });
}

export { ValidationError };

/**
 * fork 时改写收件白名单里的「源节点自己的 alias」。
 *
 * 负责人 2026-11-19 定：白名单原样复制，但其中若有**源节点自己的 alias**，必须替换成**新节点的 alias**；
 * 否则新节点收不到自己转出去的消息（它会把消息按旧名字发给别人，回程却找不到收件人）。
 * 去重保持首次出现顺序；空值/空白项丢弃。
 */
export function rewriteCloneChannels(channels: readonly string[], sourceAlias: string, newAlias: string): string[] {
  const src = (sourceAlias ?? "").trim();
  const dst = (newAlias ?? "").trim();
  const out: string[] = [];
  for (const raw of channels ?? []) {
    const c = typeof raw === "string" ? raw.trim() : "";
    if (!c) continue;
    const v = src && c === src && dst ? dst : c;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * fork 的部门归属判定（#4826，负责人 2026-11-19）。
 *
 * 默认跟随源节点部门；但「操作者在这个部门没有建节点权限」时**不能静默**：
 * 落 null，并把原因说人话（部门名，查不到名字才退回 id）。
 * `managesSourceDept`：操作者是否是源部门（含子部门）的负责人。
 * owner/admin 视为任何部门都可。
 */
export function decideCloneDepartment(input: {
  srcDept: string | null;
  srcDeptName: string | null;
  role: string | null;
  managesSourceDept: boolean;
}): { department: string | null; notice: string | null } {
  const { srcDept, srcDeptName, role, managesSourceDept } = input;
  if (!srcDept) return { department: null, notice: null };
  const allowed = role === "owner" || role === "admin" || managesSourceDept;
  if (allowed) return { department: srcDept, notice: null };
  const shown = srcDeptName || srcDept;
  return {
    department: null,
    notice: `源节点部门「${shown}」不在你的建节点权限内，新节点未设部门（创建后可调整）`,
  };
}
