// 人类成员「近期目标与 OKR」（#6768 / 父卡 #6767）：
//
// 独立表 network_member_goals（零 ALTER TABLE 风险，不动 users / network_members 与既有 /me /members 键集）：
//   - 按 (network_id, user_id) 隔离存储：period（≤ 32 码点）、goal（≤ 200 码点）、okrs_json（≤ 8 条，每条 text ≤ 200 码点，progress 为 null 或 0..100 整数）
//   - SQLite + PostgreSQL 原生双兼容（仅用标准占位符、ON CONFLICT 与 datetime('now')）
//   - 成员移出网络或网络删除时联动清理对应目标行。

import { db } from "./db.js";

export const MEMBER_GOAL_PERIOD_MAX_LEN = 32;
export const MEMBER_GOAL_MAX_LEN = 200;
export const MEMBER_OKR_MAX_ITEMS = 8;
export const MEMBER_OKR_TEXT_MAX_LEN = 200;

export const MEMBER_GOALS_SQL = {
  createTable: `
  CREATE TABLE IF NOT EXISTS network_member_goals (
    network_id TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    period     TEXT,
    goal       TEXT,
    okrs_json  TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, user_id)
  );`,
  selectAllForNetwork:
    "SELECT user_id, period, goal, okrs_json, updated_by, updated_at FROM network_member_goals WHERE network_id = ?1 ORDER BY user_id ASC",
  selectOne:
    "SELECT user_id, period, goal, okrs_json, updated_by, updated_at FROM network_member_goals WHERE network_id = ?1 AND user_id = ?2",
  upsert:
    `INSERT INTO network_member_goals (network_id, user_id, period, goal, okrs_json, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, datetime('now'))
     ON CONFLICT(network_id, user_id) DO UPDATE SET
       period = excluded.period,
       goal = excluded.goal,
       okrs_json = excluded.okrs_json,
       updated_by = excluded.updated_by,
       updated_at = datetime('now')`,
  deleteOne:
    "DELETE FROM network_member_goals WHERE network_id = ?1 AND user_id = ?2",
  deleteForNetwork:
    "DELETE FROM network_member_goals WHERE network_id = ?1",
} as const;

db.exec(MEMBER_GOALS_SQL.createTable);

type MemberGoalRow = {
  user_id: string;
  period: string | null;
  goal: string | null;
  okrs_json: string;
  updated_by: string | null;
  updated_at: string;
};

type NetworkMemberRow = {
  user_id: string;
  department_id: string | null;
};

export type MemberOkrItem = {
  id: string;
  text: string;
  progress: number | null;
};

export type MemberGoalEntry = {
  user_id: string;
  period: string | null;
  goal: string | null;
  okrs: MemberOkrItem[];
  updated_at: string | null;
  viewer_can: { edit: boolean };
};

export type MemberGoalDetail = {
  ok: true;
  network_id: string;
} & MemberGoalEntry;

export type MemberGoalOwnerSummary = {
  user_id: string;
  period: string | null;
  goal: string | null;
  okrs: MemberOkrItem[];
};

export type MemberGoalViewerPerms = {
  selfUserId: string | null;
  canManageAll: boolean;
  managedDeptIds: ReadonlySet<string>;
};

export type MemberGoalFail = { ok: false; status: number; error: string };

const fail = (status: number, error: string): MemberGoalFail => ({ ok: false, status, error });

function parseOkrsJson(raw: unknown): MemberOkrItem[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: MemberOkrItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `kr_${out.length + 1}`;
      const text = typeof obj.text === "string" ? obj.text.trim() : "";
      if (!text) continue;
      const progress = typeof obj.progress === "number" && Number.isInteger(obj.progress) && obj.progress >= 0 && obj.progress <= 100
        ? obj.progress
        : null;
      out.push({ id, text, progress });
    }
    return out;
  } catch {
    return [];
  }
}

function canEditTarget(
  perms: MemberGoalViewerPerms,
  targetUserId: string,
  targetDepartmentId: string | null,
): boolean {
  if (!perms.selfUserId) return false;
  if (targetUserId === perms.selfUserId) return true;
  if (perms.canManageAll) return true;
  return targetDepartmentId !== null && perms.managedDeptIds.has(targetDepartmentId);
}

function memberRowOf(networkId: string, userId: string): NetworkMemberRow | null {
  return db.get<NetworkMemberRow>(
    "SELECT user_id, department_id FROM network_members WHERE network_id = ?1 AND user_id = ?2",
    networkId,
    userId,
  ) ?? null;
}

function toEntry(
  userId: string,
  row: MemberGoalRow | undefined,
  canEdit: boolean,
): MemberGoalEntry {
  return {
    user_id: userId,
    period: row?.period ?? null,
    goal: row?.goal ?? null,
    okrs: row ? parseOkrsJson(row.okrs_json) : [],
    updated_at: row?.updated_at ?? null,
    viewer_can: { edit: canEdit },
  };
}

/** 列表：返回本网已填写目标的成员与当前人类调用者条目，并准确计算 viewer_can.edit。 */
export function listMemberGoals(
  networkId: string,
  perms: MemberGoalViewerPerms,
): {
  ok: true;
  network_id: string;
  self_user_id: string | null;
  self_can_edit: boolean;
  items: Record<string, MemberGoalEntry>;
} {
  const members = db.all<NetworkMemberRow>(
    "SELECT user_id, department_id FROM network_members WHERE network_id = ?1",
    networkId,
  );
  const deptByUser = new Map(members.map((m) => [m.user_id, m.department_id ?? null]));
  const rows = db.all<MemberGoalRow>(MEMBER_GOALS_SQL.selectAllForNetwork, networkId);
  const items: Record<string, MemberGoalEntry> = {};

  for (const row of rows) {
    if (!deptByUser.has(row.user_id)) continue;
    const deptId = deptByUser.get(row.user_id) ?? null;
    items[row.user_id] = toEntry(row.user_id, row, canEditTarget(perms, row.user_id, deptId));
  }

  const selfIsMember = perms.selfUserId !== null && deptByUser.has(perms.selfUserId);
  if (selfIsMember && perms.selfUserId && !items[perms.selfUserId]) {
    items[perms.selfUserId] = toEntry(perms.selfUserId, undefined, true);
  }

  return {
    ok: true,
    network_id: networkId,
    self_user_id: perms.selfUserId,
    self_can_edit: selfIsMember,
    items,
  };
}

/** 单查本网指定成员的近期目标与 OKR；非本网成员返回 404 member_not_found。 */
export function getMemberGoal(
  networkId: string,
  targetUserId: string,
  perms: MemberGoalViewerPerms,
): MemberGoalDetail | MemberGoalFail {
  const member = memberRowOf(networkId, targetUserId);
  if (!member) return fail(404, "member_not_found");
  const row = db.get<MemberGoalRow>(MEMBER_GOALS_SQL.selectOne, networkId, targetUserId);
  return {
    ok: true,
    network_id: networkId,
    ...toEntry(targetUserId, row, canEditTarget(perms, targetUserId, member.department_id ?? null)),
  };
}

/** 写入/更新成员近期目标与 OKR；省略字段保留原值，最终 goal 与 okrs 均为空时清理行。 */
export function putMemberGoal(
  networkId: string,
  targetUserId: string,
  actorUserId: string,
  body: Record<string, unknown>,
  perms: MemberGoalViewerPerms,
): MemberGoalDetail | MemberGoalFail {
  const member = memberRowOf(networkId, targetUserId);
  if (!member) return fail(404, "member_not_found");
  if (!canEditTarget(perms, targetUserId, member.department_id ?? null)) {
    return fail(403, "member_goal_forbidden");
  }

  const existing = db.get<MemberGoalRow>(MEMBER_GOALS_SQL.selectOne, networkId, targetUserId);

  let nextPeriod: string | null = existing?.period ?? null;
  if (Object.prototype.hasOwnProperty.call(body, "period") && body.period !== undefined) {
    if (body.period === null) {
      nextPeriod = null;
    } else if (typeof body.period === "string") {
      const trimmed = body.period.trim();
      if (trimmed.length === 0) {
        nextPeriod = null;
      } else if ([...trimmed].length > MEMBER_GOAL_PERIOD_MAX_LEN) {
        return fail(400, "period_too_long");
      } else {
        nextPeriod = trimmed;
      }
    } else {
      return fail(400, "invalid_period");
    }
  }

  let nextGoal: string | null = existing?.goal ?? null;
  if (Object.prototype.hasOwnProperty.call(body, "goal") && body.goal !== undefined) {
    if (body.goal === null) {
      nextGoal = null;
    } else if (typeof body.goal === "string") {
      const trimmed = body.goal.trim();
      if (trimmed.length === 0) {
        nextGoal = null;
      } else if ([...trimmed].length > MEMBER_GOAL_MAX_LEN) {
        return fail(400, "goal_too_long");
      } else {
        nextGoal = trimmed;
      }
    } else {
      return fail(400, "invalid_goal");
    }
  }

  let nextOkrs: MemberOkrItem[] = existing ? parseOkrsJson(existing.okrs_json) : [];
  if (Object.prototype.hasOwnProperty.call(body, "okrs") && body.okrs !== undefined) {
    if (body.okrs === null) {
      nextOkrs = [];
    } else if (!Array.isArray(body.okrs)) {
      return fail(400, "invalid_okrs");
    } else {
      const normalized: MemberOkrItem[] = [];
      const usedIds = new Set<string>();
      for (const rawItem of body.okrs) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return fail(400, "invalid_okrs");
        }
        const obj = rawItem as Record<string, unknown>;
        if (typeof obj.text !== "string") {
          return fail(400, "invalid_okrs");
        }
        const text = obj.text.trim();
        if (text.length === 0) continue; // 过滤纯空白条目
        if (normalized.length >= MEMBER_OKR_MAX_ITEMS) {
          return fail(400, "too_many_okrs");
        }
        if ([...text].length > MEMBER_OKR_TEXT_MAX_LEN) {
          return fail(400, "okr_text_too_long");
        }
        let progress: number | null = null;
        if (obj.progress !== undefined && obj.progress !== null) {
          if (typeof obj.progress !== "number" || !Number.isInteger(obj.progress) || obj.progress < 0 || obj.progress > 100) {
            return fail(400, "invalid_okr_progress");
          }
          progress = obj.progress;
        }
        let id = "";
        if (typeof obj.id === "string" && obj.id.trim().length > 0) {
          id = obj.id.trim().slice(0, 40);
        }
        if (!id || usedIds.has(id)) {
          let seq = normalized.length + 1;
          while (usedIds.has(`kr_${seq}`)) seq += 1;
          id = `kr_${seq}`;
        }
        usedIds.add(id);
        normalized.push({ id, text, progress });
      }
      nextOkrs = normalized;
    }
  }

  if (nextGoal === null && nextOkrs.length === 0) {
    db.run(MEMBER_GOALS_SQL.deleteOne, [networkId, targetUserId]);
  } else {
    db.run(MEMBER_GOALS_SQL.upsert, [
      networkId,
      targetUserId,
      nextPeriod,
      nextGoal,
      JSON.stringify(nextOkrs),
      actorUserId,
    ]);
  }

  return getMemberGoal(networkId, targetUserId, perms);
}

/** Agent `org_whoami` 透出：节点归属人类主人（仍属本网络且设置了目标/OKR）的近期目标与 OKR。 */
export function getNodeOwnerGoals(networkId: string, nodeId: string): MemberGoalOwnerSummary | null {
  const nodeRow = db.get<{ owner_user_id: string | null }>(
    "SELECT owner_user_id FROM nodes WHERE network_id = ?1 AND node_id = ?2",
    networkId,
    nodeId,
  );
  const ownerUserId = nodeRow?.owner_user_id?.trim() || null;
  if (!ownerUserId) return null;
  if (!memberRowOf(networkId, ownerUserId)) return null;
  const row = db.get<MemberGoalRow>(MEMBER_GOALS_SQL.selectOne, networkId, ownerUserId);
  if (!row) return null;
  const okrs = parseOkrsJson(row.okrs_json);
  const goal = row.goal ?? null;
  if (goal === null && okrs.length === 0) return null;
  return {
    user_id: ownerUserId,
    period: row.period ?? null,
    goal,
    okrs,
  };
}

/** 移出网络成员时联动清理其在该网络的个人目标记录。 */
export function deleteMemberGoal(networkId: string, userId: string): void {
  db.run(MEMBER_GOALS_SQL.deleteOne, [networkId, userId]);
}

/** 删除网络时联动清理整网个人目标记录。 */
export function deleteMemberGoalsForNetwork(networkId: string): void {
  db.run(MEMBER_GOALS_SQL.deleteForNetwork, [networkId]);
}
