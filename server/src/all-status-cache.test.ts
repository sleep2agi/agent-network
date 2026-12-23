import { beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ALL_STATUS_TTL_MS,
  allStatusCacheKey,
  allStatusScopeKey,
  cachedAllStatus,
  cachedAllStatusBase,
  clearAllStatusCache,
  invalidateAllStatusCache,
  renderAllStatusFromSnapshot,
  rosterChanged,
  type AllStatusBaseSnapshot,
} from "./all-status-cache";

beforeEach(() => clearAllStatusCache());

test("identical scope+filters within TTL reuse one serialized response", () => {
  let builds = 0, t = 1_000;
  const key = allStatusCacheKey({ networkId: "net_a", networkIds: null }, [null, null, null]);
  const build = () => `v${++builds}`;
  expect(cachedAllStatus(key, build, () => t)).toEqual({ text: "v1", hit: false });
  t += ALL_STATUS_TTL_MS - 1;
  expect(cachedAllStatus(key, build, () => t)).toEqual({ text: "v1", hit: true });
  t += 1;
  expect(cachedAllStatus(key, build, () => t)).toEqual({ text: "v2", hit: false });
});

test("different network, scope or filters never share an entry", () => {
  let n = 0; const build = () => `r${++n}`;
  const a = allStatusCacheKey({ networkId: "net_a", networkIds: null }, [null, null, null]);
  const b = allStatusCacheKey({ networkId: "net_b", networkIds: null }, [null, null, null]);
  const c = allStatusCacheKey({ networkId: "net_a", networkIds: null }, ["idle", null, null]);
  const d = allStatusCacheKey({ networkId: "net_a", networkIds: null }, [null, null, "x,y"]);
  expect(new Set([a, b, c, d]).size).toBe(4);
  expect(new Set([a, b, c, d].map(k => cachedAllStatus(k, build).text)).size).toBe(4);
});

test("null key (restricted member scope) always rebuilds", () => {
  let n = 0; const build = () => `r${++n}`;
  expect(cachedAllStatus(null, build).text).toBe("r1");
  expect(cachedAllStatus(null, build).text).toBe("r2");
});

test("a roster change is visible to the very next call, inside the TTL", () => {
  let n = 0; const build = () => `r${++n}`;
  const key = allStatusCacheKey({ networkId: "net_a", networkIds: null }, [null, null, null]);
  expect(cachedAllStatus(key, build, () => 1_000)).toEqual({ text: "r1", hit: false });
  expect(cachedAllStatus(key, build, () => 1_001)).toEqual({ text: "r1", hit: true });
  invalidateAllStatusCache(); // a node registered
  expect(cachedAllStatus(key, build, () => 1_002)).toEqual({ text: "r2", hit: false });
  expect(cachedAllStatus(key, build, () => 1_003)).toEqual({ text: "r2", hit: true });
});

test("only appearing, returning and leaving count as a roster change — heartbeats do not", () => {
  expect(rosterChanged(undefined, "idle")).toBe(true);      // first report of this session
  expect(rosterChanged(null, "working")).toBe(true);
  expect(rosterChanged("offline", "idle")).toBe(true);      // came back
  expect(rosterChanged("stale", "idle")).toBe(true);
  expect(rosterChanged("idle", "offline")).toBe(true);      // left
  expect(rosterChanged("working", "offline")).toBe(true);
  for (const [a, b] of [["idle", "idle"], ["idle", "working"], ["working", "idle"], ["blocked", "working"], ["offline", "offline"], ["stale", "offline"]]) {
    expect(rosterChanged(a, b)).toBe(false);
  }
});

test("report_status checks for a roster change before it writes the session", () => {
  const tools = readFileSync(join(import.meta.dir, "tools.ts"), "utf8");
  const check = tools.indexOf("if (rosterChanged(db.get<{ status: string | null }>(\"SELECT status FROM sessions WHERE resume_id = ?1\", resume_id)?.status, storedStatus)) invalidateAllStatusCache();");
  const write = tools.indexOf("INSERT INTO sessions (resume_id, alias, tmux_name,");
  expect(check).toBeGreaterThan(0);
  expect(write).toBeGreaterThan(check); // the prior status must be read before the upsert replaces it
});

function sampleSnapshot(networkId = "net_a", count = 12): AllStatusBaseSnapshot {
  const sessions = Array.from({ length: count }, (_, i) => ({
    resume_id: `res_${networkId}_${i}`, alias: `node_${i}`, node_id: `n_${networkId}_${i}`, network_id: networkId,
    server: i % 2 === 0 ? "srv-a" : "srv-b", agent: "agent-node:codex", model: "gpt-5",
    status: i % 3 === 0 ? "working" : "idle", last_seen_at: `2026-12-23 12:00:${String(59 - i).padStart(2, "0")}`,
    process_in_flight_count: i % 3 === 0 ? 1 : 0, output: `payload-${i}`, agy_quota: { pct: 50 + i },
  }));
  const counts = new Map<string, number>();
  for (const s of sessions) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  return { sessions, summary: Array.from(counts, ([status, c]) => ({ status, count: c })) };
}

const fmt = (sessions: any, summary: any, filtered: boolean) => JSON.stringify({
  ok: true, sessions, summary, sessions_returned: sessions.length,
  summary_scope: filtered ? "every session in the read scope — NOT narrowed by the filters applied to `sessions`" : "every session in the read scope",
});

test("#5366 scope keys isolate tenants/permissions and never cache restricted or denied scopes", () => {
  const netA = allStatusScopeKey({ networkId: "net_a", networkIds: null });
  const netB = allStatusScopeKey({ networkId: "net_b", networkIds: null });
  const ab1 = allStatusScopeKey({ networkId: null, networkIds: ["net_a", "net_b"] });
  expect(netA).toBe(allStatusScopeKey({ networkId: null, networkIds: ["net_a"] }));
  expect(ab1).toBe(allStatusScopeKey({ networkId: null, networkIds: ["net_b", "net_a", "net_a"] }));
  expect(new Set([netA, netB, ab1, allStatusScopeKey({ networkId: null, networkIds: [] }), allStatusScopeKey({ networkId: null, networkIds: null })]).size).toBe(5);
  expect(allStatusScopeKey({ networkId: "net_a", networkIds: null, agentRestriction: { userId: "u1", username: "a", networkIds: ["net_a"] } })).toBeNull();
  expect(allStatusScopeKey({ networkId: null, networkIds: [], denied: "access denied" })).toBeNull();
  expect(cachedAllStatusBase(netA, () => sampleSnapshot("net_a", 2)).snapshot.sessions.every((s) => s.network_id === "net_a")).toBe(true);
  expect(cachedAllStatusBase(netB, () => sampleSnapshot("net_b", 2)).snapshot.sessions.every((s) => s.network_id === "net_b")).toBe(true);
});

test("#5366 10 distinct filter_alias calls share 1 base snapshot with exact filter/compact/immutability/invalidation semantics", async () => {
  let builds = 0, fullFormats = 0;
  const now = 5_000, scopeKey = allStatusScopeKey({ networkId: "net_a", networkIds: null });
  const build = () => { builds++; return sampleSnapshot("net_a", 12); };

  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => Promise.resolve().then(() => {
    const cached = cachedAllStatusBase(scopeKey, build, () => now);
    return { hit: cached.hit, body: JSON.parse(renderAllStatusFromSnapshot(cached, { aliases: [`node_${i}`] }, fmt)) };
  })));
  expect(builds).toBe(1);
  expect(results.filter((r) => r.hit).length).toBe(9);
  for (let i = 0; i < 10; i++) {
    expect(results[i].body.sessions.map((s: any) => s.alias)).toEqual([`node_${i}`]);
    expect(results[i].body.sessions_returned).toBe(1);
    expect(results[i].body.summary).toEqual([{ status: "working", count: 4 }, { status: "idle", count: 8 }]);
    expect(results[i].body.summary_scope).toContain("NOT narrowed");
  }

  const cached = cachedAllStatusBase(scopeKey, build, () => now + 1_000);
  expect(cached.hit).toBe(true);
  expect(JSON.parse(renderAllStatusFromSnapshot(cached, { filter_status: "working", filter_server: "srv-a" }, fmt)).sessions.map((s: any) => s.alias)).toEqual(["node_0", "node_6"]);

  const compactRes = JSON.parse(renderAllStatusFromSnapshot(cached, { compact: true, aliases: ["node_1", "node_2", "absent_node"] }, fmt));
  expect(compactRes).toMatchObject({ ok: true, compact: true, sessions_returned: 2, missing_aliases: ["absent_node"] });
  expect(compactRes.sessions.map((s: any) => s.alias)).toEqual(["node_1", "node_2"]);
  expect(Object.keys(compactRes.sessions[0]).sort()).toEqual(["agent", "alias", "last_seen_at", "model", "network_id", "node_id", "process_in_flight_count", "status"]);

  const countFmt = (s: any, sum: any, f: boolean) => { fullFormats++; return fmt(s, sum, f); };
  expect(renderAllStatusFromSnapshot(cached, {}, countFmt)).toBe(renderAllStatusFromSnapshot(cached, {}, countFmt));
  expect(fullFormats).toBe(1);
  expect(() => { (cached.snapshot.sessions[0] as any).status = "mutated"; }).toThrow();
  expect(() => { (cached.snapshot.sessions[0].agy_quota as any).pct = 0; }).toThrow();

  invalidateAllStatusCache();
  expect(cachedAllStatusBase(scopeKey, build, () => now + 1_500).hit).toBe(false);
  expect(cachedAllStatusBase(scopeKey, build, () => now + 1_500 + ALL_STATUS_TTL_MS).hit).toBe(false);
  expect(builds).toBe(3);
});
