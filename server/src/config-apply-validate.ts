import { sanitizeGrokModelEfforts } from "./grok-catalog.js";
import { validSessionControl } from "./parallel-sessions.js";
// Pure validators / classifiers for RFC-024 node-config-apply. Extracted
// from server/src/tools.ts so the contract (allowlist, security-sensitive
// flag set, range/enum rules, apply-mode classification) is unit-testable
// without spinning up an MCP server. The corresponding tool handlers in
// tools.ts wrap these with auth checks (SEC-1 network scope, ntok_/utok_
// caller identity, role gates).

import { isValidTimeoutMs, TIMEOUT_MS_REASON } from "./create-node-validate.js";
import {
  isModelReasoningEffort,
  REASONING_EFFORT_VALUES,
  validateCodexConfigFlag,
  type ModelReasoningEffort,
} from "./codex-config-flags.js";

export { REASONING_EFFORT_VALUES, type ModelReasoningEffort } from "./codex-config-flags.js";

/**
 * Fields the dashboard may change. Anything not in this list is rejected
 * by hub-side validation regardless of role — the UI cannot smuggle
 * extra keys past this gate.
 */
export const ALLOWED_FLAGS = new Set<string>([
  "permissionMode",
  "dangerouslySkipPermissions",
  "maxTurns",
  "budget",
  "timeout",
  // Codex (#815 / client): posture + co-presence grant + thinking level
  "approvalPolicy",
  "sandboxMode",
  "skipGitRepoCheck",
  "copresenceFullAccess",
  "modelReasoningEffort",
  // #6391 — controlled workspace output directory allowlist for commhub_upload (admin-only, restart-tier)
  "uploadAllowlist",
  "experimentalMultiSession",
]);
// NB on teammateMode (dropped from P1 scope per #290 cross-agent
// review): teammateMode is consumed ONLY by the claude-code-cli
// spawn path in agent-network/bin/cli.ts (passed as --teammate-mode
// CLI arg). The agent-node-driven runtimes (claude-agent-sdk /
// codex-sdk / grok-build-acp) that the config-apply pipeline targets
// do NOT consume it. Including it in the allowlist would silently
// ack `applied` for changes that have zero effect — same class as
// the BLOCKER 2 schema-mismatch issue. P2: add a claude-code-cli
// config-apply path that respawns the CLI process.

/**
 * Security-sensitive flags — remote changes are privilege-elevation
 * operations. Final policy (decided 2026-06-28 by 通信龙 per Vincent
 * autonomy grant): **caller role must equal `admin` to flip these
 * flags remotely.** Non-admin requests are rejected with
 * `insufficient_role_for_security_flag`. Cross-network requests are
 * also blocked but via SEC-1 (network scope), not this gate.
 *
 * Dashboard is expected to grey out these inputs for non-admin
 * sessions, but hub does NOT trust the dashboard's UI gate — every
 * tool call is re-checked here. `curl` direct to `/mcp` is a real
 * attack vector.
 */
export const SECURITY_SENSITIVE_FLAGS = new Set<string>([
  "permissionMode",
  "dangerouslySkipPermissions",
  "approvalPolicy",
  "sandboxMode",
  "copresenceFullAccess",
  "uploadAllowlist",
  "experimentalMultiSession",
]);

/**
 * Flags that require a node process restart (not in-process hot reload).
 * Used by computeApplyMode + the per-tool tier classifier. `timeout`
 * sits here today because CLAUDE_TIMEOUT_MS is a module-level const at
 * boot; P2 will move it to per-think read which would let it become hot.
 */
export const RESTART_REQUIRED_FLAGS = new Set<string>([
  "permissionMode",
  "dangerouslySkipPermissions",
  "timeout",
  "approvalPolicy",
  "sandboxMode",
  "skipGitRepoCheck",
  "copresenceFullAccess",
  "modelReasoningEffort",
  "uploadAllowlist",
  "experimentalMultiSession",
]);

/**
 * Channels the dashboard may enable/disable on a node via
 * update_node_config. Intentionally narrow — the panel only exposes
 * enable/disable, per-channel secrets stay in the node's local
 * config.json (see #260 wire discipline).
 *
 * The list mirrors agent-node's actual runtime capability. See
 * agent-node/src/cli.ts:671-676 — CHANNELS are parsed into per-type
 * worker inits (initTelegramChannel + initFeishuChannel), and any
 * other channel type triggers `process.exit(1)` at boot. So the
 * hub-side allow-list here is telegram + feishu ONLY. `commhub` is
 * the RPC transport that every node speaks unconditionally; treating
 * it as a per-node channel would be a UX lie (toggle looks off but
 * commhub is always on).
 *
 * Dashboard PR #31 currently includes `commhub` in its own
 * EDITABLE_CHANNELS whitelist — that follow-up narrowing is filed for
 * the next dashboard rally, and until then hub silently drops any
 * `commhub` entry via narrowChannelsPatch.
 *
 * Not part of SECURITY_SENSITIVE_FLAGS (通信龙 P5 派工): flipping a
 * channel on/off is a lifecycle-tier operation like `restart_node`, not
 * a privilege elevation. Cross-tenant reach is already gated by SEC-1.
 */
export const EDITABLE_CHANNELS = new Set<string>([
  "telegram",
  "feishu",
]);

/**
 * Role-gate for the patch's flag set. SEC-2 enforcement lives here.
 *
 * Returns null on pass, or `{ field, reason }` on reject. The reject
 * payload shape matches the tool handler's error envelope so the
 * caller can forward it without re-shaping.
 *
 * Policy (final, 2026-06-28):
 *   - security-sensitive flags → caller role MUST be admin-or-above
 *     (admin OR owner; owner > admin in the anet RBAC, per auth.ts
 *     network_members hierarchy — viewer < member < admin < owner)
 *   - harmless flags → handled by upstream `canWrite` (role !== viewer);
 *     this helper passes them through (no per-flag gate beyond
 *     allowlist/range validation)
 *
 * Caller must pass the role string resolved from the user's
 * network_members row (not the token's bearer-level role). Owners
 * are NOT included via "admin ⊇ owner" inheritance — they're a
 * distinct higher tier; the check is explicit OR so any future role
 * (e.g. "super_admin") needs an explicit allowlist update.
 */
const SECURITY_ADMIN_ROLES = new Set<string>(["admin", "owner"]);

export function isAllowedToChangeFlag(
  role: string | null,
  patchFlags: Record<string, unknown>,
): { field: string; reason: string } | null {
  for (const key of Object.keys(patchFlags)) {
    if (SECURITY_SENSITIVE_FLAGS.has(key)) {
      if (!role || !SECURITY_ADMIN_ROLES.has(role)) {
        return {
          field: `flags.${key}`,
          reason: "remote change of security-sensitive flags requires admin or owner role on this network",
        };
      }
    }
  }
  return null;
}

/**
 * Runtime families the hub treats as "OpenCode". `nodes.runtime` is
 * written from report_status and carries the legacy `-sdk` bucket
 * (`opencode-sdk`) for older CLI builds, while newer callers pass the
 * config-level spelling (`opencode-cli` / `opencode`). All three mean
 * the same agent-node runtime, so the hot-model-switch gate below must
 * accept every spelling — otherwise the same node flips between hot
 * and restart depending on which build reported last.
 */
const OPENCODE_RUNTIME_LABELS = new Set<string>(["opencode-sdk", "opencode-cli", "opencode"]);
const ANTIGRAVITY_RUNTIME_LABELS = new Set<string>(["antigravity-acp", "antigravity-sdk", "antigravity", "antigravity-cli", "agy"]);
const CODEX_APP_SERVER_RUNTIME_LABELS = new Set<string>(["codex-app-server", "codex-app-server-sdk"]);
const GROK_ACP_RUNTIME_LABELS = new Set<string>(["grok-build-acp", "grok-build", "grok-acp", "grok", "grok-sdk"]);

/** Reported runtime family + explicit mode only; never local ownership proof. */
export function isOpenCodeV2CopresenceRuntime(runtime: string | null | undefined,
  generation: "v1" | "v2" | null, mode: string | null): boolean {
  return !!runtime && OPENCODE_RUNTIME_LABELS.has(runtime) && generation === "v2" && mode === "copresence";
}

export function isAntigravityRuntime(runtime: string | null | undefined): boolean {
  return !!runtime && ANTIGRAVITY_RUNTIME_LABELS.has(runtime);
}

export function isCodexAppServerRuntime(runtime: string | null | undefined): boolean {
  return !!runtime && CODEX_APP_SERVER_RUNTIME_LABELS.has(runtime);
}

export function isGrokAcpRuntime(runtime: string | null | undefined): boolean {
  return !!runtime && GROK_ACP_RUNTIME_LABELS.has(runtime);
}

/** True only when an antigravity node explicitly advertised hot model switching
 *  in its config_snapshot. Older nodes (which still restart on model patches)
 *  stay classified as `restart` so warnings and client UX remain truthful. */
export function readAgyHotModelCapable(configSnapshot: unknown): boolean {
  let parsed: any = null;
  try {
    parsed = typeof configSnapshot === "string"
      ? (configSnapshot ? JSON.parse(configSnapshot) : null)
      : configSnapshot;
  } catch {
    parsed = null;
  }
  return parsed?.agy_hot_model_capable === true;
}

/** True only when a codex-app-server node explicitly advertised hot model + reasoningEffort switching. */
export function readCodexHotConfigCapable(configSnapshot: unknown): boolean {
  let parsed: any = null;
  try {
    parsed = typeof configSnapshot === "string"
      ? (configSnapshot ? JSON.parse(configSnapshot) : null)
      : configSnapshot;
  } catch {
    parsed = null;
  }
  return parsed?.codex_hot_config_capable === true;
}

/** True when a codex-app-server node can hot-apply model / modelReasoningEffort via turn/start overrides. */
export function isHotCodexConfigSupported(
  model: string | undefined,
  flags: Record<string, unknown>,
  channels: string[] | undefined,
  runtime: string | null | undefined,
  codexHotConfigCapable?: boolean,
): boolean {
  if (!isCodexAppServerRuntime(runtime) || codexHotConfigCapable !== true) return false;
  if (channels !== undefined) return false;
  const flagKeys = Object.keys(flags);
  if (model === undefined && flagKeys.length === 0) return false;
  return flagKeys.every((k) => k === "modelReasoningEffort");
}

function grokSnapshot(raw: unknown): Record<string, unknown> {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* old or unreadable snapshot */ }
  return {};
}

export function readGrokHotConfigCapable(configSnapshot: unknown, model?: string, flags: Record<string, unknown> = {}): boolean {
  const snap = grokSnapshot(configSnapshot);
  const config = snap.grok_hot_config_capable === true;
  // Older agents only advertised one shared capability.
  if (model === undefined) return config;
  const modelHot = snap.grok_hot_model_capable === undefined ? config : snap.grok_hot_model_capable === true;
  return modelHot && (flags.modelReasoningEffort === undefined || config);
}

/** True when a Grok ACP node can hot-apply model / modelReasoningEffort via warm ACP session RPCs. */
export function isHotGrokConfigSupported(
  model: string | undefined,
  flags: Record<string, unknown>,
  channels: string[] | undefined,
  runtime: string | null | undefined,
  grokHotConfigCapable?: boolean,
): boolean {
  if (!isGrokAcpRuntime(runtime) || grokHotConfigCapable !== true) return false;
  if (channels !== undefined) return false;
  const flagKeys = Object.keys(flags);
  if (model === undefined && flagKeys.length === 0) return false;
  return flagKeys.every((k) => k === "modelReasoningEffort");
}

/**
 * Read the OpenCode knobs the hub persists in `nodes.config_snapshot`.
 * Both are reported by agent-node (see buildConfigSnapshot in
 * agent-node/src/runtime/config-apply.ts) and are the only two fields
 * the apply-mode decision needs.
 *
 * Snapshot is stored as text but older rows hold objects; a parse
 * failure means "this cell is empty" (never an exception) — same
 * fail-shape as the api-nodes projection.
 */
export function readOpencodeSnapshotFlags(configSnapshot: unknown): {
  opencodeGeneration: "v1" | "v2" | null;
  opencodeMode: string | null;
} {
  let parsed: any = null;
  try {
    parsed = typeof configSnapshot === "string"
      ? (configSnapshot ? JSON.parse(configSnapshot) : null)
      : configSnapshot;
  } catch {
    parsed = null;
  }
  const flags = parsed?.flags;
  const generation = flags?.opencodeGeneration;
  const mode = flags?.opencodeMode;
  return {
    opencodeGeneration: generation === "v1" || generation === "v2" ? generation : null,
    opencodeMode: typeof mode === "string" && mode.length <= 32 ? mode : null,
  };
}

/**
 * True when the node can swap the live model without a process restart.
 *
 * Mirrors `computeApplyMode` in agent-node/src/runtime/config-apply.ts
 * (#3146). The node has been able to do this since OpenCode V2
 * co-presence shipped, but the hub classified every `model` patch as
 * `restart`, so the client showed "restarting" and waited for a
 * restart that the node deliberately never performed. Hub and node now
 * agree on the same three conditions:
 *
 *   runtime ∈ OpenCode   ·   opencodeGeneration === "v2"   ·   mode === "copresence"
 *
 * `copresence` is required because the hot switch drives the running
 * TUI session (`opencodeCopresenceSession.setSelectedModel`); a
 * headless V2 node has no such session and must restart. Only a
 * model-ONLY patch qualifies — adding flags or channels drags in
 * restart-tier fields, and the node would restart anyway.
 */
export function isHotModelSwitchSupported(
  model: string | undefined,
  flags: Record<string, unknown>,
  channels: string[] | undefined,
  runtime: string | null | undefined,
  opencodeGeneration: "v1" | "v2" | null,
  opencodeMode: string | null,
  agyHotModelCapable?: boolean,
): boolean {
  if (model === undefined) return false;
  if (Object.keys(flags).length !== 0) return false;
  if (channels !== undefined) return false;
  if (isAntigravityRuntime(runtime) && agyHotModelCapable === true) return true;
  return isOpenCodeV2CopresenceRuntime(runtime, opencodeGeneration, opencodeMode);
}

/**
 * Read `config_update_capable` from `nodes.config_snapshot`.
 *
 * agent-node reports this as "this process runs under a supervisor wrapper that
 * honours the sentinel-75 restart path" (agent-node/src/cli.ts report_status).
 * A bare-spawn node (`nohup node cli.js …`, no pm2/anet wrapper) reports
 * `false` — and a restart-tier patch on such a node writes the config, acks
 * `restarting`, exits 75, and **nothing respawns it**. The update then sits in
 * `pending`/`restarting` until the 60s reaper marks it `timeout`, so the caller
 * only ever sees "timed out" and never learns that the node is now down.
 *
 * Absent/unparseable snapshot → `null` ("unknown"), never `false`: we must not
 * warn on nodes that simply haven't reported it yet.
 */
export function readConfigUpdateCapable(configSnapshot: unknown): boolean | null {
  let parsed: any = null;
  try {
    parsed = typeof configSnapshot === "string"
      ? (configSnapshot ? JSON.parse(configSnapshot) : null)
      : configSnapshot;
  } catch {
    return null;
  }
  // 优先读更具名的 `restart_supervised`（agent-node 同时上报，永远同值）；
  // 旧客户端只报 config_update_capable，回退读它。
  const named = parsed?.restart_supervised;
  if (typeof named === "boolean") return named;
  const value = parsed?.config_update_capable;
  return typeof value === "boolean" ? value : null;
}

/**
 * 2026-10-31 —— 双写字段的**分歧**本身是一条读数，而今天它是静默的。
 *
 * `readConfigUpdateCapable` 在两个字段都在时优先读 `restart_supervised`，
 * 文档说它们「永远同值」。所以「不同值」不是噪声，是一个真实信号：
 * 半升级（wrapper 转发了一路、漏了另一路）、旧节点、或有人手改了快照。
 *
 * 🔴 为什么值得单独一个函数：
 *    两个生产者的字段，只要**允许一个遮住另一个**，那个被遮住的值就再也读不到了 ——
 *    而“读不到”与“两个一致”在调用方看来完全一样。这正是隐性回退的通用形状：
 *    值从一个隐式来源解析出来，解析过程不留痕。
 *
 * 返回值：只在**两个都是布尔且不同**时给出两份值；其余一律 null（没有分歧可报）。
 * 调用方负责把 `restart_supervision_flag_divergence` 放进 warnings —— 本函数不改判据。
 */
export function configUpdateCapabilityDivergence(
  configSnapshot: unknown,
): { named: boolean; legacy: boolean } | null {
  let parsed: any = null;
  try {
    parsed = typeof configSnapshot === "string"
      ? (configSnapshot ? JSON.parse(configSnapshot) : null)
      : configSnapshot;
  } catch {
    return null;
  }
  const named = parsed?.restart_supervised;
  const legacy = parsed?.config_update_capable;
  if (typeof named !== "boolean" || typeof legacy !== "boolean") return null;
  return named === legacy ? null : { named, legacy };
}

/**
 * 2026-10-31 —— 用节点**自己**报的托管判定取代「没有声明」（#3168 的自然下一步）。
 *
 * `config_update_capable=false` 只说明「没有声明 sentinel-75 重启包装」，
 * 而 systemd/pm2 托管的节点也可能报 false（它们不走那套包装）⇒ 于是只能写成
 * 「does not advertise」，把判断交给调用方 —— 那是对的，但不够具体。
 *
 * 节点现在会上报三态 `systemd_supervision`（supervised / not_supervised / unknown），
 * 于是「它自己说没人拉它」与「它自己说有人拉它」可以被分开讲：
 *
 *   not_supervised ⇒ 明确后果：exit 75 之后**没有东西会把它拉起来**
 *   supervised     ⇒ 不做警告（具名判定优先，胜过 legacy 布尔）
 *   unknown/缺失   ⇒ 退回旧口径（「没有声明」），因为「不知道」不能当成「没人拉」
 *
 * 🔴 三态而不是布尔：`unknown` 与 `not_supervised` 在处置上完全相反 ——
 *    前者要人去看，后者要人别发这类变更。
 */
export function readSystemdSupervision(
  configSnapshot: unknown,
): "supervised" | "not_supervised" | "unknown" | null {
  let parsed: any = null;
  try {
    parsed = typeof configSnapshot === "string"
      ? (configSnapshot ? JSON.parse(configSnapshot) : null)
      : configSnapshot;
  } catch {
    return null;
  }
  const v = parsed?.systemd_supervision;
  if (v === "supervised" || v === "not_supervised" || v === "unknown") return v;
  return null; // 老节点没有这个字段：**缺失 ≠ unknown**，缺失是「这一版还不会报」
}

/**
 * Classify the patch's required apply mode. Empty patch (model + flags
 * both empty, no channels) → "restart_only" (used by restart_node tool).
 * Any restart-required field present, OR a channels change → "restart"
 * (channels is restart-tier by design: the node reads its channel set
 * once at boot in agent-node/src/cli.ts and forks per-channel workers
 * from it, so a channel enable/disable takes effect on process restart
 * only — see #260 P5 wire discipline). Otherwise → "hot".
 *
 * `opts` carries the target node's runtime identity. Callers that omit
 * it get the pre-#3146 behaviour (model ⇒ restart), which is the safe
 * answer for any node we know nothing about.
 */
export function computeApplyMode(
  model: string | undefined,
  flags: Record<string, unknown>,
  channels?: string[] | undefined,
  opts?: {
    runtime?: string | null;
    opencodeGeneration?: "v1" | "v2" | null;
    opencodeMode?: string | null;
    agyHotModelCapable?: boolean;
    codexHotConfigCapable?: boolean;
    grokHotConfigCapable?: boolean;
    liveParallelResize?: boolean;
  },
): "hot" | "restart" | "restart_only" {
  const fieldCount = (model !== undefined ? 1 : 0) + Object.keys(flags).length + (channels !== undefined ? 1 : 0);
  if (fieldCount === 0) return "restart_only";
  if (fieldCount === 1 && opts?.liveParallelResize && validSessionControl(flags.experimentalMultiSession)
    && flags.experimentalMultiSession.enabled) return "hot";
  if (isHotCodexConfigSupported(model, flags, channels, opts?.runtime, opts?.codexHotConfigCapable === true)) {
    return "hot";
  }
  if (isHotGrokConfigSupported(model, flags, channels, opts?.runtime, opts?.grokHotConfigCapable === true)) {
    return "hot";
  }
  if (model !== undefined) {
    if (isHotModelSwitchSupported(
      model,
      flags,
      channels,
      opts?.runtime,
      opts?.opencodeGeneration ?? null,
      opts?.opencodeMode ?? null,
      opts?.agyHotModelCapable === true,
    )) return "hot";
    return "restart";
  }
  if (channels !== undefined) return "restart";
  for (const key of Object.keys(flags)) {
    if (RESTART_REQUIRED_FLAGS.has(key)) return "restart";
  }
  return "hot";
}

/**
 * Narrow + allow-list `channels` from untrusted patch JSON. Returns the
 * final channel key list (case-folded, deduped, in EDITABLE_CHANNELS
 * order-preserving), OR null if the input isn't an array. Non-strings,
 * unknown keys, empty strings, and duplicates are silently dropped —
 * same fail-shape as the dashboard route's whitelist so the two sides
 * behave identically end-to-end. Callers pass `undefined` through when
 * the patch didn't include a channels key at all (a distinct case from
 * `channels: []` which means "disable all editable channels").
 */
export function narrowChannelsPatch(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const allow = EDITABLE_CHANNELS;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const key = v.trim().toLowerCase();
    if (!allow.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export const UPLOAD_ALLOWLIST_MAX_ITEMS = 16;
export const UPLOAD_ALLOWLIST_MAX_ENTRY_LEN = 200;

const UPLOAD_ALLOWLIST_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_UPLOAD_ALLOWLIST_SEGMENTS = new Set<string>([
  ".git", ".anet", ".ssh", ".gnupg", ".aws", ".codex", ".claude", ".grok", "codex-home",
]);

/** Validate one configured `flags.uploadAllowlist` directory entry (#6391, aligned with #6388). */
export function validateUploadAllowlistEntry(raw: unknown): string | null {
  if (typeof raw !== "string") return "each entry must be a string";
  if (UPLOAD_ALLOWLIST_CONTROL_RE.test(raw)) return "entries must not contain control characters or newlines";
  if (raw.length > UPLOAD_ALLOWLIST_MAX_ENTRY_LEN) return `each entry must be ≤ ${UPLOAD_ALLOWLIST_MAX_ENTRY_LEN} chars`;
  const trimmed = raw.trim();
  if (!trimmed) return "entries must be non-empty strings";
  if (/^[\\/]+$/.test(trimmed) || /^[A-Za-z]:[\\/]*$/.test(trimmed) || /^\\\\[^\\/]+[\\/]*$/.test(trimmed)) {
    return "must not allowlist filesystem root";
  }
  if (
    trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")
    || trimmed === "$HOME" || trimmed === "${HOME}" || trimmed.toLowerCase() === "%userprofile%"
  ) {
    return "must not allowlist home directory or tilde path";
  }
  const segs = trimmed.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segs.length === 0 || segs.every((s) => s === ".")) return "must not allowlist root or current directory";
  for (const seg of segs) {
    if (seg === "..") return "must not contain '..' traversal segments";
    const low = seg.toLowerCase();
    if (FORBIDDEN_UPLOAD_ALLOWLIST_SEGMENTS.has(low)) return `must not allowlist sensitive directory (${seg})`;
    if (low === ".env" || low.startsWith(".env.") || low.endsWith(".env") || low === ".envrc" || low.startsWith(".envrc.")) {
      return "must not allowlist sensitive env path";
    }
  }
  return null;
}

/** Validate `flags.uploadAllowlist`: `null` (clear) or bounded safe `string[]` (≤ 16 entries). */
export function validateUploadAllowlistFlag(val: unknown): { field: string; reason: string } | null {
  if (val === null) return null;
  if (!Array.isArray(val)) return { field: "flags.uploadAllowlist", reason: "must be an array of directory paths or null" };
  if (val.length > UPLOAD_ALLOWLIST_MAX_ITEMS) return { field: "flags.uploadAllowlist", reason: `too many entries (max ${UPLOAD_ALLOWLIST_MAX_ITEMS})` };
  for (const entry of val) {
    const err = validateUploadAllowlistEntry(entry);
    if (err) return { field: "flags.uploadAllowlist", reason: err };
  }
  return null;
}

/** Normalize an uploadAllowlist value (trimmed, deduped, valid entries only, capped at 16). */
export function sanitizeUploadAllowlistSnapshot(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= UPLOAD_ALLOWLIST_MAX_ITEMS) break;
    if (validateUploadAllowlistEntry(entry) !== null) continue;
    const trimmed = (entry as string).trim();
    if (!seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
  }
  return out.length > 0 ? out : undefined;
}

/** Compare pending `patch.flags[key]` against reported `config_snapshot.flags[key]`. */
export function flagValueMatchesSnapshot(key: string, patchVal: unknown, snapVal: unknown): boolean {
  if (key === "experimentalMultiSession") {
    return validSessionControl(patchVal) && validSessionControl(snapVal)
      && patchVal.enabled === snapVal.enabled && patchVal.maxWriteWorkers === snapVal.maxWriteWorkers;
  }
  if (key === "uploadAllowlist") {
    const wanted = sanitizeUploadAllowlistSnapshot(patchVal) ?? [];
    const have = sanitizeUploadAllowlistSnapshot(snapVal) ?? [];
    return wanted.length === have.length && wanted.every((v, i) => v === have[i]);
  }
  return snapVal === patchVal;
}

/**
 * Validate the patch shape — allowlist + per-field range / enum. Returns
 * null on pass, or `{ field, reason }` on reject. Caller wraps in error
 * envelope.
 */
export function validatePatch(
  model: string | undefined,
  flags: Record<string, unknown>,
  channels?: string[] | undefined,
  nodeRuntime?: string | null,
  configSnapshot?: unknown,
  currentModel?: string | null,
): { field: string; reason: string } | null {
  if (model !== undefined) {
    if (typeof model !== "string" || model.length === 0 || model.length > 200) {
      return { field: "model", reason: "must be a non-empty string ≤ 200 chars" };
    }
  }
  if (channels !== undefined) {
    // Zod already enforced string[], and narrowChannelsPatch dropped
    // unknown keys before this point — but re-verify defensively so a
    // future caller that skips narrowChannelsPatch can't smuggle
    // unknown keys through validatePatch alone.
    if (!Array.isArray(channels)) {
      return { field: "channels", reason: "must be an array of strings" };
    }
    for (const c of channels) {
      if (typeof c !== "string") {
        return { field: "channels", reason: "must contain only strings" };
      }
      if (!EDITABLE_CHANNELS.has(c)) {
        return { field: `channels.${c}`, reason: "not in editable channels allowlist" };
      }
    }
  }
  if (isGrokAcpRuntime(nodeRuntime) && (model !== undefined || flags.modelReasoningEffort !== undefined)) {
    const snap = grokSnapshot(configSnapshot);
    const target = [model, snap.model, snap.model_effective, currentModel]
      .find((v): v is string => typeof v === "string" && !!v.trim())?.trim();
    const effort = flags.modelReasoningEffort ?? (snap.flags as Record<string, unknown> | undefined)?.modelReasoningEffort;
    if (target && isModelReasoningEffort(effort)) {
      const entry = sanitizeGrokModelEfforts(snap.grok_model_efforts)?.find(row => row.startsWith(target + "="));
      if (entry && !entry.slice(target.length + 1).split(",").includes(effort)) {
        return { field: "flags.modelReasoningEffort", reason: "unsupported reasoning effort for the selected Grok model" };
      }
    }
  }
  for (const [key, val] of Object.entries(flags)) {
    if (!ALLOWED_FLAGS.has(key)) {
      return { field: `flags.${key}`, reason: "not in allowlist" };
    }
    if (key === "modelReasoningEffort" && isGrokAcpRuntime(nodeRuntime)) {
      if (!isModelReasoningEffort(val)) {
        return { field: "flags.modelReasoningEffort", reason: `must be one of ${REASONING_EFFORT_VALUES.join("/")}` };
      }
      continue;
    }
    const codexFail = validateCodexConfigFlag(key, val, nodeRuntime ?? null);
    if (codexFail) return codexFail;
    switch (key) {
      case "permissionMode":
        if (
          typeof val !== "string" ||
          !["default", "auto", "bypassPermissions", "acceptEdits", "plan"].includes(val)
        ) {
          return {
            field: "flags.permissionMode",
            reason: "must be one of default/auto/bypassPermissions/acceptEdits/plan",
          };
        }
        break;
      case "dangerouslySkipPermissions":
        if (typeof val !== "boolean") {
          return { field: `flags.${key}`, reason: "must be boolean" };
        }
        break;
      case "maxTurns":
        if (typeof val !== "number" || !Number.isInteger(val) || val < 0 || val > 10000) {
          return { field: "flags.maxTurns", reason: "must be an integer in [0, 10000]" };
        }
        break;
      case "budget":
        if (typeof val !== "number" || val < 0 || val > 1000000) {
          return { field: "flags.budget", reason: "must be a number in [0, 1_000_000]" };
        }
        break;
      case "timeout":
        // #605 —— 与 create_node 同一把尺子(create-node-validate.ts isValidTimeoutMs):
        // 毫秒,0 或 1000..3_600_000;1..999 是「按秒填了」的形状,拒绝而不是给一个亚秒超时。
        if (!isValidTimeoutMs(val)) {
          return { field: "flags.timeout", reason: TIMEOUT_MS_REASON };
        }
        break;
      case "experimentalMultiSession":
        if (model !== undefined || channels !== undefined || Object.keys(flags).length !== 1) {
          return { field: "flags.experimentalMultiSession", reason: "send session controls separately" };
        }
        if (!validSessionControl(val)) return { field: "flags.experimentalMultiSession", reason: "expected enabled and 2–8 slots" };
        if (val.enabled && !isAntigravityRuntime(nodeRuntime) && !isGrokAcpRuntime(nodeRuntime)
            && !isCodexAppServerRuntime(nodeRuntime) && nodeRuntime !== "codex-sdk" && nodeRuntime !== "codex") {
          return { field: "flags.experimentalMultiSession", reason: "requires managed Codex App Server, Codex SDK, Antigravity ACP or Grok ACP" };
        }
        break;
      case "uploadAllowlist": {
        const allowlistFail = validateUploadAllowlistFlag(val);
        if (allowlistFail) return allowlistFail;
        break;
      }
    }
  }
  return null;
}
