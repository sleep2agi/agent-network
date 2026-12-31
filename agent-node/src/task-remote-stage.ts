// #6007 / #6057 — Throttled, deduplicated, strictly-redacted remote task progress reporting.
//
// Pushes lightweight, metadata-only step summaries (`starting` | `thinking` | `tool` | `responding`)
// to Hub's memory-only `POST /api/tasks/:id/stage` endpoint so mobile and remote desktop clients
// see live progress during long turns without any DB write amplification.
//
// Invariants:
//   - >= 1.5s throttle per task for low-priority stages (`starting`/`thinking`/`responding`) with
//     trailing coalesce so rapid thought/message chunks never flood Hub.
//   - High-priority fidelity for `stage === "tool"`: tool steps live in a bounded FIFO queue and
//     are NEVER overwritten by `thinking` / `responding` within the throttle window; paced within
//     Hub's per-task token bucket (burst 4 @ 250ms, sustained @ 500ms) and serialized in-flight so
//     Hub never drops out-of-order steps.
//   - Strict deduplication on `(stage, detail)` for non-tool stages, and `(stage, detail, callId)`
//     for tool calls so consecutive calls to the same tool with different `callId`s are preserved.
//   - Strict sanitization: single-line, <= 120 Unicode chars, never leaks tokens/secrets/URLs/paths/stdout.
//   - Silent degradation on old Hubs (404/405/501 disables remote stage for the process with zero error spam).
//   - Non-blocking: fire-and-forget with short timeout; errors never disrupt the model turn.

import type { LocalStreamLiveEvent } from "./runtime/local-ipc-bus";

export type RemoteTaskStage = "starting" | "thinking" | "tool" | "responding";

export const DEFAULT_REMOTE_STAGE_THROTTLE_MS = 1_500;
export const DEFAULT_REMOTE_STAGE_TOOL_INTERVAL_MS = 250;
export const DEFAULT_REMOTE_STAGE_TOOL_SUSTAINED_INTERVAL_MS = 500;
export const DEFAULT_REMOTE_STAGE_TOOL_BURST = 4;
export const DEFAULT_REMOTE_STAGE_MAX_TOOL_QUEUE = 12;
export const REMOTE_STAGE_DETAIL_MAX_CHARS = 120;

export interface RemoteTaskStageUpdate {
  stage: RemoteTaskStage;
  detail?: string;
  /** Optional runtime tool invocation ID (local-only, never sent on wire). */
  callId?: string;
}

export interface RemoteTaskStageWirePayload {
  taskId: string;
  stage: RemoteTaskStage;
  detail?: string;
  stepCount: number;
}

export interface RemoteTaskStageSendResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface SanitizeRemoteStageOptions {
  maxChars?: number;
  knownSecrets?: readonly (string | undefined | null)[];
}

/**
 * Redact secrets/tokens/URLs/local paths, collapse to a single line, and clamp to <= 120 chars.
 */
export function sanitizeRemoteStageDetail(
  raw: string,
  opts: SanitizeRemoteStageOptions = {},
): string {
  const maxChars = opts.maxChars ?? REMOTE_STAGE_DETAIL_MAX_CHARS;
  let text = String(raw ?? "");

  if (opts.knownSecrets?.length) {
    for (const secret of opts.knownSecrets) {
      if (typeof secret === "string" && secret.length >= 6 && text.includes(secret)) {
        text = text.split(secret).join("[REDACTED]");
      }
    }
  }

  text = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\b(?:ntok|utok|ghp|gho|ghu|ghs|github_pat|xai|sk)[_-][A-Za-z0-9_-]{6,}\b/gi, "[REDACTED]")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/(?:[A-Za-z]:\\|~\/|\/(?:home|Users|root|srv|mnt|media|run|Volumes|private|var|tmp|etc|opt|usr)\/)[^\s"'<>:,)]+/g, "[REDACTED_PATH]")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

const SAFE_TOOL_IDENT_RE = /^[A-Za-z0-9_.-]{1,48}$/;
const TOOL_TARGET_SEP = " · ";
const REMOTE_STAGE_TOOL_NAME_MAX_CHARS = 48;
const REMOTE_STAGE_TOOL_TARGET_MAX_CHARS = 56;
const REMOTE_STAGE_TOOL_LABEL_MAX_CHARS = 108;

const ACP_KIND_LABELS: Record<string, string> = {
  read: "读取文件", edit: "编辑文件", delete: "删除文件", move: "移动文件",
  search: "搜索内容", execute: "执行命令", fetch: "网络请求", think: "深度思考",
};

const FILE_TOOL_NAMES = new Set([
  "read", "read_file", "view", "view_file", "view_file_outline", "view_code_item",
  "write", "write_file", "write_to_file", "create_file",
  "edit", "edit_file", "replace_file_content", "multi_replace_file_content", "multiedit",
  "patch", "apply_patch", "delete", "delete_file", "file_change",
  "list", "ls", "list_dir", "notebookedit", "notebook_edit",
]);
const COMMAND_TOOL_NAMES = new Set([
  "bash", "shell", "command", "command_execution", "run_command", "exec", "execute", "terminal",
]);
const SEARCH_TOOL_NAMES = new Set([
  "grep", "glob", "search", "grep_search", "find_by_name", "ripgrep", "rg", "find",
  "web_search", "search_web", "websearch",
]);
const URL_TOOL_NAMES = new Set([
  "webfetch", "web_fetch", "fetch", "read_url_content", "http_request",
]);
const SUBAGENT_TOOL_NAMES = new Set([
  "task", "agent", "invoke_subagent", "skill",
]);

const SENSITIVE_DIR_RE = /(?:^|[\\/])(?:etc|proc|sys|root|\.ssh|\.gnupg|\.aws|\.kube)(?:[\\/]|$)/i;
const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|.*\.env|.*\.(?:pem|key|p12|pfx|jks)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|authorized_keys|known_hosts|\.netrc|\.npmrc|\.pypirc|shadow|passwd|sudoers|master\.passwd|node-secrets\.json|scoped-secrets\.json)$/i;
const SENSITIVE_BASENAME_TOKEN_RE =
  /(?:^|[._-])(?:secret|secrets|token|passwd|password|credential|credentials|private[_-]?key)(?:[._-]|$)/i;

const EMBEDDED_PATH_RE =
  /"(?:[A-Za-z]:\\|~\/|\/(?:home|Users|root|srv|mnt|media|run|Volumes|private|var|tmp|etc|opt|usr|proc|sys)\/)[^"\r\n]+"|'(?:[A-Za-z]:\\|~\/|\/(?:home|Users|root|srv|mnt|media|run|Volumes|private|var|tmp|etc|opt|usr|proc|sys)\/)[^'\r\n]+'|(?:[A-Za-z]:\\|~\/|\/(?:home|Users|root|srv|mnt|media|run|Volumes|private|var|tmp|etc|opt|usr|proc|sys)\/)[^\s"'<>:,)]+/g;
const COMMAND_SECRET_FLAG_RE =
  /(--?(?:token|api[-_]?key|access[-_]?key|secret[-_]?key|secret|password|passwd|auth[-_]?token|bearer))(\s+)(?:'[^']*'|"[^"]*"|[^\s]+)/gi;
const COMMAND_SECRET_ENV_RE =
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|AUTH|COOKIE|CREDENTIAL)[A-Z0-9_]*)=('[^']*'|"[^"]*"|\S+)/gi;

function safeToolIdent(v: unknown): string | null {
  return typeof v === "string" && SAFE_TOOL_IDENT_RE.test(v.trim()) ? v.trim() : null;
}

function normalizeToolDisplayName(raw: string): string {
  const stripped = raw.replace(/^default_api:/, "");
  const mcp = stripped.match(/^mcp__([A-Za-z0-9_.-]{1,32})__([A-Za-z0-9_.-]{1,48})$/);
  return mcp ? `${mcp[1]}/${mcp[2]}` : stripped;
}

function isSensitivePathOrFilename(rawPath: string): boolean {
  const normalized = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!normalized) return true;
  if (SENSITIVE_DIR_RE.test(normalized)) return true;
  const segments = normalized.replace(/\\+/g, "/").split("/").filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  if (!base) return true;
  return SENSITIVE_BASENAME_RE.test(base) || SENSITIVE_BASENAME_TOKEN_RE.test(base);
}

function extractShortSafePath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "").trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;
  // Strip optional leading file-verb prefix emitted by some runtime titles (e.g. "Read /path/to/a.ts")
  const withoutVerb = trimmed.replace(/^(?:read|reading|edit|editing|write|writing|view|viewing|open|opening|delete|deleting)\s+/i, "").trim();
  const candidate = withoutVerb || trimmed;
  if (isSensitivePathOrFilename(candidate)) return null;
  const parts = candidate
    .replace(/\\+/g, "/")
    .replace(/\/+$/, "")
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..");
  if (parts.length === 0) return null;
  const base = parts[parts.length - 1]!;
  if (/^[A-Za-z]:$/.test(base)) return null;
  return base;
}

function extractShortSafePathList(raw: unknown): string | null {
  const paths: string[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const p = typeof entry === "string"
        ? entry
        : (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).path === "string")
          ? String((entry as Record<string, unknown>).path)
          : "";
      const short = p ? extractShortSafePath(p) : null;
      if (short && !paths.includes(short)) paths.push(short);
    }
  } else if (typeof raw === "string") {
    const pieces = raw.includes(", ") ? raw.split(", ") : [raw];
    for (const piece of pieces) {
      const short = extractShortSafePath(piece);
      if (short && !paths.includes(short)) paths.push(short);
    }
  }
  if (paths.length === 0) return null;
  if (paths.length <= 2) return paths.join(", ");
  return `${paths[0]}, ${paths[1]} 等${paths.length}个文件`;
}

function extractSafeHostname(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "").trim();
  if (!trimmed) return null;
  const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    try {
      const parsed = new URL(urlMatch[0]);
      const host = parsed.hostname.trim().toLowerCase();
      return host ? host.slice(0, REMOTE_STAGE_TOOL_TARGET_MAX_CHARS) : null;
    } catch {
      return null;
    }
  }
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)+$/i.test(trimmed)) {
    return trimmed.toLowerCase().slice(0, REMOTE_STAGE_TOOL_TARGET_MAX_CHARS);
  }
  return null;
}

function shortenEmbeddedPaths(text: string): string {
  return text.replace(EMBEDDED_PATH_RE, (match) => {
    const quoted = (match.startsWith('"') && match.endsWith('"')) || (match.startsWith("'") && match.endsWith("'"));
    const inner = quoted ? match.slice(1, -1) : match;
    if (isSensitivePathOrFilename(inner)) return "[REDACTED_PATH]";
    const short = extractShortSafePath(inner);
    return short ?? "[REDACTED_PATH]";
  });
}

function unwrapShellCommand(line: string): string {
  const posix = line.match(/^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s+-(?:l?c)\s+(['"])([\s\S]+)\1$/);
  if (posix?.[2]) return posix[2].trim();
  const ps = line.match(/^powershell(?:\.exe)?\s+(?:-NoProfile\s+)?-(?:Command|c)\s+(['"])([\s\S]+)\1$/i);
  if (ps?.[2]) return ps[2].trim();
  return line;
}

function extractSafeCommandTarget(raw: string, opts: SanitizeRemoteStageOptions): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  let cmd = unwrapShellCommand(firstLine)
    .replace(/\s*<<-?\s*['"]?[A-Za-z0-9_]+['"]?.*$/, "")
    .replace(COMMAND_SECRET_FLAG_RE, "$1$2[REDACTED]")
    .replace(COMMAND_SECRET_ENV_RE, "$1=[REDACTED]");
  cmd = shortenEmbeddedPaths(cmd);

  const clean = sanitizeRemoteStageDetail(cmd, { ...opts, maxChars: REMOTE_STAGE_TOOL_TARGET_MAX_CHARS });
  if (!clean) return null;

  const nonRedacted = clean
    .replace(/\[REDACTED(?:_PATH|_URL)?\]/g, " ")
    .replace(/["'`,;|()]+/g, " ")
    .trim();
  if (!nonRedacted) return null;
  // When redaction stripped the only argument of a bare command (e.g. `cat /etc/passwd` -> `cat [REDACTED_PATH]`),
  // degrade cleanly to the bare tool name instead of emitting noisy placeholder text.
  if (clean.includes("[REDACTED_PATH]") && nonRedacted.split(/\s+/).length <= 1) {
    return null;
  }
  return clean;
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    // Fallback for truncated JSON strings: extract only explicit scalar string properties.
    const extracted: Record<string, string> = {};
    const fieldRe =
      /"(filePath|file_path|path|Path|file|File|TargetFile|AbsolutePath|DirectoryPath|command|CommandLine|cmd|description|toolSummary|pattern|Pattern|query|Query|q|url|Url|uri|alias|recipient|target|id|requirement_id|task_id|node_id|name|title|subagent_type)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let m: RegExpExecArray | null;
    while ((m = fieldRe.exec(trimmed)) !== null) {
      if (m[1] && m[2] !== undefined && !(m[1] in extracted)) {
        try {
          extracted[m[1]] = JSON.parse(`"${m[2]}"`);
        } catch {
          extracted[m[1]] = m[2];
        }
      }
    }
    return Object.keys(extracted).length > 0 ? extracted : null;
  }
}

function firstNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function finalizeSafeTarget(
  toolName: string,
  candidate: string | null,
  opts: SanitizeRemoteStageOptions,
): string | null {
  if (!candidate) return null;
  const clean = sanitizeRemoteStageDetail(candidate, {
    ...opts,
    maxChars: REMOTE_STAGE_TOOL_TARGET_MAX_CHARS,
  });
  if (!clean) return null;
  if (clean.toLowerCase() === toolName.toLowerCase()) return null;
  if (/^(?:\[REDACTED(?:_PATH|_URL)?\]\s*)+$/.test(clean)) return null;
  return clean;
}

function extractSafeToolTarget(
  toolName: string,
  rawSource: unknown,
  opts: SanitizeRemoteStageOptions = {},
): string | null {
  if (rawSource === undefined || rawSource === null) return null;

  let obj: Record<string, unknown> | null = null;
  let str: string | null = null;
  if (typeof rawSource === "string") {
    const trimmed = rawSource.trim();
    if (!trimmed) return null;
    obj = parseJsonObjectLoose(trimmed);
    if (!obj) {
      // Never emit raw unparsed JSON blobs.
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) return null;
      str = trimmed;
    }
  } else if (typeof rawSource === "object" && !Array.isArray(rawSource)) {
    obj = rawSource as Record<string, unknown>;
  } else {
    return null;
  }

  const lower = toolName.toLowerCase();
  const isMcp = toolName.includes("/");

  // 1. File tools: extract short basename(s) only, never absolute paths or file body/diffs.
  if (!isMcp && FILE_TOOL_NAMES.has(lower)) {
    if (obj) {
      if (obj.changes !== undefined) {
        return finalizeSafeTarget(toolName, extractShortSafePathList(obj.changes), opts);
      }
      const p = firstNonEmptyString(obj, [
        "filePath", "file_path", "path", "Path", "file", "File",
        "TargetFile", "AbsolutePath", "DirectoryPath", "notebook_path", "target_path",
      ]);
      return finalizeSafeTarget(toolName, p ? extractShortSafePathList(p) : null, opts);
    }
    return finalizeSafeTarget(toolName, str ? extractShortSafePathList(str) : null, opts);
  }

  // 2. Command/shell tools: prefer short human description/title, otherwise sanitized short command.
  if (!isMcp && COMMAND_TOOL_NAMES.has(lower)) {
    if (obj) {
      const desc = firstNonEmptyString(obj, ["description", "toolSummary", "title"]);
      if (desc) {
        return finalizeSafeTarget(toolName, shortenEmbeddedPaths(desc), opts);
      }
      const rawCmd = obj.command ?? obj.CommandLine ?? obj.cmd ?? obj.parsedCmd;
      const cmdStr = typeof rawCmd === "string"
        ? rawCmd
        : Array.isArray(rawCmd)
          ? rawCmd.filter((x) => typeof x === "string").join(" ")
          : "";
      return finalizeSafeTarget(toolName, cmdStr ? extractSafeCommandTarget(cmdStr, opts) : null, opts);
    }
    return finalizeSafeTarget(toolName, str ? extractSafeCommandTarget(str, opts) : null, opts);
  }

  // 3. Search/glob/web_search tools: extract pattern/query, never large result payloads.
  if (!isMcp && SEARCH_TOOL_NAMES.has(lower)) {
    if (obj) {
      const q = firstNonEmptyString(obj, ["pattern", "Pattern", "query", "Query", "q", "regex", "include", "search_term", "keyword"]);
      if (q) return finalizeSafeTarget(toolName, shortenEmbeddedPaths(q), opts);
      const p = firstNonEmptyString(obj, ["path", "SearchPath", "SearchDirectory"]);
      return finalizeSafeTarget(toolName, p ? extractShortSafePath(p) : null, opts);
    }
    return finalizeSafeTarget(toolName, str ? shortenEmbeddedPaths(str) : null, opts);
  }

  // 4. Web fetch tools: extract hostname only (no credentials, query string, or full URL).
  if (!isMcp && URL_TOOL_NAMES.has(lower)) {
    if (obj) {
      const u = firstNonEmptyString(obj, ["url", "Url", "uri", "href", "endpoint"]);
      return finalizeSafeTarget(toolName, u ? extractSafeHostname(u) : null, opts);
    }
    if (!str) return null;
    const host = extractSafeHostname(str);
    if (host) return finalizeSafeTarget(toolName, host, opts);
    if (/https?:\/\//i.test(str)) return null;
    return finalizeSafeTarget(toolName, shortenEmbeddedPaths(str), opts);
  }

  // 5. Subagent/skill tools: extract safe short description/role/name, never prompt body.
  if (!isMcp && SUBAGENT_TOOL_NAMES.has(lower)) {
    if (obj) {
      const desc = firstNonEmptyString(obj, ["description", "role", "Role", "name", "subagent_type", "TypeName"]);
      return finalizeSafeTarget(toolName, desc ? shortenEmbeddedPaths(desc) : null, opts);
    }
    return finalizeSafeTarget(toolName, str ? shortenEmbeddedPaths(str) : null, opts);
  }

  // 6. MCP tools (`server/tool`) and other structured tools: strict allowlist of safe target fields.
  if (obj) {
    const direct = firstNonEmptyString(obj, [
      "alias", "recipient", "target", "to",
      "requirement_id", "task_id", "node_id", "project_id", "id",
      "name", "title", "query", "q", "pattern",
    ]);
    if (direct) return finalizeSafeTarget(toolName, shortenEmbeddedPaths(direct), opts);
    const u = firstNonEmptyString(obj, ["url", "Url", "uri"]);
    if (u) return finalizeSafeTarget(toolName, extractSafeHostname(u), opts);
    const p = firstNonEmptyString(obj, ["filePath", "file_path", "path", "Path", "file"]);
    if (p) return finalizeSafeTarget(toolName, extractShortSafePath(p), opts);
    return null;
  }

  if (str) {
    if (/^https?:\/\//i.test(str)) {
      return finalizeSafeTarget(toolName, extractSafeHostname(str), opts);
    }
    if (/^(?:[A-Za-z]:\\|~\/|\/)/.test(str)) {
      return finalizeSafeTarget(toolName, extractShortSafePath(str), opts);
    }
    return finalizeSafeTarget(toolName, shortenEmbeddedPaths(str), opts);
  }

  return null;
}

function combineToolLabel(
  baseName: string | null,
  target: string | null,
  opts: SanitizeRemoteStageOptions = {},
): string | null {
  if (!baseName) return null;
  const cleanBase = sanitizeRemoteStageDetail(baseName, {
    ...opts,
    maxChars: REMOTE_STAGE_TOOL_NAME_MAX_CHARS,
  });
  if (!cleanBase) return null;
  if (!target) return cleanBase;
  return sanitizeRemoteStageDetail(`${cleanBase}${TOOL_TARGET_SEP}${target}`, {
    ...opts,
    maxChars: REMOTE_STAGE_TOOL_LABEL_MAX_CHARS,
  }) || cleanBase;
}

function splitToolLabel(label: string): { base: string; hasTarget: boolean } {
  const idx = label.indexOf(TOOL_TARGET_SEP);
  if (idx > 0) {
    return { base: label.slice(0, idx), hasTarget: true };
  }
  return { base: label, hasTarget: false };
}

function extractSafeCallId(obj: Record<string, unknown>): string | undefined {
  for (const cand of [obj.toolCallId, obj.id, obj.call_id, obj.callId]) {
    if (typeof cand === "string" && cand.trim()) return cand.trim().slice(0, 128);
  }
  return undefined;
}

function formatToolStage(
  phase: "started" | "completed" | "failed",
  label: string | null,
  opts: SanitizeRemoteStageOptions,
  callId?: string,
): RemoteTaskStageUpdate {
  const prefix = phase === "completed" ? "工具完成" : phase === "failed" ? "工具异常" : "调用工具";
  const fallback = phase === "completed" ? "工具执行完成" : phase === "failed" ? "工具执行异常" : "正在调用工具…";
  return {
    stage: "tool",
    detail: label ? sanitizeRemoteStageDetail(`${prefix}: ${label}`, opts) : fallback,
    ...(callId ? { callId } : {}),
  };
}

function extractMcpToolLabelFromInput(rawInput: unknown): string | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const input = rawInput as Record<string, unknown>;
  const tool = safeToolIdent(input.ToolName ?? input.toolName ?? input.tool_name ?? input.tool);
  if (!tool) return null;
  const server = safeToolIdent(input.ServerName ?? input.serverName ?? input.server_name ?? input.server);
  return server ? `${server}/${tool}` : tool;
}

function extractSafeToolLabel(
  update: Record<string, unknown>,
  opts: SanitizeRemoteStageOptions = {},
): string | null {
  const server = safeToolIdent(update.server ?? update.serverName);
  for (const cand of [update.title, update.name, update.toolName, update.tool]) {
    if (typeof cand !== "string" || !cand.trim()) continue;
    const normalized = normalizeToolDisplayName(cand.trim());
    if (normalized === "call_mcp_tool") {
      const mcp = extractMcpToolLabelFromInput(update.rawInput);
      if (mcp) {
        const rawInputObj = update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
          ? (update.rawInput as Record<string, unknown>)
          : null;
        const mcpArgs = rawInputObj?.Arguments ?? rawInputObj?.arguments ?? rawInputObj?.input;
        const target = extractSafeToolTarget(mcp, mcpArgs, opts);
        return combineToolLabel(mcp, target, opts);
      }
    }
    const label = cand === update.tool && server && SAFE_TOOL_IDENT_RE.test(normalized) ? `${server}/${normalized}` : normalized;
    const isBareToolIdent = SAFE_TOOL_IDENT_RE.test(label) || /^[A-Za-z0-9_.-]{1,32}\/[A-Za-z0-9_.-]{1,48}$/.test(label);
    if (isBareToolIdent && update.rawInput !== undefined) {
      const target = extractSafeToolTarget(label, update.rawInput, opts);
      const combined = combineToolLabel(label, target, opts);
      if (combined) return combined;
    }
    const clean = sanitizeRemoteStageDetail(label, { ...opts, maxChars: 64 });
    if (clean) return clean;
  }
  const mcp = extractMcpToolLabelFromInput(update.rawInput);
  if (mcp) {
    const rawInputObj = update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
      ? (update.rawInput as Record<string, unknown>)
      : null;
    const mcpArgs = rawInputObj?.Arguments ?? rawInputObj?.arguments ?? rawInputObj?.input;
    const target = extractSafeToolTarget(mcp, mcpArgs, opts);
    return combineToolLabel(mcp, target, opts);
  }
  if (typeof update.kind === "string") {
    const rawKind = update.kind.trim().toLowerCase();
    if (rawKind && rawKind !== "other") {
      return sanitizeRemoteStageDetail(ACP_KIND_LABELS[rawKind] ?? update.kind.trim(), { ...opts, maxChars: 64 }) || null;
    }
  }
  return null;
}

/** Map an ACP `session/update` payload to a safe remote stage summary (never leaks body/stdout). */
export function summarizeAcpUpdateForRemoteStage(
  update: Record<string, unknown>,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  const kind = update.sessionUpdate;
  if (kind === "agent_thought_chunk") return { stage: "thinking", detail: "正在思考…" };
  if (kind === "tool_call") {
    return formatToolStage("started", extractSafeToolLabel(update, opts), opts, extractSafeCallId(update));
  }
  if (kind === "tool_call_update") {
    const status = typeof update.status === "string" ? update.status : "";
    const phase = status === "completed" ? "completed" : (status === "failed" || status === "error") ? "failed" : "started";
    return formatToolStage(phase, extractSafeToolLabel(update, opts), opts, extractSafeCallId(update));
  }
  if (kind === "agent_message_chunk") return { stage: "responding", detail: "正在生成回复…" };
  return null;
}

/** Map an internal runtime lifecycle phase to a safe remote stage summary. */
export function summarizePhaseForRemoteStage(phase: string): RemoteTaskStageUpdate | null {
  if (
    phase === "spawning" ||
    phase === "connecting" ||
    phase === "loading_session" ||
    phase === "setting_model"
  ) {
    return { stage: "starting", detail: "正在启动运行时…" };
  }
  if (phase === "prompting" || phase === "thinking") {
    return { stage: "thinking", detail: "正在思考…" };
  }
  if (phase === "running_tool") {
    return { stage: "tool", detail: "正在调用工具…" };
  }
  if (phase === "responding") {
    return { stage: "responding", detail: "正在生成回复…" };
  }
  return null;
}

/** Map a Claude Agent SDK message to a safe remote stage summary (never leaks content). */
export function summarizeClaudeMessageForRemoteStage(
  message: unknown,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.type === "assistant" && m.message && typeof m.message === "object") {
    const content = (m.message as Record<string, unknown>).content;
    if (Array.isArray(content)) {
      for (let i = content.length - 1; i >= 0; i--) {
        const block = content[i];
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_use") {
          const baseName = typeof b.name === "string" && b.name.trim()
            ? normalizeToolDisplayName(b.name.trim())
            : null;
          const target = baseName ? extractSafeToolTarget(baseName, b.input, opts) : null;
          return formatToolStage("started", combineToolLabel(baseName, target, opts), opts, extractSafeCallId(b));
        }
        if (b.type === "thinking") {
          return { stage: "thinking", detail: "正在思考…" };
        }
        if (b.type === "text") {
          return { stage: "responding", detail: "正在生成回复…" };
        }
      }
    }
  }
  if (m.type === "stream_event" && m.event && typeof m.event === "object") {
    const ev = m.event as Record<string, unknown>;
    if (ev.type === "content_block_start" && ev.content_block && typeof ev.content_block === "object") {
      const cb = ev.content_block as Record<string, unknown>;
      if (cb.type === "tool_use") {
        const baseName = typeof cb.name === "string" && cb.name.trim()
          ? normalizeToolDisplayName(cb.name.trim())
          : null;
        const target = baseName ? extractSafeToolTarget(baseName, cb.input, opts) : null;
        return formatToolStage("started", combineToolLabel(baseName, target, opts), opts, extractSafeCallId(cb));
      }
      if (cb.type === "thinking") return { stage: "thinking", detail: "正在思考…" };
      if (cb.type === "text") return { stage: "responding", detail: "正在生成回复…" };
    }
  }
  return null;
}

/** Map a Codex SDK stream event to a safe remote stage summary (never leaks content/paths). */
export function summarizeCodexEventForRemoteStage(
  event: unknown,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  if (!event || typeof event !== "object") return null;
  const ev = event as Record<string, unknown>;
  const item = ev.item && typeof ev.item === "object" ? (ev.item as Record<string, unknown>) : null;
  if (!item) return null;
  const itemType = typeof item.type === "string" ? item.type : "";
  if (itemType === "reasoning") {
    return { stage: "thinking", detail: "正在思考…" };
  }
  if (itemType === "command_execution" || itemType === "mcp_tool_call" || itemType === "file_change" || itemType === "web_search") {
    const server = safeToolIdent(item.server);
    const rawTool = typeof item.tool === "string" && item.tool.trim() ? normalizeToolDisplayName(item.tool.trim()) : "";
    const labelRaw = rawTool ? (server && SAFE_TOOL_IDENT_RE.test(rawTool) ? `${server}/${rawTool}` : rawTool) : itemType;
    const rawTargetSource = itemType === "command_execution"
      ? (item.command ?? item.parsedCmd)
      : itemType === "file_change"
        ? (item.changes !== undefined ? { changes: item.changes } : (item.path ?? item.file))
        : itemType === "web_search"
          ? item.query
          : (item.arguments ?? item.input);
    const target = extractSafeToolTarget(labelRaw, rawTargetSource, opts);
    const label = combineToolLabel(labelRaw, target, opts) || itemType;
    const phase = ev.type !== "item.completed"
      ? "started"
      : ((itemType === "command_execution" && typeof item.exit_code === "number" && item.exit_code !== 0)
        || item.status === "failed" || item.status === "error") ? "failed" : "completed";
    return formatToolStage(phase, label, opts, extractSafeCallId(item));
  }
  if (itemType === "agent_message") return { stage: "responding", detail: "正在生成回复…" };
  return null;
}

/** Map a normalized LocalStreamLiveEvent (OpenCode co-presence / Codex App-Server) to a safe remote stage summary. */
export function summarizeLiveStreamEventForRemoteStage(
  event: LocalStreamLiveEvent,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  if (event.kind === "public_summary") return null; // Local IPC only.
  if (event.kind === "thinking") return { stage: "thinking", detail: "正在思考…" };
  if (event.kind === "text_delta") return { stage: "responding", detail: "正在生成回复…" };
  const baseName = typeof event.name === "string" && event.name.trim()
    ? normalizeToolDisplayName(event.name.trim())
    : null;
  const callId = typeof event.callId === "string" && event.callId.trim() ? event.callId.trim().slice(0, 128) : undefined;
  if (event.kind === "tool_start") {
    const target = baseName ? extractSafeToolTarget(baseName, event.summary, opts) : null;
    return formatToolStage("started", combineToolLabel(baseName, target, opts), opts, callId);
  }
  if (event.kind === "tool_end") {
    // Never extract from tool_end.summary (it carries stdout/file output/error body);
    // createTaskRemoteStageReporter reuses the tool_start target label via callId.
    return formatToolStage(
      event.status === "error" || event.status === "failed" ? "failed" : "completed",
      combineToolLabel(baseName, null, opts),
      opts,
      callId,
    );
  }
  return null;
}

export interface TaskRemoteStageReporterOptions {
  taskId: string | null;
  send: (payload: RemoteTaskStageWirePayload) => Promise<RemoteTaskStageSendResult>;
  minIntervalMs?: number;
  /** Short minimum spacing for high-priority `tool` steps (default min(250ms, minIntervalMs)). */
  toolMinIntervalMs?: number;
  /** Bounded FIFO queue capacity for high-priority `tool` steps (default 12). */
  maxToolQueue?: number;
  now?: () => number;
  knownSecrets?: readonly (string | undefined | null)[];
  isUnsupported?: () => boolean;
  onUnsupported?: () => void;
  debug?: (message: string) => void;
}

export interface TaskRemoteStageReporter {
  report(update: RemoteTaskStageUpdate): void;
  dispose(): void;
}

function isOldHubStageUnsupported(res: RemoteTaskStageSendResult): boolean {
  if (res.status === 405 || res.status === 501) return true;
  // Distinguish old Hub route-missing 404 ({ error: "not_found" } / plain text) from
  // new Hub task-level race 404 ({ ok: false, error: "task_not_found" }).
  if (res.status === 404) {
    return res.error !== "task_not_found";
  }
  return false;
}

type ToolStepPhase = "started" | "completed" | "failed";
interface QueuedStageItem { stage: RemoteTaskStage; detail?: string; key: string; callId?: string; toolPhase?: ToolStepPhase; }

function parseToolDetail(detail: string | undefined): { phase: ToolStepPhase; label: string | null } {
  if (!detail) return { phase: "started", label: null };
  if (detail.startsWith("调用工具: ")) return { phase: "started", label: detail.slice(6).trim() || null };
  if (detail.startsWith("工具完成: ")) return { phase: "completed", label: detail.slice(6).trim() || null };
  if (detail.startsWith("工具异常: ")) return { phase: "failed", label: detail.slice(6).trim() || null };
  if (detail === "工具执行完成") return { phase: "completed", label: null };
  if (detail === "工具执行异常") return { phase: "failed", label: null };
  return { phase: "started", label: null };
}

/**
 * Create a non-blocking, throttled (>= 1.5s default for non-tool stages), deduplicating
 * remote stage reporter for one logical Hub task.
 *
 * #6057: `stage === "tool"` updates have high priority in a bounded FIFO queue so rapid
 * `thinking` / `responding` chunks inside the throttle window never overwrite tool steps.
 */
export function createTaskRemoteStageReporter(
  opts: TaskRemoteStageReporterOptions,
): TaskRemoteStageReporter {
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_REMOTE_STAGE_THROTTLE_MS;
  const toolIntervalMs = opts.toolMinIntervalMs ?? Math.min(DEFAULT_REMOTE_STAGE_TOOL_INTERVAL_MS, minIntervalMs);
  const sustainedToolIntervalMs = Math.max(
    toolIntervalMs,
    Math.min(DEFAULT_REMOTE_STAGE_TOOL_SUSTAINED_INTERVAL_MS, minIntervalMs),
  );
  const maxToolQueue = Math.max(1, opts.maxToolQueue ?? DEFAULT_REMOTE_STAGE_MAX_TOOL_QUEUE);
  const now = opts.now ?? Date.now;

  let disposed = false;
  let localUnsupported = false;
  let lastSentAt = -Infinity;
  let lastSentKey = "";
  let stepCount = 0;
  let pendingState: QueuedStageItem | null = null;
  const toolQueue: QueuedStageItem[] = [];
  const labelByCallId = new Map<string, string>();
  let toolBurstTokens = DEFAULT_REMOTE_STAGE_TOOL_BURST;
  let lastBurstRefillAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDueAt = Infinity;
  let inFlight: Promise<void> | null = null;

  const isDisabled = () => disposed || localUnsupported || !opts.taskId || Boolean(opts.isUnsupported?.());

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    timerDueAt = Infinity;
  };

  const rememberToolLabel = (callId: string, label: string) => {
    labelByCallId.delete(callId);
    labelByCallId.set(callId, label);
    while (labelByCallId.size > 64) {
      const oldest = labelByCallId.keys().next().value;
      if (!oldest) break;
      labelByCallId.delete(oldest);
    }
  };

  const refillToolBurst = (at: number) => {
    if (lastBurstRefillAt === -Infinity) {
      lastBurstRefillAt = at;
      return;
    }
    if (sustainedToolIntervalMs <= 0) {
      toolBurstTokens = DEFAULT_REMOTE_STAGE_TOOL_BURST;
      lastBurstRefillAt = at;
      return;
    }
    const delta = Math.max(0, at - lastBurstRefillAt);
    toolBurstTokens = Math.min(
      DEFAULT_REMOTE_STAGE_TOOL_BURST,
      toolBurstTokens + delta / sustainedToolIntervalMs,
    );
    lastBurstRefillAt = at;
  };

  const currentToolIntervalMs = (at: number): number => {
    refillToolBurst(at);
    return toolBurstTokens >= 1 ? toolIntervalMs : sustainedToolIntervalMs;
  };

  const handleSendResult = (res: RemoteTaskStageSendResult, releaseMarker: () => void) => {
    if (res.ok) return;
    if (res.status === 429) {
      toolBurstTokens = 0;
      lastBurstRefillAt = now();
    }
    if (isOldHubStageUnsupported(res)) {
      localUnsupported = true;
      clearTimer();
      toolQueue.length = 0;
      pendingState = null;
      opts.onUnsupported?.();
      opts.debug?.(
        `[remote-stage] hub returned HTTP ${res.status}${res.error ? ` (${res.error})` : ""}; silently disabling remote stage updates for this process`,
      );
      return;
    }
    const { status } = res;
    if (status == null || status === 0 || status === 429 || (status >= 500 && status < 600)) {
      releaseMarker();
    }
  };

  const handleSendError = (err: unknown) => {
    opts.debug?.(
      `[remote-stage] stage push ignored task=${opts.taskId!.slice(0, 8)}: ` +
      `${err instanceof Error ? err.message : String(err)}`,
    );
  };

  const dispatchNow = (stage: RemoteTaskStage, detail: string | undefined, key: string) => {
    if (isDisabled()) return;
    if (key === lastSentKey) return;

    const at = now();
    lastSentKey = key;
    lastSentAt = at;
    if (stage === "tool") {
      refillToolBurst(at);
      toolBurstTokens = Math.max(0, toolBurstTokens - 1);
    }
    stepCount += 1;
    const payload: RemoteTaskStageWirePayload = {
      taskId: opts.taskId!,
      stage,
      ...(detail ? { detail } : {}),
      stepCount,
    };

    // A newer dispatch may already be queued, even with the same key (A → B → A).
    // Release only our own marker. Keep lastSentAt and wait for another event.
    const generation = stepCount;
    const releaseMarker = () => {
      if (generation === stepCount && key === lastSentKey) lastSentKey = "";
    };
    const send = async () => {
      if (isDisabled()) return;
      let result: RemoteTaskStageSendResult;
      try {
        result = await opts.send(payload);
      } catch (err) {
        releaseMarker();
        throw err;
      }
      handleSendResult(result, releaseMarker);
    };

    const pending = inFlight ? inFlight.then(send) : send();
    const tracked = pending.catch(handleSendError).finally(() => {
      if (inFlight === tracked) inFlight = null;
    });
    inFlight = tracked;
  };

  const armTimer = (at: number, waitMs: number) => {
    const clamped = Math.max(1, waitMs);
    const dueAt = at + clamped;
    if (timer && timerDueAt <= dueAt) return;
    clearTimer();
    timerDueAt = dueAt;
    timer = setTimeout(onTimer, clamped);
    timer.unref?.();
  };

  const scheduleNextFlush = () => {
    if (isDisabled()) return;
    const at = now();
    const elapsed = Math.max(0, at - lastSentAt);
    if (toolQueue.length > 0) {
      armTimer(at, currentToolIntervalMs(at) - elapsed);
      return;
    }
    if (pendingState) {
      if (pendingState.key === lastSentKey) { pendingState = null; clearTimer(); return; }
      armTimer(at, minIntervalMs - elapsed);
    }
  };

  const onTimer = () => {
    timer = null;
    timerDueAt = Infinity;
    if (isDisabled()) return;

    if (toolQueue.length > 0) {
      const nextTool = toolQueue.shift()!;
      dispatchNow(nextTool.stage, nextTool.detail, nextTool.key);
      if (pendingState && pendingState.key === lastSentKey) {
        pendingState = null;
      }
      scheduleNextFlush();
      return;
    }

    if (pendingState) {
      const next = pendingState;
      pendingState = null;
      dispatchNow(next.stage, next.detail, next.key);
    }
  };

  return {
    report(update: RemoteTaskStageUpdate) {
      if (isDisabled()) return;
      const sanitizeOpts = { knownSecrets: opts.knownSecrets };
      let detail = update.detail
        ? sanitizeRemoteStageDetail(update.detail, sanitizeOpts) || undefined
        : undefined;
      const callId =
        typeof update.callId === "string" && update.callId.trim()
          ? update.callId.trim().slice(0, 128)
          : undefined;

      if (update.stage === "tool") {
        let parsed = parseToolDetail(detail);
        if (callId) {
          const remembered = labelByCallId.get(callId);
          if (parsed.label) {
            const incoming = splitToolLabel(parsed.label);
            const prev = remembered ? splitToolLabel(remembered) : null;
            // Preserve richer target label from tool_start when a later update or tool_end
            // only carries the bare tool name (e.g. OpenCode V2 tool_end whose summary is output).
            if (prev?.hasTarget && !incoming.hasTarget && prev.base === incoming.base) {
              const prefix =
                parsed.phase === "completed"
                  ? "工具完成"
                  : parsed.phase === "failed"
                    ? "工具异常"
                    : "调用工具";
              detail = sanitizeRemoteStageDetail(`${prefix}: ${remembered}`, sanitizeOpts) || detail;
              parsed = { phase: parsed.phase, label: remembered! };
            } else {
              rememberToolLabel(callId, parsed.label);
            }
          } else if (remembered) {
            const prefix =
              parsed.phase === "completed"
                ? "工具完成"
                : parsed.phase === "failed"
                  ? "工具异常"
                  : "调用工具";
            detail = sanitizeRemoteStageDetail(`${prefix}: ${remembered}`, sanitizeOpts) || detail;
            parsed = { phase: parsed.phase, label: remembered };
          }
        }
        const key = callId ? `tool\0${detail ?? ""}\0${callId}` : `tool\0${detail ?? ""}`;
        const item: QueuedStageItem = {
          stage: "tool",
          detail,
          key,
          callId,
          toolPhase: parsed.phase,
        };

        // Any older queued low-priority state (`thinking` / `responding`) is superseded by this newer tool step.
        pendingState = null;

        if (toolQueue.length === 0) {
          if (key === lastSentKey) {
            clearTimer();
            return;
          }
          const at = now();
          const elapsed = at - lastSentAt;
          if (elapsed >= currentToolIntervalMs(at)) {
            clearTimer();
            dispatchNow(item.stage, item.detail, item.key);
            return;
          }
          toolQueue.push(item);
          scheduleNextFlush();
          return;
        }

        // Queue already holds pending tool step(s): dedup/coalesce same callId cleanly.
        if (callId) {
          const existingIdx = toolQueue.findIndex((q) => q.callId === callId);
          if (existingIdx >= 0) {
            const existing = toolQueue[existingIdx]!;
            if (existing.key === key) return;
            // Fast tool started and completed/failed while still queued: upgrade in place.
            // Also upgrade a queued bare tool_start when a richer target label arrives for the same callId.
            const existingLabel = parseToolDetail(existing.detail).label;
            const upgradingBareStart =
              existing.toolPhase === "started"
              && parsed.phase === "started"
              && Boolean(parsed.label && splitToolLabel(parsed.label).hasTarget)
              && !(existingLabel && splitToolLabel(existingLabel).hasTarget);
            if (
              upgradingBareStart
              || (existing.toolPhase === "started" && (parsed.phase === "completed" || parsed.phase === "failed"))
            ) {
              toolQueue[existingIdx] = item;
            }
            return;
          }
        }
        const tail = toolQueue[toolQueue.length - 1]!;
        if (tail.key === key) return;
        // Replace an untitled generic placeholder (`running_tool`) when a named tool immediately follows.
        if (!tail.callId && tail.detail === "正在调用工具…" && detail && detail !== "正在调用工具…") {
          toolQueue[toolQueue.length - 1] = item;
          return;
        }
        toolQueue.push(item);
        while (toolQueue.length > maxToolQueue) {
          const dropIdx = toolQueue.findIndex((q) => q.toolPhase === "completed" || q.toolPhase === "failed");
          toolQueue.splice(dropIdx >= 0 ? dropIdx : 0, 1);
        }
        scheduleNextFlush();
        return;
      }

      // Low-priority stages (`starting` | `thinking` | `responding`):
      // NEVER overwrite queued tool steps; coalesce to latest low-priority state after tools drain.
      const key = `${update.stage}\0${detail ?? ""}`;
      if (toolQueue.length > 0) {
        pendingState = { stage: update.stage, detail, key };
        return;
      }
      if (key === lastSentKey) {
        if (pendingState) {
          pendingState = null;
          clearTimer();
        }
        return;
      }

      const at = now();
      const elapsed = at - lastSentAt;
      if (elapsed >= minIntervalMs) {
        clearTimer();
        pendingState = null;
        dispatchNow(update.stage, detail, key);
        return;
      }

      pendingState = { stage: update.stage, detail, key };
      scheduleNextFlush();
    },
    dispose() {
      disposed = true;
      toolQueue.length = 0;
      pendingState = null;
      labelByCallId.clear();
      clearTimer();
    },
  };
}

/** Post one ephemeral stage update to Hub's memory-only `POST /api/tasks/:id/stage` endpoint. */
export async function postTaskStageToHub(opts: {
  commhubUrl: string;
  authToken?: string;
  payload: RemoteTaskStageWirePayload;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<RemoteTaskStageSendResult> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const baseUrl = opts.commhubUrl.replace(/\/+$/, "");
  const res = await fetchFn(
    `${baseUrl}/api/tasks/${encodeURIComponent(opts.payload.taskId)}/stage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(opts.authToken ? { Authorization: `Bearer ${opts.authToken}` } : {}),
      },
      body: JSON.stringify({
        stage: opts.payload.stage,
        ...(opts.payload.detail ? { detail: opts.payload.detail } : {}),
        step_count: opts.payload.stepCount,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2_000),
    },
  );
  let error: string | undefined;
  if (!res.ok) {
    try {
      const parsed = (await res.json()) as { error?: unknown } | null;
      if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
        error = parsed.error.trim();
      }
    } catch {
      // Non-JSON error body (e.g. legacy proxy/Hub plain-text 404)
    }
  }
  return { ok: res.ok, status: res.status, ...(error ? { error } : {}) };
}
