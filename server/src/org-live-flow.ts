// #6119 (parent #6118 PR 1) — Ultra-lightweight read-only live collaboration flow endpoint
// for the Org Architecture Graph (`GET /api/org/live-flow`).
//
// Replaces polling `GET /api/tasks?limit=200` (multi-MB full content/result/meta_json) with:
//   - Strict multi-tenant & agent visibility reuse (`restScope` + `addAgentTimelineScope`).
//   - Short single-line redacted previews (<= 90 Unicode chars); never returns raw content/result/meta_json.
//   - Real deliverable extraction from `meta_json.reply_attachments` / `meta_json.attachments`
//     and real PR / requirement card references in `result` (capped at 3; never fabricated).
//   - Edge aggregation by `(from_name, to_name)` to collapse high-frequency probe spam.
//   - Deterministic payload compatible with `conditionalJson(..., { cache: false })` ETag 304.
//   - Zero DB migrations, zero MCP tools/list impact, pure SQL-92 compatible with SQLite & PostgreSQL.

import type { DbAdapter } from "./db-adapter.js";
import { parseHubTimestamp } from "./hub-timestamp.js";
import { addAgentTimelineScope, type RestNetworkScope } from "./network-scope.js";
import { redactTokens } from "./redact-tokens.js";
import {
  parseTaskMetaObject,
  summarizeTaskAttachments,
  type TaskAttachmentDirection,
} from "./task-attachment-summary.js";

export const ORG_LIVE_FLOW_DEFAULT_WINDOW_MINUTES = 15;
export const ORG_LIVE_FLOW_MIN_WINDOW_MINUTES = 1;
export const ORG_LIVE_FLOW_MAX_WINDOW_MINUTES = 120;
export const ORG_LIVE_FLOW_DEFAULT_LIMIT = 80;
export const ORG_LIVE_FLOW_MAX_LIMIT = 150;
export const ORG_LIVE_FLOW_PREVIEW_MAX_CHARS = 90;
export const ORG_LIVE_FLOW_MAX_DELIVERABLES = 3;

export type OrgLiveFlowDeliverable =
  | { kind: "file"; source: "request" | "reply"; label: string; name: string; mime: string | null; size: number | null }
  | { kind: "pr"; source: "reply"; label: string; ref: string }
  | { kind: "requirement"; source: "reply"; label: string; ref: string };

export interface OrgLiveFlowEvent {
  task_id: string;
  from_name: string;
  from_node_id: string | null;
  to_name: string;
  to_node_id: string | null;
  status: string;
  created_at: string;
  completed_at: string | null;
  message_preview: string;
  reply_preview: string | null;
  deliverables: OrgLiveFlowDeliverable[];
  request_attachment_count: number;
  reply_attachment_count: number;
  attachment_direction: TaskAttachmentDirection;
}

export interface OrgLiveFlowEdge {
  from_name: string;
  to_name: string;
  count: number;
  replied_count: number;
  deliverable_count: number;
  reply_deliverable_count: number;
  request_attachment_count: number;
  reply_attachment_count: number;
  latest_task_id: string;
  latest_at: string;
  latest_preview: string;
  latest_status: string;
}

export interface OrgLiveFlowPayload {
  ok: true;
  window_minutes: number;
  cursor: string | null;
  events: OrgLiveFlowEvent[];
  edges: OrgLiveFlowEdge[];
}

export interface OrgLiveFlowQueryParams {
  windowMinutes: number;
  explicitWindow: boolean;
  sinceMs: number | null;
  limit: number;
  includeScheduled: boolean;
}

export type ParseOrgLiveFlowQueryResult =
  | { ok: true; params: OrgLiveFlowQueryParams }
  | { ok: false; error: "invalid_since" };

interface RawOrgFlowTaskRow {
  task_id: string;
  from_name: string;
  from_node_id: string | null;
  to_name: string;
  to_node_id: string | null;
  status: string;
  created_at: string;
  last_activity_at: string | null;
  completed_at: string | null;
  content: string | null;
  result: string | null;
  meta_json: string | null;
}

const ASCII_CTRL_RE = /[\u0000-\u001f\u007f]+/g;
const BEARER_SECRET_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const EPOCH_DIGITS_RE = /^\d{10,13}$/;
const GITHUB_PR_URL_RE = /https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d{1,7})\b/gi;
const EXPLICIT_PR_RE = /\b(?:PR|pull\s+request)\s*[`「"'（(]?#(\d{1,7})\b/gi;
const EXPLICIT_REQ_RE = /(?:需求卡|子卡|父卡|任务卡|卡片|需求|requirement|req|card)\s*[`「"'（(]?#(\d{1,7})\b/gi;
const BARE_REQ_RE = /(?<![A-Za-z0-9_/#:-])#(\d{4,5})(?![A-Za-z0-9])/g;

/** Format UTC epoch ms into Hub's canonical TEXT timestamp (`YYYY-MM-DD HH:MM:SS`). */
export function formatUtcDbTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** Parse optional `since` parameter (ISO 8601, SQLite UTC text, or epoch seconds/ms). */
export function parseOrgLiveFlowSince(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (EPOCH_DIGITS_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) return null;
    const ms = trimmed.length <= 10 ? num * 1000 : num;
    if (!Number.isFinite(ms) || ms < 0 || ms > 8.64e15) return null;
    return ms;
  }
  return parseHubTimestamp(trimmed);
}

/** Parse and clamp `GET /api/org/live-flow` query parameters. */
export function parseOrgLiveFlowQuery(searchParams: URLSearchParams): ParseOrgLiveFlowQueryResult {
  const rawWindow = searchParams.get("window_minutes");
  const explicitWindow = rawWindow !== null && rawWindow.trim() !== "";
  let windowMinutes = ORG_LIVE_FLOW_DEFAULT_WINDOW_MINUTES;
  if (explicitWindow) {
    const n = Number(rawWindow);
    if (Number.isFinite(n)) {
      windowMinutes = Math.min(
        ORG_LIVE_FLOW_MAX_WINDOW_MINUTES,
        Math.max(ORG_LIVE_FLOW_MIN_WINDOW_MINUTES, Math.floor(n)),
      );
    }
  }

  const rawLimit = searchParams.get("limit");
  let limit = ORG_LIVE_FLOW_DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit.trim() !== "") {
    const n = Number(rawLimit);
    if (Number.isFinite(n)) {
      limit = Math.min(ORG_LIVE_FLOW_MAX_LIMIT, Math.max(1, Math.floor(n)));
    }
  }

  const rawSince = searchParams.get("since");
  let sinceMs: number | null = null;
  if (rawSince !== null && rawSince.trim() !== "") {
    sinceMs = parseOrgLiveFlowSince(rawSince);
    if (sinceMs === null) return { ok: false, error: "invalid_since" };
  }

  const rawSched = (searchParams.get("include_scheduled") ?? "").trim().toLowerCase();
  const includeScheduled = rawSched === "1" || rawSched === "true";

  return {
    ok: true,
    params: { windowMinutes, explicitWindow, sinceMs, limit, includeScheduled },
  };
}

/** Redact secrets, collapse newlines/control chars into a single line, and cap to <= 90 chars. */
export function summarizeFlowPreview(raw: unknown, maxChars = ORG_LIVE_FLOW_PREVIEW_MAX_CHARS): string {
  if (typeof raw !== "string" || !raw) return "";
  const scrubbed = redactTokens(raw)
    .replace(BEARER_SECRET_RE, (_m, prefix: string) => `${prefix}***redacted***`)
    .replace(/[\r\n\t]+/g, " ")
    .replace(ASCII_CTRL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!scrubbed) return "";
  const chars = Array.from(scrubbed);
  if (chars.length <= maxChars) return scrubbed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function sanitizeFileName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(ASCII_CTRL_RE, "").trim();
  if (!cleaned) return null;
  // Strip any host directory segments so only the safe basename is ever exposed.
  const base = cleaned.split(/[\\/]/).filter(Boolean).pop() ?? "";
  const safe = Array.from(base.trim()).slice(0, 80).join("").trim();
  return safe || null;
}

function sanitizeMime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(ASCII_CTRL_RE, "").trim().slice(0, 80);
  return cleaned || null;
}

function sanitizeSize(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.round(raw);
}

/**
 * Extract up to 3 real deliverables from `meta_json` attachments (reply_attachments first,
 * then attachments) and explicit PR / requirement card identifiers from `result`.
 * Never fabricates deliverables when none exist.
 */
export function extractFlowDeliverables(
  metaJson: string | Record<string, unknown> | null | undefined,
  result: string | null | undefined,
  maxItems = ORG_LIVE_FLOW_MAX_DELIVERABLES,
): OrgLiveFlowDeliverable[] {
  const out: OrgLiveFlowDeliverable[] = [];
  const seenFiles = new Set<string>();

  const parsed = parseTaskMetaObject(metaJson);
  if (parsed) {
    const sourcedLists: Array<{ source: "reply" | "request"; list: unknown[] }> = [
      { source: "reply", list: Array.isArray(parsed.reply_attachments) ? parsed.reply_attachments : [] },
      { source: "request", list: Array.isArray(parsed.attachments) ? parsed.attachments : [] },
    ];
    for (const { source, list } of sourcedLists) {
      for (const item of list) {
        if (out.length >= maxItems) break;
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const name = sanitizeFileName((item as any).name ?? (item as any).filename);
        if (!name) continue;
        const fileId = typeof (item as any).file_id === "string" && (item as any).file_id.trim()
          ? (item as any).file_id.trim()
          : null;
        const dedupeKey = fileId ? `id:${fileId}` : `name:${name.toLowerCase()}`;
        if (seenFiles.has(dedupeKey)) continue;
        seenFiles.add(dedupeKey);
        out.push({
          kind: "file",
          source,
          label: name,
          name,
          mime: sanitizeMime((item as any).mime ?? (item as any).mime_type),
          size: sanitizeSize((item as any).size ?? (item as any).size_bytes),
        });
      }
      if (out.length >= maxItems) break;
    }
  }

  if (out.length < maxItems && typeof result === "string" && result.trim()) {
    const seenPrs = new Set<string>();
    const addPr = (num: string) => {
      if (out.length >= maxItems || seenPrs.has(num)) return;
      seenPrs.add(num);
      out.push({ kind: "pr", source: "reply", label: `PR #${num}`, ref: `#${num}` });
    };

    for (const m of result.matchAll(GITHUB_PR_URL_RE)) addPr(m[1]!);
    for (const m of result.matchAll(EXPLICIT_PR_RE)) addPr(m[1]!);

    if (out.length < maxItems) {
      const seenReqs = new Set<string>();
      const addReq = (num: string) => {
        if (out.length >= maxItems || seenPrs.has(num) || seenReqs.has(num)) return;
        seenReqs.add(num);
        out.push({ kind: "requirement", source: "reply", label: `#${num}`, ref: `#${num}` });
      };
      for (const m of result.matchAll(EXPLICIT_REQ_RE)) addReq(m[1]!);
      for (const m of result.matchAll(BARE_REQ_RE)) addReq(m[1]!);
    }
  }

  return out;
}

function latestRowActivity(row: Pick<RawOrgFlowTaskRow, "created_at" | "last_activity_at" | "completed_at">): { ts: string; ms: number } {
  const candidates = [row.completed_at, row.last_activity_at, row.created_at];
  let bestTs = row.created_at;
  let bestMs = parseHubTimestamp(row.created_at) ?? -Infinity;
  for (const c of candidates) {
    if (typeof c !== "string" || !c) continue;
    const ms = parseHubTimestamp(c);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      bestTs = c;
    }
  }
  return { ts: bestTs, ms: bestMs };
}

/** Query and assemble the lightweight `GET /api/org/live-flow` payload (SQLite & PG compatible). */
export function queryOrgLiveFlow(
  database: DbAdapter,
  restScope: RestNetworkScope,
  params: OrgLiveFlowQueryParams,
  nowMs = Date.now(),
): OrgLiveFlowPayload {
  const windowStartMs = nowMs - params.windowMinutes * 60_000;
  const rawCutoffMs = params.sinceMs !== null
    ? (params.explicitWindow ? Math.max(params.sinceMs, windowStartMs) : params.sinceMs)
    : windowStartMs;
  const cutoffSecMs = Math.floor(rawCutoffMs / 1000) * 1000;
  const cutoffStr = formatUtcDbTimestamp(cutoffSecMs);

  const sqlParams: unknown[] = [];
  let sql = `SELECT task_id, from_name, from_node_id, to_name, to_node_id, status,
      created_at, last_activity_at, completed_at, content, result, meta_json
    FROM tasks WHERE 1=1`;
  sql = addAgentTimelineScope(sql, sqlParams, restScope, {
    from: "from_name",
    to: "to_name",
    fromNodeId: "from_node_id",
    toNodeId: "to_node_id",
  });
  if (!params.includeScheduled) {
    sql += " AND from_name <> 'scheduler'";
  }
  const cutoffParam = sqlParams.length + 1;
  sqlParams.push(cutoffStr);
  sql += ` AND (
      created_at >= ?${cutoffParam}
      OR (completed_at IS NOT NULL AND completed_at >= ?${cutoffParam})
      OR (last_activity_at IS NOT NULL AND last_activity_at >= ?${cutoffParam})
    )
    ORDER BY COALESCE(completed_at, last_activity_at, created_at) DESC, created_at DESC, task_id DESC
    LIMIT ?${sqlParams.length + 1}`;
  sqlParams.push(params.limit);

  const rawRows = database.all<RawOrgFlowTaskRow>(sql, ...sqlParams);

  const events: OrgLiveFlowEvent[] = [];
  const edgeMap = new Map<string, { edge: OrgLiveFlowEdge; latestMs: number }>();
  let cursor: string | null = null;
  let cursorMs = -Infinity;

  for (const row of rawRows) {
    const activity = latestRowActivity(row);
    // Exact second-aligned guard handles any row stored with ISO 'T'/'Z' alongside canonical UTC text.
    if (Number.isFinite(activity.ms) && activity.ms < cutoffSecMs) continue;

    if (activity.ms > cursorMs) {
      cursorMs = activity.ms;
      cursor = activity.ts;
    }

    const messagePreview = summarizeFlowPreview(row.content);
    const replyPreviewRaw = summarizeFlowPreview(row.result);
    const replyPreview = replyPreviewRaw ? replyPreviewRaw : null;
    const parsedMeta = parseTaskMetaObject(row.meta_json);
    const attachmentSummary = summarizeTaskAttachments(parsedMeta);
    const deliverables = extractFlowDeliverables(parsedMeta, row.result);
    const replyDeliverableCount = deliverables.reduce((n, item) => n + (item.source === "reply" ? 1 : 0), 0);

    const ev: OrgLiveFlowEvent = {
      task_id: String(row.task_id),
      from_name: String(row.from_name),
      from_node_id: typeof row.from_node_id === "string" && row.from_node_id ? row.from_node_id : null,
      to_name: String(row.to_name),
      to_node_id: typeof row.to_node_id === "string" && row.to_node_id ? row.to_node_id : null,
      status: String(row.status),
      created_at: String(row.created_at),
      completed_at: typeof row.completed_at === "string" && row.completed_at ? row.completed_at : null,
      message_preview: messagePreview,
      reply_preview: replyPreview,
      deliverables,
      request_attachment_count: attachmentSummary.request_attachment_count,
      reply_attachment_count: attachmentSummary.reply_attachment_count,
      attachment_direction: attachmentSummary.attachment_direction,
    };
    events.push(ev);

    const edgeKey = `${ev.from_name}\0${ev.to_name}`;
    const preview = (ev.status === "replied" && ev.reply_preview) ? ev.reply_preview : ev.message_preview;
    const existing = edgeMap.get(edgeKey);
    if (!existing) {
      edgeMap.set(edgeKey, {
        latestMs: activity.ms,
        edge: {
          from_name: ev.from_name,
          to_name: ev.to_name,
          count: 1,
          replied_count: ev.status === "replied" ? 1 : 0,
          deliverable_count: ev.deliverables.length,
          reply_deliverable_count: replyDeliverableCount,
          request_attachment_count: ev.request_attachment_count,
          reply_attachment_count: ev.reply_attachment_count,
          latest_task_id: ev.task_id,
          latest_at: activity.ts,
          latest_preview: preview,
          latest_status: ev.status,
        },
      });
    } else {
      existing.edge.count += 1;
      if (ev.status === "replied") existing.edge.replied_count += 1;
      existing.edge.deliverable_count += ev.deliverables.length;
      existing.edge.reply_deliverable_count += replyDeliverableCount;
      existing.edge.request_attachment_count += ev.request_attachment_count;
      existing.edge.reply_attachment_count += ev.reply_attachment_count;
      if (activity.ms > existing.latestMs) {
        existing.latestMs = activity.ms;
        existing.edge.latest_task_id = ev.task_id;
        existing.edge.latest_at = activity.ts;
        existing.edge.latest_preview = preview;
        existing.edge.latest_status = ev.status;
      }
    }
  }

  return {
    ok: true,
    window_minutes: params.windowMinutes,
    cursor,
    events,
    edges: [...edgeMap.values()].map((entry) => entry.edge),
  };
}
