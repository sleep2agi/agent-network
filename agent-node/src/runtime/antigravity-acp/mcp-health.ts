// #6385 (parent #6378, PR1) — Antigravity ACP remote `commhub` MCP health detection,
// operator warning formatter, and backward-compatible heartbeat snapshot projection.
// PR1 scope: detect + warn + report ONLY (auto-reconnect/rebuild is deferred to PR2 #6386).
// Security: NEVER retain or emit bearer tokens, auth headers, full URLs, or local paths.

import type { AcpMcpServerEntry } from "../grok-build-acp/runtime";

export const AGY_COMMHUB_MCP_NAME = "commhub";
export const AGY_REQUIRED_COMMHUB_TOOLS = ["send_task"] as const;
export const DEFAULT_AGY_MCP_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_AGY_MCP_WARM_REPROBE_INTERVAL_MS = 60_000;
const MAX_TRACKED_SESSIONS = 64;

export type AgyMcpServerStatus = "healthy" | "degraded" | "missing" | "unknown";
export type AgyMcpCheckPhase = "session_init" | "session_reuse";
export type AgyMcpFailureReason =
  | "commhub_mcp_not_configured" | "acp_http_mcp_unsupported"
  | "session_missing_commhub_mcp" | "session_commhub_mcp_error"
  | "acp_stderr_mcp_error" | "commhub_mcp_unreachable"
  | "commhub_mcp_http_error" | "commhub_mcp_rpc_error"
  | "commhub_mcp_timeout" | "commhub_mcp_missing_send_task"
  | "warm_session_unhealthy_mcp";

export interface AgyMcpServerHealth {
  name: string;
  transport: "http" | "stdio" | "unknown";
  status: AgyMcpServerStatus;
  connected: boolean | null;
  tool_count: number | null;
  has_send_task: boolean | null;
  reason?: AgyMcpFailureReason;
  error?: string;
}

export interface AgyMcpHealthSummary {
  status: AgyMcpServerStatus;
  checked_at: string;
  phase: AgyMcpCheckPhase;
  reused_warm: boolean;
  session_id_prefix?: string;
  commhub: AgyMcpServerHealth;
  servers: AgyMcpServerHealth[];
}

export interface RemoteMcpProbeResult {
  ok: boolean;
  toolCount: number | null;
  hasSendTask: boolean | null;
  reason?: AgyMcpFailureReason;
  error?: string;
}

export interface EvaluateAgyMcpHealthInput {
  mcpServers?: readonly AcpMcpServerEntry[];
  sessionId?: string;
  phase: AgyMcpCheckPhase;
  reusedWarm: boolean;
  initResponse?: unknown;
  sessionResponse?: unknown;
  stderrLines?: readonly string[];
  priorSessionHealth?: AgyMcpHealthSummary | null;
  priorCheckedAtMs?: number | null;
  nowMs?: number;
  probeFetch?: typeof fetch;
  probeTimeoutMs?: number;
  warmReprobeIntervalMs?: number;
}

export function sanitizeMcpHealthError(raw: unknown, maxLen = 180): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? "unknown error");
  const cleaned = text
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:ntok|utok|atok|ctok|dtok|ghp|gho|ghu|ghs|github_pat|xai|sk)_[A-Za-z0-9_-]{4,}\b/gi, "[REDACTED_TOKEN]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization|cookie)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|private|var|tmp|etc|opt)\/)[^\s"'<>:,)]+/g, "[REDACTED_PATH]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "unknown error";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const isHttpMcpEntry = (e: AcpMcpServerEntry): e is Extract<AcpMcpServerEntry, { type: "http" }> =>
  "type" in e && e.type === "http";
const matchesSendTaskName = (name: string): boolean => {
  const lower = name.trim().toLowerCase();
  return lower === "send_task" || lower === "commhub_send_task" || lower === "mcp_commhub_send_task" || lower.endsWith("__send_task");
};

export function inspectAcpInitHttpMcpSupport(initResponse: unknown): boolean | null {
  const caps = asRecord(asRecord(initResponse)?.agentCapabilities) ?? asRecord(asRecord(initResponse)?.agent_capabilities);
  const mcpCaps = asRecord(caps?.mcpCapabilities) ?? asRecord(caps?.mcp_capabilities);
  return mcpCaps && typeof mcpCaps.http === "boolean" ? mcpCaps.http : null;
}

export type SessionMcpEvidence =
  | { state: "unreported" }
  | { state: "missing"; reportedNames: string[] }
  | { state: "error"; detail: string; reportedNames: string[] }
  | { state: "connected"; toolCount: number | null; hasSendTask: boolean | null; reportedNames: string[] };

export function inspectAcpSessionMcpEvidence(sessionResponse: unknown, targetName = AGY_COMMHUB_MCP_NAME): SessionMcpEvidence {
  const root = asRecord(sessionResponse);
  const meta = asRecord(root?._meta);
  const rawList = root?.mcpServers ?? root?.mcp_servers ?? meta?.mcpServers ?? meta?.mcp_servers;
  if (!Array.isArray(rawList)) return { state: "unreported" };

  const reportedNames: string[] = [];
  let matched: Record<string, unknown> | null = null;
  let matchedString = false;
  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      const name = item.trim();
      reportedNames.push(name);
      if (name === targetName) matchedString = true;
      continue;
    }
    const rec = asRecord(item);
    const name = typeof rec?.name === "string" ? rec.name.trim() : "";
    if (!name) continue;
    reportedNames.push(name);
    if (name === targetName) matched = rec;
  }
  if (matchedString && !matched) return { state: "connected", toolCount: null, hasSendTask: null, reportedNames };
  if (!matched) return { state: "missing", reportedNames };

  const rawStatus = typeof matched.status === "string" ? matched.status.trim().toLowerCase() : "";
  const errField = matched.error ?? matched.lastError ?? matched.reason;
  if (matched.connected === false || ["failed", "error", "disconnected", "missing", "unavailable"].includes(rawStatus) || (typeof errField === "string" && errField.trim())) {
    return { state: "error", detail: sanitizeMcpHealthError(errField || rawStatus || "commhub MCP server disconnected"), reportedNames };
  }
  let toolCount: number | null = null;
  let hasSendTask: boolean | null = null;
  if (Array.isArray(matched.tools)) {
    const names = matched.tools.map((t) => (typeof t === "string" ? t : typeof asRecord(t)?.name === "string" ? String(asRecord(t)!.name) : "")).filter(Boolean);
    toolCount = names.length;
    hasSendTask = names.some(matchesSendTaskName);
  } else {
    const n = matched.toolCount ?? matched.tool_count;
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) toolCount = Math.floor(n);
  }
  return { state: "connected", toolCount, hasSendTask, reportedNames };
}

const MCP_FAILURE_KEYWORD_RE =
  /\b(fail(?:ed|ure)?|error|err|timeout|timed\s*out|refused|disconnect(?:ed)?|closed|unavailab(?:le|ility)|unauthorized|forbidden|401|403|500|502|503|504|cannot\s+connect|unable\s+to\s+connect|missing|dropped)\b/i;

export function detectAcpStderrMcpFailure(stderrLines: readonly string[] | undefined, targetName = AGY_COMMHUB_MCP_NAME): string | null {
  if (!stderrLines?.length) return null;
  const targetRe = new RegExp(`\\b${targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  for (const rawLine of stderrLines) {
    const line = String(rawLine ?? "").trim();
    if (!line || !targetRe.test(line)) continue;
    if (!/\bmcp\b/i.test(line) && !/handshake|tools\/list|server\/discover/i.test(line)) continue;
    if (MCP_FAILURE_KEYWORD_RE.test(line)) return sanitizeMcpHealthError(line);
  }
  return null;
}

function parseMcpJsonRpcPayload(rawText: string, contentType: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (contentType.toLowerCase().includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    let last: Record<string, unknown> | null = null;
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const body = line.slice(5).trim();
      if (!body || body === "[DONE]") continue;
      try { const obj = asRecord(JSON.parse(body)); if (obj) last = obj; } catch { /* ignore */ }
    }
    return last;
  }
  try { return asRecord(JSON.parse(trimmed)); } catch { return null; }
}

async function postMcpRpc(
  url: string, headers: Record<string, string>, body: Record<string, unknown>, fetchFn: typeof fetch, timeoutMs: number,
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; reason: AgyMcpFailureReason; error: string }> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError" || /timed?\s*out/i.test(err.message));
    return { ok: false, reason: isTimeout ? "commhub_mcp_timeout" : "commhub_mcp_unreachable", error: sanitizeMcpHealthError(err) };
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) return { ok: false, reason: "commhub_mcp_http_error", error: sanitizeMcpHealthError(`HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`) };
  const payload = parseMcpJsonRpcPayload(text, res.headers.get("content-type") ?? "");
  if (!payload) return { ok: false, reason: "commhub_mcp_rpc_error", error: "invalid JSON-RPC response from remote commhub MCP" };
  const rpcErr = asRecord(payload.error);
  if (rpcErr) {
    const code = typeof rpcErr.code === "number" ? `code=${rpcErr.code} ` : "";
    return { ok: false, reason: "commhub_mcp_rpc_error", error: sanitizeMcpHealthError(`${code}${rpcErr.message ?? "JSON-RPC error"}`) };
  }
  return { ok: true, payload };
}

export async function probeRemoteCommhubMcp(
  entry: Extract<AcpMcpServerEntry, { type: "http" }>,
  opts: { fetch?: typeof fetch; timeoutMs?: number; requiredTools?: readonly string[] } = {},
): Promise<RemoteMcpProbeResult> {
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_AGY_MCP_PROBE_TIMEOUT_MS;
  const requiredTools = opts.requiredTools ?? AGY_REQUIRED_COMMHUB_TOOLS;
  const headers: Record<string, string> = {};
  for (const h of entry.headers ?? []) {
    if (h && typeof h.name === "string" && typeof h.value === "string") headers[h.name] = h.value;
  }

  const initRes = await postMcpRpc(entry.url, headers, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "anet-agy-mcp-health", version: "1.0.0" } },
  }, fetchFn, timeoutMs);
  if (!initRes.ok) return { ok: false, toolCount: 0, hasSendTask: false, reason: initRes.reason, error: initRes.error };

  const listRes = await postMcpRpc(entry.url, headers, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, fetchFn, timeoutMs);
  if (!listRes.ok) return { ok: false, toolCount: 0, hasSendTask: false, reason: listRes.reason, error: listRes.error };

  const rawTools = Array.isArray(asRecord(listRes.payload.result)?.tools) ? (asRecord(listRes.payload.result)!.tools as unknown[]) : null;
  if (!rawTools) return { ok: false, toolCount: 0, hasSendTask: false, reason: "commhub_mcp_rpc_error", error: "tools/list response missing tools array" };

  const toolNames = rawTools.map((t) => (typeof asRecord(t)?.name === "string" ? String(asRecord(t)!.name).trim() : "")).filter(Boolean);
  const hasSendTask = requiredTools.every((req) => (req === "send_task" ? toolNames.some(matchesSendTaskName) : toolNames.includes(req)));
  if (!hasSendTask) {
    return { ok: false, toolCount: toolNames.length, hasSendTask: false, reason: "commhub_mcp_missing_send_task", error: `commhub MCP connected (${toolNames.length} tools) but missing required tool: send_task` };
  }
  return { ok: true, toolCount: toolNames.length, hasSendTask: true };
}

export async function evaluateAgyMcpHealth(input: EvaluateAgyMcpHealthInput): Promise<AgyMcpHealthSummary> {
  const nowMs = input.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const sessionPrefix = input.sessionId ? String(input.sessionId).slice(0, 8) : undefined;
  const mcpServers = input.mcpServers ?? [];
  const commhubEntry = mcpServers.find((s) => s?.name === AGY_COMMHUB_MCP_NAME);
  const sessionEvidence = inspectAcpSessionMcpEvidence(input.sessionResponse);
  const stderrFailure = detectAcpStderrMcpFailure(input.stderrLines);
  const reportedSet = sessionEvidence.state !== "unreported" ? new Set(sessionEvidence.reportedNames) : null;

  const finish = (commhub: AgyMcpServerHealth): AgyMcpHealthSummary => ({
    status: commhub.status, checked_at: checkedAt, phase: input.phase, reused_warm: input.reusedWarm,
    ...(sessionPrefix ? { session_id_prefix: sessionPrefix } : {}),
    commhub,
    servers: [
      commhub,
      ...mcpServers.filter((e) => e?.name && e.name.trim() && e.name.trim() !== AGY_COMMHUB_MCP_NAME).map((e) => {
        const name = e.name.trim();
        const present = reportedSet ? reportedSet.has(name) : null;
        return { name, transport: isHttpMcpEntry(e) ? "http" as const : "stdio" as const, status: present === true ? "healthy" as const : present === false ? "missing" as const : "unknown" as const, connected: present, tool_count: null, has_send_task: null };
      }),
    ],
  });

  if (!commhubEntry) {
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport: "unknown", status: "missing", connected: false, tool_count: 0, has_send_task: false, reason: "commhub_mcp_not_configured", error: "remote commhub MCP server entry is absent from ACP mcpServers" });
  }
  const transport: "http" | "stdio" = isHttpMcpEntry(commhubEntry) ? "http" : "stdio";
  if (transport === "http" && inspectAcpInitHttpMcpSupport(input.initResponse) === false) {
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "degraded", connected: false, tool_count: 0, has_send_task: false, reason: "acp_http_mcp_unsupported", error: "ACP server explicitly advertised mcpCapabilities.http=false" });
  }
  if (sessionEvidence.state === "missing") {
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "missing", connected: false, tool_count: 0, has_send_task: false, reason: "session_missing_commhub_mcp", error: sessionEvidence.reportedNames.length ? `ACP session mounted [${sessionEvidence.reportedNames.join(", ")}] without commhub` : "ACP session reported no mounted MCP servers (commhub missing)" });
  }
  if (sessionEvidence.state === "error") {
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "degraded", connected: false, tool_count: 0, has_send_task: false, reason: "session_commhub_mcp_error", error: sessionEvidence.detail });
  }
  if (stderrFailure) {
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "degraded", connected: false, tool_count: 0, has_send_task: false, reason: "acp_stderr_mcp_error", error: stderrFailure });
  }
  // #6378: a warm ACP child initialized while commhub MCP was unhealthy stays degraded until rebuilt (PR2).
  if (input.reusedWarm && input.priorSessionHealth && input.priorSessionHealth.status !== "healthy") {
    const p = input.priorSessionHealth.commhub;
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: p.status, connected: false, tool_count: p.tool_count, has_send_task: p.has_send_task, reason: p.reason ?? "warm_session_unhealthy_mcp", error: p.error ?? "reused warm ACP session initialized without healthy commhub MCP" });
  }
  if (sessionEvidence.state === "connected" && sessionEvidence.hasSendTask === false) {
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "degraded", connected: true, tool_count: sessionEvidence.toolCount, has_send_task: false, reason: "commhub_mcp_missing_send_task", error: "ACP session mounted commhub MCP without required send_task tool" });
  }
  if (isHttpMcpEntry(commhubEntry)) {
    const warmIntervalMs = input.warmReprobeIntervalMs ?? DEFAULT_AGY_MCP_WARM_REPROBE_INTERVAL_MS;
    const priorMs = typeof input.priorCheckedAtMs === "number" && Number.isFinite(input.priorCheckedAtMs) ? input.priorCheckedAtMs : NaN;
    if (input.reusedWarm && input.priorSessionHealth?.status === "healthy" && Number.isFinite(priorMs) && warmIntervalMs > 0 && nowMs - priorMs < warmIntervalMs) {
      return finish({ ...input.priorSessionHealth.commhub });
    }
    const probe = await probeRemoteCommhubMcp(commhubEntry, { fetch: input.probeFetch, timeoutMs: input.probeTimeoutMs });
    if (!probe.ok) {
      return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "degraded", connected: probe.reason === "commhub_mcp_missing_send_task", tool_count: probe.toolCount, has_send_task: probe.hasSendTask, reason: probe.reason ?? "commhub_mcp_unreachable", error: probe.error });
    }
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "healthy", connected: true, tool_count: probe.toolCount, has_send_task: probe.hasSendTask });
  }
  if (sessionEvidence.state === "connected") {
    return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "healthy", connected: true, tool_count: sessionEvidence.toolCount, has_send_task: sessionEvidence.hasSendTask });
  }
  return finish({ name: AGY_COMMHUB_MCP_NAME, transport, status: "unknown", connected: null, tool_count: null, has_send_task: null });
}

export function applyPostTurnStderrMcpFailure(
  summary: AgyMcpHealthSummary | undefined,
  stderrLines: readonly string[],
  nowMs = Date.now(),
): AgyMcpHealthSummary | null {
  if (!summary || summary.status !== "healthy") return null;
  const err = detectAcpStderrMcpFailure(stderrLines);
  if (!err) return null;
  const degradedCommhub: AgyMcpServerHealth = { ...summary.commhub, status: "degraded", connected: false, reason: "acp_stderr_mcp_error", error: err };
  return {
    ...summary, status: "degraded", checked_at: new Date(nowMs).toISOString(), commhub: degradedCommhub,
    servers: summary.servers.map((s) => (s.name === AGY_COMMHUB_MCP_NAME ? degradedCommhub : s)),
  };
}

export function formatAgyMcpHealthAlert(summary: AgyMcpHealthSummary): string | null {
  if (summary.status === "healthy") return null;
  const c = summary.commhub;
  const parts = [
    `status=${summary.status}`, `phase=${summary.phase}`, `warm=${summary.reused_warm}`,
    ...(summary.session_id_prefix ? [`session=${summary.session_id_prefix}`] : []),
    ...(c.reason ? [`reason=${c.reason}`] : []),
    `tools=${c.tool_count ?? "unknown"}`, `has_send_task=${c.has_send_task ?? "unknown"}`,
  ];
  return `[antigravity][mcp-health] commhub MCP unavailable/degraded (${parts.join(", ")})${c.error ? `: ${sanitizeMcpHealthError(c.error)}` : ""}`;
}

export function mcpHealthSnapshotField(summary: AgyMcpHealthSummary | null | undefined): Record<string, unknown> {
  if (!summary) return {};
  const clean = (s: AgyMcpServerHealth): AgyMcpServerHealth => ({
    name: String(s.name).slice(0, 64), transport: s.transport, status: s.status,
    connected: s.connected, tool_count: s.tool_count, has_send_task: s.has_send_task,
    ...(s.reason ? { reason: s.reason } : {}), ...(s.error ? { error: sanitizeMcpHealthError(s.error) } : {}),
  });
  return {
    mcp_health: {
      status: summary.status, checked_at: summary.checked_at, phase: summary.phase, reused_warm: summary.reused_warm,
      ...(summary.session_id_prefix ? { session_id_prefix: summary.session_id_prefix.slice(0, 16) } : {}),
      commhub: clean(summary.commhub), servers: summary.servers.slice(0, 16).map(clean),
    },
  };
}

const sessionMcpHealth = new Map<string, { summary: AgyMcpHealthSummary; checkedAtMs: number }>();
export function recordAgySessionMcpHealth(sessionId: string, summary: AgyMcpHealthSummary, checkedAtMs = Date.now()): void {
  if (!sessionId) return;
  if (sessionMcpHealth.size >= MAX_TRACKED_SESSIONS && !sessionMcpHealth.has(sessionId)) {
    const oldest = sessionMcpHealth.keys().next().value;
    if (oldest) sessionMcpHealth.delete(oldest);
  }
  sessionMcpHealth.set(sessionId, { summary, checkedAtMs });
}
export function getAgySessionMcpHealth(sessionId: string | undefined): { summary: AgyMcpHealthSummary; checkedAtMs: number } | null {
  return sessionId ? (sessionMcpHealth.get(sessionId) ?? null) : null;
}
export function clearAgySessionMcpHealth(sessionId?: string): void {
  if (sessionId) sessionMcpHealth.delete(sessionId);
  else sessionMcpHealth.clear();
}
