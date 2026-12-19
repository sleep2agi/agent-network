// Parse the `filter_alias` argument of `get_all_status` into an exact-match
// IN list.
//
// Why this exists at all: on a 222-session hub the unfiltered response is about
// 259 KB — past what an MCP client accepts in one result. A caller who wanted
// the status of three specific nodes could not get it from the tool, and had to
// go around it to the REST API. The filter is the fix; this module is the part
// of it worth pinning, because the interesting behaviour is what happens to the
// inputs that are not a clean alias.
//
// Blank entries are DROPPED rather than matched. A trailing comma would
// otherwise produce `alias = ''`, which matches no row — and "no rows" reads
// exactly like "those nodes do not exist". The failure and the true answer
// would be indistinguishable to the caller, which is the thing to avoid.

export interface AliasFilter {
  /** Exact aliases to match. Empty means "no alias filtering". */
  aliases: string[];
  /** SQL fragment to append, or "" when there is nothing to filter on. */
  sql: string;
}

export function parseAliasFilter(raw: string | undefined | null): AliasFilter {
  const aliases = (raw ?? "")
    .split(",")
    .map(a => a.trim())
    .filter(Boolean);
  return {
    aliases,
    sql: aliases.length > 0 ? ` AND alias IN (${aliases.map(() => "?").join(",")})` : "",
  };
}

/**
 * The same `alias IN (…)` clause with numbered placeholders, starting after `paramsSoFar` already-bound
 * parameters. Use it when the query already carries numbered `?N` placeholders: the PG adapter numbers a bare
 * `?` from $1 again, so mixing the two binds the aliases to the wrong slots (SQLite happens to number them right).
 */
export function numberedAliasInClause(aliases: string[], paramsSoFar: number): string {
  if (aliases.length === 0) return "";
  return ` AND alias IN (${aliases.map((_, i) => `?${paramsSoFar + i + 1}`).join(",")})`;
}

export const COMPACT_ALIAS_LIMIT = 10;

// Derive misses from the scoped rows only. A name outside the caller's
// visibility and a nonexistent name must be indistinguishable.
export function compactStatusText(aliases: string[], sessions: { alias: string }[]): string {
  const narrow = JSON.stringify({ ok: false, error: "compact_result_too_large", hint: "Specify network_id or fewer aliases." });
  if (sessions.length > COMPACT_ALIAS_LIMIT) return narrow;
  const found = new Set(sessions.map(s => s.alias));
  const text = JSON.stringify({
    ok: true, compact: true, sessions, sessions_returned: sessions.length,
    missing_aliases: aliases.filter(alias => !found.has(alias)),
  });
  return Buffer.byteLength(text, "utf8") > 8192 ? narrow : text;
}
