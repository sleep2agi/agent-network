// #6944 (parent #6926 / #6925, Track 1 PR4) — Slug allocation & lifecycle governance:
// Free 8-char ephemeral slugs (7d inactivity reclaim), Pro 4-30 char fixed slugs
// (30d anti-squatting cooling period), pluggable memory/JSON-file store, and atomic rotate-slug.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  EPHEMERAL_SLUG_RE,
  generateEphemeralSlug,
  validateTunnelSlug,
} from "../../server/src/tunnel-slug.js";

export type RelayTier = "free" | "pro";
export type RelaySlugKind = "ephemeral" | "fixed";
export const EPHEMERAL_INACTIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PRO_COOLING_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
export interface SlugRecord {
  slug: string; tunnelId: string; kind: RelaySlugKind; tier: RelayTier;
  lastActiveAt: number; coolingUntil: number | null; releasedFromTunnelId: string | null;
}
export interface RelayRegistryStore {
  get(slug: string): SlugRecord | undefined; set(record: SlugRecord): void; delete(slug: string): void;
  getByTunnel(tunnelId: string): SlugRecord | undefined; values(): IterableIterator<SlugRecord>;
}

export function createMemoryRegistryStore(): RelayRegistryStore {
  const bySlug = new Map<string, SlugRecord>();
  const byTunnel = new Map<string, string>();
  return {
    get: (slug) => bySlug.get(slug),
    set(rec) {
      const prev = bySlug.get(rec.slug);
      if (prev && prev.tunnelId && byTunnel.get(prev.tunnelId) === rec.slug) byTunnel.delete(prev.tunnelId);
      bySlug.set(rec.slug, { ...rec });
      if (rec.coolingUntil === null && rec.tunnelId) byTunnel.set(rec.tunnelId, rec.slug);
    },
    delete(slug) {
      const prev = bySlug.get(slug);
      if (prev && prev.tunnelId && byTunnel.get(prev.tunnelId) === slug) byTunnel.delete(prev.tunnelId);
      bySlug.delete(slug);
    },
    getByTunnel(tunnelId) {
      const slug = byTunnel.get(tunnelId);
      return slug ? bySlug.get(slug) : undefined;
    },
    values: () => bySlug.values(),
  };
}

function isValidSlugRecord(raw: unknown): raw is SlugRecord {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return typeof r.slug === "string" && r.slug.length > 0
    && typeof r.tunnelId === "string"
    && (r.kind === "ephemeral" || r.kind === "fixed")
    && (r.tier === "free" || r.tier === "pro")
    && typeof r.lastActiveAt === "number" && Number.isFinite(r.lastActiveAt)
    && (r.coolingUntil === null || (typeof r.coolingUntil === "number" && Number.isFinite(r.coolingUntil)))
    && (r.releasedFromTunnelId === null || typeof r.releasedFromTunnelId === "string");
}

export function createJsonFileRegistryStore(filePath: string): RelayRegistryStore {
  const mem = createMemoryRegistryStore();
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { records?: unknown[] };
      if (Array.isArray(parsed?.records)) {
        for (const rec of parsed.records) {
          if (isValidSlugRecord(rec)) mem.set(rec);
        }
      }
    } catch {
      // Corrupt/empty registry file starts clean rather than crashing relay boot.
    }
  }
  let tmpSeq = 0;
  function flush(): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 1, records: Array.from(mem.values()) }), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  }
  return {
    get: (slug) => mem.get(slug),
    set(rec) { mem.set(rec); flush(); },
    delete(slug) { if (mem.get(slug) === undefined) return; mem.delete(slug); flush(); },
    getByTunnel: (tunnelId) => mem.getByTunnel(tunnelId),
    values: () => mem.values(),
  };
}

export interface RelayRegistryOptions { store?: RelayRegistryStore; ephemeralTtlMs?: number; proCoolingMs?: number; enforceProForFixedSlug?: boolean; }
export type SlugAllocateResult =
  | { ok: true; slug: string; kind: RelaySlugKind; tier: RelayTier }
  | { ok: false; error: "invalid_slug" | "reserved_slug" | "slug_in_use" | "slug_in_cooling_period" | "fixed_slug_requires_pro" | "slug_allocation_failed"; cooling_until?: string };

export function createRelayRegistry(opts: RelayRegistryOptions = {}) {
  const store = opts.store ?? createMemoryRegistryStore();
  const ephemeralTtlMs = opts.ephemeralTtlMs ?? EPHEMERAL_INACTIVE_TTL_MS;
  const proCoolingMs = opts.proCoolingMs ?? PRO_COOLING_PERIOD_MS;
  const enforceProForFixed = opts.enforceProForFixedSlug ?? true;

  function sweep(now = Date.now(), isActiveSlug?: (slug: string) => boolean): number {
    let removed = 0;
    for (const rec of Array.from(store.values())) {
      if (rec.coolingUntil !== null) {
        if (now >= rec.coolingUntil) { store.delete(rec.slug); removed++; }
        continue;
      }
      if (rec.kind === "ephemeral" && !isActiveSlug?.(rec.slug) && now - rec.lastActiveAt >= ephemeralTtlMs) {
        store.delete(rec.slug); removed++;
      }
    }
    return removed;
  }

  function releaseRecord(rec: SlugRecord, now: number): void {
    if (rec.kind === "fixed") {
      store.set({
        ...rec, tunnelId: "", lastActiveAt: now,
        coolingUntil: now + proCoolingMs, releasedFromTunnelId: rec.tunnelId || rec.releasedFromTunnelId,
      });
    } else {
      store.delete(rec.slug);
    }
  }

  function allocate(input: {
    tunnelId: string; tier?: RelayTier; requestedSlug?: string;
    isActiveSlug?: (slug: string) => boolean; now?: number;
  }): SlugAllocateResult {
    const now = input.now ?? Date.now();
    const tier: RelayTier = input.tier === "pro" ? "pro" : "free";
    sweep(now, input.isActiveSlug);
    let current = store.getByTunnel(input.tunnelId);

    if (input.requestedSlug !== undefined) {
      const checkKind = tier === "pro" ? "fixed" : "any";
      const chk = validateTunnelSlug(input.requestedSlug, checkKind);
      if (!chk.ok) return chk;
      const slug = chk.slug;
      const existing = store.get(slug);
      if (existing) {
        if (existing.coolingUntil !== null) {
          if (existing.releasedFromTunnelId !== input.tunnelId) {
            return { ok: false, error: "slug_in_cooling_period", cooling_until: new Date(existing.coolingUntil).toISOString() };
          }
          if (existing.kind === "fixed" && tier !== "pro" && enforceProForFixed) {
            return { ok: false, error: "fixed_slug_requires_pro" };
          }
        } else if (existing.tunnelId !== input.tunnelId) {
          return { ok: false, error: "slug_in_use" };
        }
      }
      const isFixedTarget = !EPHEMERAL_SLUG_RE.test(slug) || existing?.kind === "fixed";
      if (tier === "free" && enforceProForFixed && isFixedTarget) {
        if (current && current.kind === "fixed") releaseRecord(current, now);
        return { ok: false, error: "fixed_slug_requires_pro" };
      }
      if (current && current.slug !== slug) releaseRecord(current, now);
      const kind: RelaySlugKind = tier === "pro" || existing?.kind === "fixed" ? "fixed" : "ephemeral";
      store.set({ slug, tunnelId: input.tunnelId, kind, tier, lastActiveAt: now, coolingUntil: null, releasedFromTunnelId: null });
      return { ok: true, slug, kind, tier };
    }

    if (current && current.coolingUntil === null) {
      if (current.kind === "fixed" && tier === "free" && enforceProForFixed) {
        releaseRecord(current, now);
        current = undefined;
      } else {
        store.set({ ...current, tier, lastActiveAt: now });
        return { ok: true, slug: current.slug, kind: current.kind, tier };
      }
    }
    for (let i = 0; i < 16; i++) {
      const candidate = generateEphemeralSlug();
      if (!store.get(candidate) && !input.isActiveSlug?.(candidate)) {
        store.set({ slug: candidate, tunnelId: input.tunnelId, kind: "ephemeral", tier, lastActiveAt: now, coolingUntil: null, releasedFromTunnelId: null });
        return { ok: true, slug: candidate, kind: "ephemeral", tier };
      }
    }
    return { ok: false, error: "slug_allocation_failed" };
  }

  function touch(slug: string, now = Date.now()): void {
    const rec = store.get(slug);
    if (rec && rec.coolingUntil === null) store.set({ ...rec, lastActiveAt: now });
  }

  function downgradeOrRelease(tunnelId: string, now = Date.now()): { releasedSlug: string | null; coolingUntil: string | null } {
    const current = store.getByTunnel(tunnelId);
    if (!current) return { releasedSlug: null, coolingUntil: null };
    releaseRecord(current, now);
    const updated = store.get(current.slug);
    return {
      releasedSlug: current.slug,
      coolingUntil: updated?.coolingUntil ? new Date(updated.coolingUntil).toISOString() : null,
    };
  }

  function rotateSlug(
    tunnelId: string,
    tier: RelayTier = "free",
    now = Date.now(),
    isActiveSlug?: (slug: string) => boolean,
  ): SlugAllocateResult {
    const current = store.getByTunnel(tunnelId);
    if (current) releaseRecord(current, now);
    return allocate({ tunnelId, tier, now, isActiveSlug });
  }

  return {
    allocate, touch, downgradeOrRelease, rotateSlug, sweep,
    getRecord: (slug: string) => store.get(slug),
    getTunnelRecord: (tunnelId: string) => store.getByTunnel(tunnelId),
  };
}

export type RelayRegistry = ReturnType<typeof createRelayRegistry>;
