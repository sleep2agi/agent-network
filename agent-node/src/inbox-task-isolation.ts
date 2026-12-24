// #6774 (parent #6771 PR2) — Prevent inbox head-of-line starvation on agent-node:
//   1. Only leave `from === ALIAS && type === "reply"` rows unacked when an
//      external channel bridge consumer is actually active (`feishu`, `telegram`,
//      or non-`server:commhub` external channel spec). When no channel bridge is
//      enabled (default `channels: []` or `["server:commhub"]` only), immediately
//      ACK self-replies so historical `chain_*` receipts cannot accumulate forever.
//   2. Isolate executable `task` / `broadcast` rows when a primary `get_inbox`
//      page is full/truncated and contains non-task (`reply` / `message` / `ack`)
//      rows, so 20+ unacked non-task rows can never starve `normal` scheduled or
//      peer tasks — even on legacy Hubs without server-side task-first ordering,
//      and even when a channel bridge legitimately leaves self-replies unacked.

export interface InboxRowLike {
  id: string;
  type?: string | null;
  priority?: string | null;
  from_session?: string | null;
  meta?: unknown;
  meta_json?: string | null;
}

export interface GetInboxPageResult<T extends InboxRowLike = InboxRowLike> {
  ok?: boolean;
  messages?: T[];
  has_more?: boolean;
  total_pending?: number;
  human_inbox?: { version?: number } | null;
}

export type FetchInboxPageParams = {
  alias: string;
  limit: number;
  human_first?: boolean;
  types?: ("task" | "broadcast")[];
};

export type FetchInboxPageFn<T extends InboxRowLike = InboxRowLike> = (
  params: FetchInboxPageParams,
) => Promise<GetInboxPageResult<T> | null | undefined>;

export interface ChannelBridgeConsumerInput {
  /** Number of active local IM bridge instances (e.g. TELEGRAM_CHANNELS.length + FEISHU_CHANNELS.length). */
  bridgeChannelCount?: number;
  /** External channel specs from `resolveNodeChannels().externalChannels` (e.g. `server:commhub`, `plugin:telegram@...`). */
  externalChannels?: readonly string[];
}

/**
 * Return true only when this node actually has an external channel bridge
 * consumer that polls its inbox for `from === ALIAS` self-replies.
 *
 * `server:commhub` is the node's own CommHub transport, NOT an external IM
 * channel bridge. Default `channels: []` and `["server:commhub"]`-only configs
 * return `false`.
 */
export function hasActiveChannelBridgeConsumer(input: ChannelBridgeConsumerInput): boolean {
  if ((input.bridgeChannelCount ?? 0) > 0) return true;
  return (input.externalChannels ?? []).some((raw) => {
    const spec = String(raw ?? "").trim().toLowerCase();
    return spec.length > 0 && spec !== "server:commhub";
  });
}

export type SelfReplyDecision = "not-self-reply" | "leave-for-channel-bridge" | "ack-self-reply";

export function decideSelfReplyHandling(input: {
  msgType: string | null | undefined;
  from: string;
  alias: string;
  aliases?: readonly string[];
  hasChannelBridgeConsumer: boolean;
}): SelfReplyDecision {
  const normalizedType = input.msgType || "task";
  if (normalizedType !== "reply") return "not-self-reply";
  const selfAliases = new Set<string>([input.alias, ...(input.aliases ?? [])].filter(Boolean));
  if (!selfAliases.has(input.from)) return "not-self-reply";
  return input.hasChannelBridgeConsumer ? "leave-for-channel-bridge" : "ack-self-reply";
}

export function isTaskOrBroadcastInboxType(type: string | null | undefined): boolean {
  const normalized = type || "task";
  return normalized === "task" || normalized === "broadcast";
}

export function isControlInboxType(type: string | null | undefined): boolean {
  return (type || "task") === "control";
}

export function prioritizeExecutableInboxRows<T extends InboxRowLike>(
  primaryRows: readonly T[],
  isolatedTaskRows: readonly T[] = [],
  isSteerMessage?: (row: T) => boolean,
): T[] {
  const seen = new Set<string>();
  const urgent: T[] = [];
  const tasks: T[] = [];
  const nonTasks: T[] = [];

  const pushUnique = (bucket: T[], row: T) => {
    if (!row || typeof row.id !== "string" || !row.id || seen.has(row.id)) return;
    seen.add(row.id);
    bucket.push(row);
  };

  // 1. Control instructions and steer messages always lead.
  for (const row of primaryRows) {
    if (isControlInboxType(row.type) || ((row.type || "task") === "message" && isSteerMessage?.(row))) {
      pushUnique(urgent, row);
    }
  }
  for (const row of isolatedTaskRows) {
    if (isControlInboxType(row.type)) {
      pushUnique(urgent, row);
    }
  }

  // 2. Executable tasks & broadcasts (isolated query preserves Hub human_first +
  //    front_rank + priority + FIFO order across the full inbox without non-task noise).
  for (const row of isolatedTaskRows) {
    if (isTaskOrBroadcastInboxType(row.type)) {
      pushUnique(tasks, row);
    }
  }
  for (const row of primaryRows) {
    if (isTaskOrBroadcastInboxType(row.type)) {
      pushUnique(tasks, row);
    }
  }

  // 3. Remaining non-task rows (reply / message / ack) follow so they still drain & ACK.
  for (const row of primaryRows) {
    pushUnique(nonTasks, row);
  }

  return [...urgent, ...tasks, ...nonTasks];
}

export interface FetchInboxWithTaskIsolationOptions<T extends InboxRowLike> {
  alias: string;
  limit: number;
  fetchPage: FetchInboxPageFn<T>;
  /** Optional already-fetched primary page (avoids re-fetching primary `get_inbox`). */
  primaryPage?: GetInboxPageResult<T> | null;
  /** Optional raw message count returned on the primary page before local filtering. */
  primaryRawCount?: number;
  /** Set false for message-only lanes (e.g. OpenCode copresence informational drain). */
  isolateTasks?: boolean;
  /** Optional predicate identifying urgent client steer messages (`type === "message"`). */
  isSteerMessage?: (row: T) => boolean;
  /** Maximum fallback limit for legacy Hubs that reject or ignore `types`. Default 100. */
  legacyFallbackLimit?: number;
  onWarn?: (message: string) => void;
}

export interface FetchInboxWithTaskIsolationResult<T extends InboxRowLike> {
  rows: T[];
  primaryResult: GetInboxPageResult<T> | null | undefined;
  isolatedTaskFetchUsed: boolean;
  legacyWideFallbackUsed: boolean;
}

/**
 * Fetch the inbox page with client-side task isolation against head-of-line
 * blocking by accumulated `reply` / `message` rows (compatible with both
 * `types`-capable Hubs such as 0.9.17 and older Hubs without `types` support).
 */
export async function fetchInboxWithTaskIsolation<T extends InboxRowLike>(
  opts: FetchInboxWithTaskIsolationOptions<T>,
): Promise<FetchInboxWithTaskIsolationResult<T>> {
  const primaryResult = opts.primaryPage !== undefined
    ? opts.primaryPage
    : await opts.fetchPage({
        alias: opts.alias,
        limit: opts.limit,
        human_first: true,
      });
  const primaryRows = Array.isArray(primaryResult?.messages) ? primaryResult.messages : [];
  const rawCount = typeof opts.primaryRawCount === "number" ? opts.primaryRawCount : primaryRows.length;

  if (opts.isolateTasks === false) {
    return {
      rows: primaryRows,
      primaryResult,
      isolatedTaskFetchUsed: false,
      legacyWideFallbackUsed: false,
    };
  }

  const hasNonTaskRows = primaryRows.some((row) => !isTaskOrBroadcastInboxType(row.type));
  const pageMayBeTruncated =
    rawCount >= opts.limit
    || primaryResult?.has_more === true
    || (typeof primaryResult?.total_pending === "number" && primaryResult.total_pending > rawCount);

  let isolatedTaskRows: T[] = [];
  let isolatedTaskFetchUsed = false;
  let legacyWideFallbackUsed = false;

  if (pageMayBeTruncated && hasNonTaskRows) {
    let needLegacyFallback = false;
    try {
      isolatedTaskFetchUsed = true;
      const taskPage = await opts.fetchPage({
        alias: opts.alias,
        limit: opts.limit,
        human_first: true,
        types: ["task", "broadcast"],
      });
      if (taskPage?.ok === false || !Array.isArray(taskPage?.messages)) {
        needLegacyFallback = true;
      } else {
        // Ultra-legacy Hub that silently ignores `types` returns a full page of non-task rows again.
        const ignoredTypes =
          taskPage.messages.length >= opts.limit
          && taskPage.messages.every((row) => !isTaskOrBroadcastInboxType(row.type));
        if (ignoredTypes) {
          needLegacyFallback = true;
        } else {
          isolatedTaskRows = taskPage.messages.filter(
            (row) => isTaskOrBroadcastInboxType(row.type) || isControlInboxType(row.type),
          );
        }
      }
    } catch (error: any) {
      needLegacyFallback = true;
      opts.onWarn?.(`types-filtered get_inbox failed, falling back to wider scan: ${error?.message || error}`);
    }

    const fallbackLimit = Math.min(100, Math.max(opts.limit, opts.legacyFallbackLimit ?? 100));
    if (needLegacyFallback && fallbackLimit > opts.limit) {
      try {
        legacyWideFallbackUsed = true;
        const widePage = await opts.fetchPage({
          alias: opts.alias,
          limit: fallbackLimit,
          human_first: true,
        });
        if (widePage?.ok !== false && Array.isArray(widePage?.messages)) {
          isolatedTaskRows = widePage.messages.filter(
            (row) => isTaskOrBroadcastInboxType(row.type) || isControlInboxType(row.type),
          );
        }
      } catch (error: any) {
        opts.onWarn?.(`wider fallback get_inbox failed: ${error?.message || error}`);
      }
    }
  }

  return {
    rows: prioritizeExecutableInboxRows(primaryRows, isolatedTaskRows, opts.isSteerMessage),
    primaryResult,
    isolatedTaskFetchUsed,
    legacyWideFallbackUsed,
  };
}
