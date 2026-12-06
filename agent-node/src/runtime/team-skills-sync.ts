// #5991 — Hub 全网自动同步（team_skills）节点侧执行器。
//
// 职责：
//   1. 启动时与收到 Hub `team_skills_updated` SSE 门铃（带随机防风暴抖动）时，
//      以节点 token 拉取 `GET /api/network/team-skills`；
//   2. 按 `content_hash` 幂等跳过未变化项，变化项经 `installManagedSkill` 校验 sha256 后
//      原子写入 `~/.anet/skills/<slug>`（origin: "team_sync"）并热链入运行时用户技能目录；
//   3. 当 Hub 关闭某 Skill 的全网同步或将其归档时，仅安全清理 `origin: "team_sync"` 的托管目录
//      （绝不误删 `origin: "install"` 或用户手写技能，删除绝不跟随软链）；
//   4. 老 Hub 返回 404/405/501 时静默兼容、不刷报错日志。

import {
  installManagedSkill,
  installTeamSkills,
  isValidManagedSkillSlug,
  listManagedSkills,
  uninstallManagedSkill,
  type SkillContext,
} from "./node-skills";

export interface RemoteTeamSkill {
  skill_id?: string;
  slug: string;
  version?: string;
  content_hash?: string;
  sha256?: string;
  content: string;
}

export type TeamSkillsSyncOutcome =
  | { status: "skipped"; reason: string }
  | { status: "unsupported" }
  | {
      status: "synced";
      revision: string | number | null;
      installed: string[];
      updated: string[];
      unchanged: string[];
      removed: string[];
      warnings: string[];
    }
  | { status: "error"; reason: string };

export interface TeamSkillsSyncOptions {
  hubUrl: string;
  token: string | (() => string);
  runtime: string | null | undefined;
  ctx: SkillContext;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  timeoutMs?: number;
}

type TeamSkillsResponse = {
  ok?: boolean;
  skills?: unknown;
  revision?: string | number | null;
};

export const TEAM_SKILLS_SYNC_TIMEOUT_MS = 8_000;
export const TEAM_SKILLS_JITTER_MIN_MS = 500;
export const TEAM_SKILLS_JITTER_MAX_MS = 8_000;

export async function syncTeamSkillsOnce(opts: TeamSkillsSyncOptions): Promise<TeamSkillsSyncOutcome> {
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? (() => {});
  const hubUrl = (opts.hubUrl || "").trim().replace(/\/+$/, "");
  const token = (typeof opts.token === "function" ? opts.token() : opts.token || "").trim();
  if (!hubUrl || !token) {
    return { status: "skipped", reason: "no_hub_credentials" };
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? TEAM_SKILLS_SYNC_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as any).unref?.();
  let res: Response;
  try {
    res = await doFetch(`${hubUrl}/api/network/team-skills`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
  } catch (err: any) {
    const aborted = controller.signal.aborted;
    warn(`[team-skills] hub ${aborted ? `timed out after ${timeoutMs}ms` : "unreachable"} (${err?.message ?? err}); keeping local skills as-is`);
    return { status: "skipped", reason: aborted ? "hub_timeout" : "hub_unreachable" };
  } finally {
    clearTimeout(timer);
  }

  // 老 Hub 未实现 /api/network/team-skills：静默降级，不刷告警日志。
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    return { status: "unsupported" };
  }
  if (!res.ok) {
    warn(`[team-skills] hub returned HTTP ${res.status}; keeping local skills as-is`);
    return { status: "skipped", reason: `hub_http_${res.status}` };
  }

  const body = (await res.json().catch(() => null)) as TeamSkillsResponse | null;
  if (!body || !Array.isArray(body.skills)) {
    warn("[team-skills] malformed response from Hub; keeping local skills as-is");
    return { status: "error", reason: "malformed_team_skills_response" };
  }

  const installed: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];
  const warnings: string[] = [];
  const desiredSlugs = new Set<string>();

  for (const item of body.skills as RemoteTeamSkill[]) {
    if (!item || typeof item !== "object") {
      warnings.push("skipped malformed team skill entry");
      continue;
    }
    const slug = typeof item.slug === "string" ? item.slug : "";
    if (!isValidManagedSkillSlug(slug)) {
      const msg = `skipped invalid team skill slug: ${String(slug).slice(0, 64)}`;
      warnings.push(msg);
      warn(`[team-skills] ${msg}`);
      continue;
    }
    desiredSlugs.add(slug);
    const contentHash = typeof item.content_hash === "string"
      ? item.content_hash
      : typeof item.sha256 === "string"
        ? item.sha256
        : "";
    try {
      const r = await installManagedSkill(
        {
          skill_id: typeof item.skill_id === "string" ? item.skill_id : "",
          slug,
          version: typeof item.version === "string" ? item.version : undefined,
          content: item.content,
          content_hash: contentHash,
          origin: "team_sync",
        },
        opts.ctx,
        {
          runtime: opts.runtime,
          requireContentHash: true,
          failOnRuntimeConflict: false,
          say: { log, warn },
        },
      );
      if (r.action === "installed") installed.push(slug);
      else if (r.action === "updated") updated.push(slug);
      else unchanged.push(slug);
      for (const w of r.warnings) warnings.push(w);
    } catch (err: any) {
      const msg = `${slug}: ${err?.message || err}`;
      warnings.push(msg);
      warn(`[team-skills] failed to sync ${msg}`);
    }
  }

  // 仅清理 origin === "team_sync" 且已不在全网同步列表中的托管目录；
  // origin === "install" 与用户手写目录绝不动。
  const localManaged = await listManagedSkills(opts.ctx);
  for (const marker of localManaged) {
    if (marker.origin !== "team_sync") continue;
    if (desiredSlugs.has(marker.slug)) continue;
    try {
      const r = await uninstallManagedSkill(marker.slug, opts.ctx, {
        runtime: opts.runtime,
        expectedOrigin: "team_sync",
      });
      if (r.removed) removed.push(marker.slug);
    } catch (err: any) {
      const msg = `remove ${marker.slug}: ${err?.message || err}`;
      warnings.push(msg);
      warn(`[team-skills] failed to clean ${msg}`);
    }
  }

  // 确保运行时目录链接与 ~/.anet/skills 一致（并清理可能残留的失效团队链接）。
  try {
    await installTeamSkills(opts.runtime, opts.ctx, { log, warn });
  } catch (err: any) {
    const msg = `relink: ${err?.message || err}`;
    warnings.push(msg);
    warn(`[team-skills] ${msg}`);
  }

  if (installed.length > 0 || updated.length > 0 || removed.length > 0) {
    log(
      `[team-skills] synced installed=${installed.length} updated=${updated.length} unchanged=${unchanged.length} removed=${removed.length}`,
    );
  }

  const revision = typeof body.revision === "string" || typeof body.revision === "number" ? body.revision : null;
  return { status: "synced", revision, installed, updated, unchanged, removed, warnings };
}

export interface TeamSkillsSyncControllerOptions extends TeamSkillsSyncOptions {
  jitterMinMs?: number;
  jitterMaxMs?: number;
  random?: () => number;
}

export interface TeamSkillsSyncController {
  syncNow(): Promise<TeamSkillsSyncOutcome>;
  triggerWithJitter(reason?: string): void;
  stop(): void;
}

export function createTeamSkillsSyncController(opts: TeamSkillsSyncControllerOptions): TeamSkillsSyncController {
  const jitterMinMs = Math.max(0, opts.jitterMinMs ?? TEAM_SKILLS_JITTER_MIN_MS);
  const jitterMaxMs = Math.max(jitterMinMs, opts.jitterMaxMs ?? TEAM_SKILLS_JITTER_MAX_MS);
  const random = opts.random ?? Math.random;
  let stopped = false;
  let inFlight: Promise<TeamSkillsSyncOutcome> | null = null;
  let rerunQueued = false;
  let jitterTimer: ReturnType<typeof setTimeout> | null = null;

  const runLoop = async (): Promise<TeamSkillsSyncOutcome> => {
    let last: TeamSkillsSyncOutcome = { status: "skipped", reason: "stopped" };
    while (!stopped) {
      rerunQueued = false;
      last = await syncTeamSkillsOnce(opts);
      if (!rerunQueued || stopped) break;
    }
    return last;
  };

  const syncNow = (): Promise<TeamSkillsSyncOutcome> => {
    if (stopped) return Promise.resolve({ status: "skipped", reason: "stopped" });
    if (jitterTimer) {
      clearTimeout(jitterTimer);
      jitterTimer = null;
    }
    if (inFlight) {
      rerunQueued = true;
      return inFlight;
    }
    inFlight = runLoop().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const triggerWithJitter = (reason?: string): void => {
    if (stopped) return;
    if (inFlight) {
      rerunQueued = true;
      return;
    }
    if (jitterTimer) return; // 已在抖动窗口内排期，合并同窗口内的多次门铃
    const span = jitterMaxMs - jitterMinMs;
    const delayMs = jitterMinMs + (span > 0 ? Math.floor(random() * span) : 0);
    opts.log?.(`[team-skills] sync scheduled in ${delayMs}ms${reason ? ` (${reason})` : ""}`);
    jitterTimer = setTimeout(() => {
      jitterTimer = null;
      if (stopped) return;
      void syncNow().catch((err: any) => {
        opts.warn?.(`[team-skills] sync failed: ${err?.message || err}`);
      });
    }, delayMs);
    (jitterTimer as any).unref?.();
  };

  const stop = (): void => {
    stopped = true;
    rerunQueued = false;
    if (jitterTimer) {
      clearTimeout(jitterTimer);
      jitterTimer = null;
    }
  };

  return { syncNow, triggerWithJitter, stop };
}
