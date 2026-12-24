// #6772 (parent #6761 PR 4/4, linked #6767) — Auto-sync Hub org/team/owner OKR
// goals via `org_whoami` with a 5-minute TTL cache + short timeout and inject a
// concise, bounded (`<= 1200` chars) summary into agent-node runtime prompts.
//
// Invariants:
//   - Never blocks or slows down inbox polling (short timeout, 0 retries, silent on failure).
//   - Legacy Hub (404 / unknown tool / missing fields) or unconfigured goals -> 0 extra chars, 0 warnings.
//   - Same persistent session with unchanged OKR fingerprint -> 0 repeated bytes across turns.

export const ORG_GOALS_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const ORG_GOALS_DEFAULT_TIMEOUT_MS = 2_500;
export const ORG_GOALS_MAX_CHARS = 1_200;
export const ORG_GOALS_HEADER = "【当前组织与团队近期 OKR 大目标（Hub 实时同步）】";
export const ORG_GOALS_MORE_HINT = "- 完整多团队详情可调 `org_whoami` 查看。";

export interface WhoamiOrgGoalAncestor {
  scope_id: string;
  name: string;
  goal: string;
}

export interface WhoamiOrgGoals {
  root_goal?: string | null;
  department_goal?: string | null;
  ancestors?: WhoamiOrgGoalAncestor[] | null;
}

export interface WhoamiOwnerOkrItem {
  id?: string;
  text: string;
  progress?: number | null;
}

export interface WhoamiOwnerGoals {
  user_id?: string;
  period?: string | null;
  goal?: string | null;
  okrs?: WhoamiOwnerOkrItem[] | null;
}

export interface WhoamiTeamGoalItem {
  scope_id: string;
  name: string;
  parent_id?: string | null;
  goal?: string | null;
  has_doc?: boolean;
  updated_at?: string | null;
}

export interface OrgWhoamiGoalsPayload {
  ok?: boolean;
  team?: { id?: string; name?: string } | null;
  owner?: { user_id?: string; display_name?: string } | null;
  org_goals?: WhoamiOrgGoals | null;
  owner_goals?: WhoamiOwnerGoals | null;
  team_goals?: WhoamiTeamGoalItem[] | null;
}

function cleanInlineText(raw: unknown, maxLen = 220): string {
  if (typeof raw !== "string") return "";
  const collapsed = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1))}…`;
}

function clampLine(line: string, budget: number): string {
  if (budget <= 0) return "";
  if (line.length <= budget) return line;
  if (budget === 1) return "…";
  return `${line.slice(0, budget - 1)}…`;
}

/**
 * Format Hub `org_whoami` goal fields (`org_goals`, `owner_goals`, `team_goals`)
 * into a concise, strictly bounded (`<= maxChars`, default `1200`) prompt block.
 *
 * Returns `""` (0 chars) when the Hub payload is missing, non-ok, or contains
 * zero non-empty goals.
 */
export function formatOrgGoalsContextBlock(
  payload: OrgWhoamiGoalsPayload | null | undefined,
  maxChars: number = ORG_GOALS_MAX_CHARS,
): string {
  if (!payload || payload.ok === false) return "";

  const budget = Math.max(80, Math.floor(maxChars));
  const orgGoals = payload.org_goals && typeof payload.org_goals === "object" ? payload.org_goals : null;
  const ownerGoals = payload.owner_goals && typeof payload.owner_goals === "object" ? payload.owner_goals : null;
  const teamGoals = Array.isArray(payload.team_goals) ? payload.team_goals : [];

  const rootGoal = cleanInlineText(orgGoals?.root_goal);
  const teamName = cleanInlineText(payload.team?.name, 60);
  const teamId = typeof payload.team?.id === "string" ? payload.team.id.trim() : "";
  const deptGoal = cleanInlineText(orgGoals?.department_goal);

  const rawAncestors = Array.isArray(orgGoals?.ancestors) ? orgGoals.ancestors : [];
  const ancestorParts: string[] = [];
  const seenTeamGoals = new Set<string>();
  if (teamId) seenTeamGoals.add(`id:${teamId}`);
  if (teamName && deptGoal) seenTeamGoals.add(`ng:${teamName}\0${deptGoal}`);

  for (const anc of rawAncestors) {
    if (!anc || typeof anc !== "object") continue;
    const scopeId = typeof anc.scope_id === "string" ? anc.scope_id.trim() : "";
    if (scopeId === "root" || scopeId === "__root__") continue;
    const name = cleanInlineText(anc.name, 50);
    const goal = cleanInlineText(anc.goal, 180);
    if (!goal || (rootGoal && goal === rootGoal)) continue;
    if (scopeId) seenTeamGoals.add(`id:${scopeId}`);
    if (name) seenTeamGoals.add(`ng:${name}\0${goal}`);
    ancestorParts.push(name ? `${name}：${goal}` : goal);
  }

  const ownerName = cleanInlineText(payload.owner?.display_name, 40);
  const ownerPeriod = cleanInlineText(ownerGoals?.period, 32);
  const ownerGoal = cleanInlineText(ownerGoals?.goal);
  const ownerOkrParts: string[] = [];
  if (Array.isArray(ownerGoals?.okrs)) {
    for (let i = 0; i < ownerGoals.okrs.length; i++) {
      const item = ownerGoals.okrs[i];
      if (!item || typeof item !== "object") continue;
      const text = cleanInlineText(item.text, 140);
      if (!text) continue;
      const progress = typeof item.progress === "number" && Number.isFinite(item.progress)
        ? ` (${Math.max(0, Math.min(100, Math.round(item.progress)))}%)`
        : "";
      ownerOkrParts.push(`KR${ownerOkrParts.length + 1}: ${text}${progress}`);
    }
  }

  const otherTeamParts: string[] = [];
  let hasAnyTeamDoc = false;
  for (const entry of teamGoals) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.has_doc === true) hasAnyTeamDoc = true;
    const scopeId = typeof entry.scope_id === "string" ? entry.scope_id.trim() : "";
    const name = cleanInlineText(entry.name, 50);
    const goal = cleanInlineText(entry.goal, 140);
    if (!goal) continue;
    if (scopeId && seenTeamGoals.has(`id:${scopeId}`)) continue;
    if (name && seenTeamGoals.has(`ng:${name}\0${goal}`)) continue;
    if (scopeId) seenTeamGoals.add(`id:${scopeId}`);
    if (name) seenTeamGoals.add(`ng:${name}\0${goal}`);
    otherTeamParts.push(name ? `${name}：${goal}` : goal);
  }

  const bodyLines: string[] = [];
  if (rootGoal) {
    bodyLines.push(`- 全网总目标：${rootGoal}`);
  }
  if (deptGoal) {
    bodyLines.push(teamName ? `- 本团队目标（${teamName}）：${deptGoal}` : `- 本团队目标：${deptGoal}`);
  }
  if (ancestorParts.length > 0) {
    bodyLines.push(`- 上级团队目标：${ancestorParts.join("；")}`);
  }
  if (ownerGoal || ownerOkrParts.length > 0) {
    const ownerTag = [
      ownerName ? `（${ownerName}）` : "",
      ownerPeriod ? `[${ownerPeriod}]` : "",
    ].join("");
    if (ownerGoal) {
      bodyLines.push(`- 主理人目标${ownerTag}：${ownerGoal}`);
    }
    if (ownerOkrParts.length > 0) {
      const krPrefix = ownerGoal ? "- 主理人 KR：" : `- 主理人 OKR${ownerTag}：`;
      bodyLines.push(`${krPrefix}${ownerOkrParts.join("；")}`);
    }
  }
  if (otherTeamParts.length > 0) {
    bodyLines.push(`- 其他团队目标：${otherTeamParts.join("；")}`);
  }

  if (bodyLines.length === 0) return "";

  const includeMoreHintByDefault = otherTeamParts.length > 0 || hasAnyTeamDoc || teamGoals.length > 0;
  const fullLines = includeMoreHintByDefault
    ? [ORG_GOALS_HEADER, ...bodyLines, ORG_GOALS_MORE_HINT]
    : [ORG_GOALS_HEADER, ...bodyLines];
  const fullText = fullLines.join("\n");
  if (fullText.length <= budget) return fullText;

  // Strictly enforce `<= budget` while always preserving header + truncation hint.
  const reservedTail = `\n${ORG_GOALS_MORE_HINT}`;
  const contentBudget = budget - ORG_GOALS_HEADER.length - reservedTail.length;
  if (contentBudget <= 2) {
    return clampLine(`${ORG_GOALS_HEADER}${reservedTail}`, budget);
  }

  const kept: string[] = [];
  let used = 0;
  for (const line of bodyLines) {
    const needed = 1 + line.length; // leading "\n"
    if (used + needed <= contentBudget) {
      kept.push(line);
      used += needed;
      continue;
    }
    const remaining = contentBudget - used - 1;
    if (remaining >= 12) {
      kept.push(clampLine(line, remaining));
    }
    break;
  }

  const out = kept.length > 0
    ? `${ORG_GOALS_HEADER}\n${kept.join("\n")}${reservedTail}`
    : `${ORG_GOALS_HEADER}${reservedTail}`;
  return out.length <= budget ? out : clampLine(out, budget);
}

export function prependOrgGoalsContext(task: string, block: string): string {
  return block ? `${block}\n\n${task}` : task;
}

function parseMcpToolPayload(raw: string): OrgWhoamiGoalsPayload | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let envelope: any = null;
  try {
    const sseMatch = trimmed.match(/^data:\s*(.+)$/m);
    envelope = JSON.parse(sseMatch ? sseMatch[1] : trimmed);
  } catch {
    return null;
  }
  if (!envelope || typeof envelope !== "object") return null;
  if (envelope.error) return null;
  const contentText = envelope?.result?.content?.[0]?.text;
  if (typeof contentText === "string" && contentText.trim()) {
    try {
      const parsed = JSON.parse(contentText);
      return parsed && typeof parsed === "object" ? (parsed as OrgWhoamiGoalsPayload) : null;
    } catch {
      return null;
    }
  }
  if (envelope.result && typeof envelope.result === "object") {
    return envelope.result as OrgWhoamiGoalsPayload;
  }
  return envelope as OrgWhoamiGoalsPayload;
}

export async function fetchOrgWhoamiFromHub(opts: {
  hubUrl: string;
  authToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<OrgWhoamiGoalsPayload | null> {
  const hubUrl = String(opts.hubUrl || "").trim().replace(/\/+$/, "");
  const authToken = String(opts.authToken || "").trim();
  if (!hubUrl || !authToken) return null;

  const timeoutMs = Math.max(200, Math.min(10_000, opts.timeoutMs ?? ORG_GOALS_DEFAULT_TIMEOUT_MS));
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const res = await doFetch(`${hubUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": `Bearer ${authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: "org_whoami", arguments: {} },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const raw = await res.text();
    const payload = parseMcpToolPayload(raw);
    return payload?.ok === true ? payload : null;
  } catch {
    // Silent by design: legacy Hub 404/timeout/network errors must never spam logs or block tasks.
    return null;
  }
}

export interface OrgGoalsContextSyncerOptions {
  /** Async fetcher returning the raw `org_whoami` payload (or null on failure/legacy Hub). */
  fetchWhoami: () => Promise<OrgWhoamiGoalsPayload | null>;
  /** Cache TTL in milliseconds (default: 5 minutes). */
  ttlMs?: number;
  /** Hard timeout cap for each refresh attempt (default: 2.5 seconds). */
  timeoutMs?: number;
  /** Hard character budget cap for the injected block (default: 1200 chars). */
  maxChars?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

export interface OrgGoalsContextSyncer {
  /** Refresh from Hub if cache is cold/expired; single-flight, bounded timeout, never throws. */
  refreshIfStale(): Promise<string>;
  /** Return the current cached formatted block synchronously ("" if empty/cold). */
  getCachedBlock(): string;
  /**
   * Return the block to inject on the current turn:
   *  - Persistent session: emits on turn 1, on OKR fingerprint update, or on session switch;
   *    returns "" (0 bytes) on unchanged turns of the same session to prevent prompt bloat.
   *  - Stateless single-turn (`stateless: true`): always returns the current bounded block.
   */
  nextBlockForTurn(sessionId?: string | null, opts?: { stateless?: boolean }): string;
  /** Reset session deduplication state (e.g. explicit `/new-session`). */
  resetSession(): void;
}

export function createOrgGoalsContextSyncer(
  opts: OrgGoalsContextSyncerOptions,
): OrgGoalsContextSyncer {
  const ttlMs = Math.max(1_000, opts.ttlMs ?? ORG_GOALS_DEFAULT_TTL_MS);
  const timeoutMs = Math.max(50, opts.timeoutMs ?? ORG_GOALS_DEFAULT_TIMEOUT_MS);
  const maxChars = Math.max(80, opts.maxChars ?? ORG_GOALS_MAX_CHARS);
  const now = opts.now ?? (() => Date.now());

  let cachedBlock = "";
  let nextRefreshAt = 0;
  let inflight: Promise<string> | null = null;

  // Cross-turn anti-bloat state for persistent sessions.
  let lastInjectedBlock: string | null = null;
  let lastSessionId = "";

  async function runTimedFetch(): Promise<OrgWhoamiGoalsPayload | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      });
      return await Promise.race([
        Promise.resolve().then(() => opts.fetchWhoami()).catch(() => null),
        timeoutPromise,
      ]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    async refreshIfStale(): Promise<string> {
      if (now() < nextRefreshAt) return cachedBlock;
      if (inflight) return inflight;
      inflight = (async () => {
        const payload = await runTimedFetch();
        cachedBlock = formatOrgGoalsContextBlock(payload, maxChars);
        nextRefreshAt = now() + ttlMs;
        return cachedBlock;
      })().finally(() => {
        inflight = null;
      });
      return inflight;
    },

    getCachedBlock(): string {
      return cachedBlock;
    },

    nextBlockForTurn(sessionId?: string | null, turnOpts?: { stateless?: boolean }): string {
      if (!cachedBlock) {
        // Goals cleared or unconfigured: reset fingerprint so future goals announce cleanly.
        lastInjectedBlock = "";
        return "";
      }
      if (turnOpts?.stateless) {
        return cachedBlock;
      }
      const normalizedSession = typeof sessionId === "string" ? sessionId.trim() : "";
      if (normalizedSession) {
        if (lastSessionId && lastSessionId !== normalizedSession) {
          // Real session switch (e.g. new thread / account switch): re-inject once.
          lastInjectedBlock = null;
        }
        lastSessionId = normalizedSession;
      }
      if (lastInjectedBlock === cachedBlock) {
        return "";
      }
      lastInjectedBlock = cachedBlock;
      return cachedBlock;
    },

    resetSession(): void {
      lastInjectedBlock = null;
      lastSessionId = "";
    },
  };
}
