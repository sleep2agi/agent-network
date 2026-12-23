// get_all_status response cache (perf).
//
// #5366: Previously the cache key included filter_status / filter_server /
// filter_alias and skipped compact=true, causing ~0.8% hit rate when callers
// used distinct filters. Now we cache one deeply-frozen base snapshot per
// unrestricted read scope (10 s TTL + roster-change invalidation) and apply
// filter_alias / filter_status / filter_server / compact in memory.
import { COMPACT_ALIAS_LIMIT, compactStatusText } from "./alias-filter.js";

export const ALL_STATUS_TTL_MS = 10_000;
const MAX_ENTRIES = 256;

export type AllStatusReadScope = { networkId?: string | null; networkIds?: readonly string[] | null; agentRestriction?: unknown; denied?: string };
export type AllStatusSummaryRow = { readonly status: string | null; readonly count: number };
export type AllStatusBaseSnapshot = { readonly sessions: readonly Readonly<Record<string, any>>[]; readonly summary: readonly AllStatusSummaryRow[] };
export type AllStatusFilterInput = { filter_status?: string; filter_server?: string; aliases?: readonly string[]; compact?: boolean };
interface BaseCacheEntry { at: number; snapshot: AllStatusBaseSnapshot; rendered: Map<string, string>; }

const cache = new Map<string, { at: number; text: string }>();
const baseCache = new Map<string, BaseCacheEntry>();

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value) || seen.has(value as object)) return value;
  seen.add(value as object);
  for (const v of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) deepFreeze(v, seen);
  return Object.freeze(value);
}

/** Canonical key for an unrestricted read scope; returns null for restricted/denied scopes (never cached). */
export function allStatusScopeKey(scope: AllStatusReadScope | null | undefined): string | null {
  if (!scope || scope.agentRestriction || scope.denied) return null;
  if (scope.networkId) return JSON.stringify(["nets", [scope.networkId]]);
  if (scope.networkIds == null) return JSON.stringify(["all"]);
  return JSON.stringify(["nets", [...new Set(scope.networkIds)].sort()]);
}

/** Return the cached immutable base snapshot for `scopeKey`, or build, freeze, store and return it. */
export function cachedAllStatusBase(
  scopeKey: string | null,
  build: () => AllStatusBaseSnapshot,
  now: () => number = Date.now,
): { snapshot: AllStatusBaseSnapshot; hit: boolean; entry: BaseCacheEntry | null } {
  if (scopeKey === null) return { snapshot: build(), hit: false, entry: null };
  const t = now();
  const hit = baseCache.get(scopeKey);
  if (hit && t - hit.at < ALL_STATUS_TTL_MS) return { snapshot: hit.snapshot, hit: true, entry: hit };
  const snapshot = deepFreeze(build());
  if (baseCache.size >= MAX_ENTRIES) {
    for (const [k, v] of baseCache) if (t - v.at >= ALL_STATUS_TTL_MS) baseCache.delete(k);
    if (baseCache.size >= MAX_ENTRIES) baseCache.delete(baseCache.keys().next().value!);
  }
  const entry: BaseCacheEntry = { at: t, snapshot, rendered: new Map() };
  baseCache.set(scopeKey, entry);
  return { snapshot, hit: false, entry };
}

/** Filter and project an immutable base snapshot into a fresh JSON response string. */
export function renderAllStatusFromSnapshot(
  cached: { snapshot: AllStatusBaseSnapshot; entry: BaseCacheEntry | null },
  filters: AllStatusFilterInput,
  formatFull: (sessions: readonly Readonly<Record<string, any>>[], summary: readonly AllStatusSummaryRow[], filtered: boolean) => string,
): string {
  const { snapshot, entry } = cached;
  const aliases = filters.aliases ?? [];
  const renderKey = entry ? JSON.stringify([!!filters.compact, filters.filter_status ?? null, filters.filter_server ?? null, aliases]) : null;
  if (renderKey !== null) {
    const prev = entry!.rendered.get(renderKey);
    if (prev !== undefined) return prev;
  }
  const aliasSet = aliases.length > 0 ? new Set(aliases) : null;
  const hasFilter = !!(filters.filter_status || filters.filter_server || aliasSet);
  const matches = (s: Readonly<Record<string, any>>) =>
    (!filters.filter_status || s.status === filters.filter_status) &&
    (!filters.filter_server || s.server === filters.filter_server) &&
    (!aliasSet || aliasSet.has(s.alias));

  let text: string;
  if (filters.compact) {
    const out: Array<Record<string, unknown> & { alias: string }> = [];
    for (const s of snapshot.sessions) {
      if (!matches(s)) continue;
      out.push({
        alias: s.alias, node_id: s.node_id ?? null, network_id: s.network_id ?? null, agent: s.agent ?? null,
        model: s.model ?? null, status: s.status ?? null, last_seen_at: s.last_seen_at ?? null, process_in_flight_count: s.process_in_flight_count ?? null,
      });
      if (out.length > COMPACT_ALIAS_LIMIT) break;
    }
    text = compactStatusText([...aliases], out);
  } else {
    text = formatFull(hasFilter ? snapshot.sessions.filter(matches) : snapshot.sessions, snapshot.summary, hasFilter);
  }
  if (renderKey !== null && entry!.rendered.size < 64) entry!.rendered.set(renderKey, text);
  return text;
}

export function allStatusCacheKey(scope: unknown, filters: unknown): string {
  return JSON.stringify([scope, filters]);
}

/** Return the cached text for `key`, or build, store and return it. */
export function cachedAllStatus(key: string | null, build: () => string, now: () => number = Date.now): { text: string; hit: boolean } {
  if (key === null) return { text: build(), hit: false }; // uncacheable scope
  const t = now();
  const hit = cache.get(key);
  if (hit && t - hit.at < ALL_STATUS_TTL_MS) return { text: hit.text, hit: true };
  const text = build();
  if (cache.size >= MAX_ENTRIES) {
    for (const [k, v] of cache) if (t - v.at >= ALL_STATUS_TTL_MS) cache.delete(k);
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  }
  cache.set(key, { at: t, text });
  return { text, hit: false };
}

/** The roster itself changed (node appeared, returned, or went offline): drop cached snapshots immediately. */
export function invalidateAllStatusCache(): void { cache.clear(); baseCache.clear(); }

const OFFLINE = new Set(["offline", "stale"]);
/** True when a status report adds a session or moves it across the online/offline line. */
export function rosterChanged(priorStatus: string | null | undefined, nextStatus: string): boolean {
  if (priorStatus == null) return true;
  return OFFLINE.has(priorStatus) !== OFFLINE.has(nextStatus);
}

/** Tests only. */
export function clearAllStatusCache(): void { cache.clear(); baseCache.clear(); }
