// 组织与部门「近期大目标」（#6762 / 父卡 #6761）：
//
// 独立表 network_org_goals（零 ALTER TABLE 风险，不动 network_departments 与 listDepartments 键集）：
//   - scope_id = '__root__' 存全网根组织目标（REST / MCP 对外统一暴露为 "root"）
//   - scope_id = <department_id> 存对应部门目标（删部门或删网络时联动清理）
//   - SQLite + PostgreSQL 原生双兼容（所有 SQL 仅用标准占位符、ON CONFLICT 与 datetime('now')）。

import { db } from "./db.js";
import { redactTokens } from "./redact-tokens.js";

export const ROOT_SCOPE_ID = "root";
export const ROOT_STORAGE_SCOPE_ID = "__root__";
export const ORG_GOAL_MAX_LEN = 200;
export const ORG_DOC_MAX_LEN = 20_000;

export const ORG_GOALS_SQL = {
  createAudit: `CREATE TABLE IF NOT EXISTS network_org_goals_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    network_id TEXT NOT NULL REFERENCES networks(network_id) ON DELETE CASCADE,
    scope_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('create','update','clear')),
    actor_user_id TEXT NOT NULL,
    before_goal TEXT, after_goal TEXT,
    before_doc_len INTEGER NOT NULL, after_doc_len INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  auditIndex: `CREATE INDEX IF NOT EXISTS idx_org_goals_audit_scope
    ON network_org_goals_audit(network_id, scope_id, created_at DESC, id DESC)`,
  lockNetworkPg: "SELECT network_id FROM networks WHERE network_id = ?1 FOR UPDATE",
  insertAudit: `INSERT INTO network_org_goals_audit
    (network_id, scope_id, action, actor_user_id, before_goal, after_goal, before_doc_len, after_doc_len)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  history: `SELECT id, network_id, scope_id, action, actor_user_id, before_goal, after_goal,
                   before_doc_len, after_doc_len, created_at FROM network_org_goals_audit
    WHERE network_id = ?1 AND scope_id = ?2 ORDER BY created_at DESC, id DESC LIMIT ?3 OFFSET ?4`,
  deleteAudit: "DELETE FROM network_org_goals_audit WHERE network_id = ?1",
  createTable: `
  CREATE TABLE IF NOT EXISTS network_org_goals (
    network_id TEXT NOT NULL,
    scope_id   TEXT NOT NULL,
    goal       TEXT,
    doc        TEXT,
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, scope_id)
  );`,
  selectAllForNetwork:
    "SELECT scope_id, goal, doc, updated_by, updated_at FROM network_org_goals WHERE network_id = ?1",
  selectOne:
    "SELECT scope_id, goal, doc, updated_by, updated_at FROM network_org_goals WHERE network_id = ?1 AND scope_id = ?2",
  upsert:
    `INSERT INTO network_org_goals (network_id, scope_id, goal, doc, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))
     ON CONFLICT(network_id, scope_id) DO UPDATE SET
       goal = excluded.goal,
       doc = excluded.doc,
       updated_by = excluded.updated_by,
       updated_at = datetime('now')`,
  deleteOne:
    "DELETE FROM network_org_goals WHERE network_id = ?1 AND scope_id = ?2",
  deleteForNetwork:
    "DELETE FROM network_org_goals WHERE network_id = ?1",
  selectTeamGoalsOverview:
    `SELECT d.department_id, d.name, d.parent_id, g.goal, g.doc, g.updated_at
       FROM network_departments d
       JOIN network_org_goals g
         ON g.network_id = d.network_id AND g.scope_id = d.department_id
      WHERE d.network_id = ?1
        AND ((g.goal IS NOT NULL AND g.goal != '') OR (g.doc IS NOT NULL AND g.doc != ''))
      ORDER BY d.name ASC, d.department_id ASC
      LIMIT ?2`,
} as const;

db.exec(ORG_GOALS_SQL.createTable);
db.exec(ORG_GOALS_SQL.createAudit);
db.exec(ORG_GOALS_SQL.auditIndex);

type GoalRow = {
  scope_id: string;
  goal: string | null;
  doc: string | null;
  updated_by: string | null;
  updated_at: string;
};

type DeptMetaRow = {
  department_id: string;
  name: string;
  parent_id: string | null;
};

export type OrgGoalViewerPerms = {
  canEditRoot: boolean;
  canEditDept: (departmentId: string) => boolean;
};

export type OrgGoalSummary = {
  scope_id: string;
  goal: string | null;
  has_doc: boolean;
  updated_at: string | null;
  viewer_can: { edit: boolean };
};

export type OrgGoalAncestor = {
  scope_id: string;
  name: string;
  goal: string | null;
  has_doc: boolean;
};

export type OrgGoalDetail = {
  ok: true;
  network_id: string;
  scope_id: string;
  goal: string | null;
  doc: string | null;
  has_doc: boolean;
  updated_at: string | null;
  ancestors: OrgGoalAncestor[];
  viewer_can: { edit: boolean };
};

export type OrgWhoamiGoals = {
  root_goal: string | null;
  department_goal: string | null;
  ancestors: Array<{ scope_id: string; name: string; goal: string }>;
};

export type TeamGoalOverview = {
  scope_id: string;
  name: string;
  parent_id: string | null;
  goal: string | null;
  has_doc: boolean;
  updated_at: string;
};

export type OrgGoalFail = { ok: false; status: number; error: string };

const fail = (status: number, error: string): OrgGoalFail => ({ ok: false, status, error });

function toStorageScopeId(scopeId: string): string {
  return scopeId === ROOT_SCOPE_ID ? ROOT_STORAGE_SCOPE_ID : scopeId;
}

function networkNameOf(networkId: string): string {
  return db.get<{ network_name: string }>(
    "SELECT network_name FROM networks WHERE network_id = ?1",
    networkId,
  )?.network_name ?? networkId;
}

function departmentRowsOf(networkId: string): DeptMetaRow[] {
  return db.all<DeptMetaRow>(
    "SELECT department_id, name, parent_id FROM network_departments WHERE network_id = ?1 ORDER BY sort, created_at, department_id",
    networkId,
  );
}

function goalMapOf(networkId: string): Map<string, GoalRow> {
  const rows = db.all<GoalRow>(ORG_GOALS_SQL.selectAllForNetwork, networkId);
  return new Map(rows.map((r) => [r.scope_id, r]));
}

function hasDoc(row: GoalRow | undefined): boolean {
  return typeof row?.doc === "string" && row.doc.length > 0;
}

function buildAncestors(
  networkId: string,
  scopeId: string,
  deptById: Map<string, DeptMetaRow>,
  goals: Map<string, GoalRow>,
): OrgGoalAncestor[] {
  if (scopeId === ROOT_SCOPE_ID) return [];
  const chain: DeptMetaRow[] = [];
  const seen = new Set<string>([scopeId]);
  let cur = deptById.get(scopeId)?.parent_id ?? null;
  while (cur && !seen.has(cur)) {
    const parent = deptById.get(cur);
    if (!parent) break;
    seen.add(cur);
    chain.push(parent);
    cur = parent.parent_id;
  }
  chain.reverse();
  const rootRow = goals.get(ROOT_STORAGE_SCOPE_ID);
  const out: OrgGoalAncestor[] = [{
    scope_id: ROOT_SCOPE_ID,
    name: networkNameOf(networkId),
    goal: rootRow?.goal ?? null,
    has_doc: hasDoc(rootRow),
  }];
  for (const d of chain) {
    const row = goals.get(d.department_id);
    out.push({
      scope_id: d.department_id,
      name: d.name,
      goal: row?.goal ?? null,
      has_doc: hasDoc(row),
    });
  }
  return out;
}

/** 列表摘要：全网根组织 + 本网每个现存部门（不含长 doc 正文）。 */
export function listOrgGoals(networkId: string, perms: OrgGoalViewerPerms): {
  ok: true;
  network_id: string;
  root: OrgGoalSummary;
  departments: Record<string, OrgGoalSummary>;
} {
  const depts = departmentRowsOf(networkId);
  const goals = goalMapOf(networkId);
  const rootRow = goals.get(ROOT_STORAGE_SCOPE_ID);
  const root: OrgGoalSummary = {
    scope_id: ROOT_SCOPE_ID,
    goal: rootRow?.goal ?? null,
    has_doc: hasDoc(rootRow),
    updated_at: rootRow?.updated_at ?? null,
    viewer_can: { edit: perms.canEditRoot },
  };
  const departments: Record<string, OrgGoalSummary> = {};
  for (const d of depts) {
    const row = goals.get(d.department_id);
    departments[d.department_id] = {
      scope_id: d.department_id,
      goal: row?.goal ?? null,
      has_doc: hasDoc(row),
      updated_at: row?.updated_at ?? null,
      viewer_can: { edit: perms.canEditDept(d.department_id) },
    };
  }
  return { ok: true, network_id: networkId, root, departments };
}

/** 单查详情：返回目标、Markdown 详情正文与上级继承链（root → 顶层父部门 → 直接父部门）。 */
export function getOrgGoal(
  networkId: string,
  scopeId: string,
  perms: OrgGoalViewerPerms,
): OrgGoalDetail | OrgGoalFail {
  const isRoot = scopeId === ROOT_SCOPE_ID;
  const depts = departmentRowsOf(networkId);
  const deptById = new Map(depts.map((d) => [d.department_id, d]));
  if (!isRoot && !deptById.has(scopeId)) return fail(404, "department_not_found");
  const goals = goalMapOf(networkId);
  const row = goals.get(toStorageScopeId(scopeId));
  return {
    ok: true,
    network_id: networkId,
    scope_id: scopeId,
    goal: row?.goal ?? null,
    doc: row?.doc ?? null,
    has_doc: hasDoc(row),
    updated_at: row?.updated_at ?? null,
    ancestors: buildAncestors(networkId, scopeId, deptById, goals),
    viewer_can: { edit: isRoot ? perms.canEditRoot : perms.canEditDept(scopeId) },
  };
}

// History uses public scope IDs. Retain a deleted department's audit until
// network deletion, but only expose history while the scope still exists.
export function orgGoalHistory(networkId: string, scopeId: string, query: URLSearchParams) {
  if (scopeId !== ROOT_SCOPE_ID && !departmentRowsOf(networkId).some(d => d.department_id === scopeId)) {
    return fail(404, "department_not_found");
  }
  const requested = Number(query.get("limit"));
  const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 50) : 20;
  const start = Number(query.get("offset"));
  const offset = Number.isSafeInteger(start) && start > 0 ? start : 0;
  const rows = db.all<{ id: number; before_doc_len: number; after_doc_len: number }>(
    ORG_GOALS_SQL.history, networkId, scopeId, limit + 1, offset,
  );
  return { ok: true as const, network_id: networkId, scope_id: scopeId, limit, offset,
    history: rows.slice(0, limit).map(row => ({ ...row, id: String(row.id),
      before_doc_len: Number(row.before_doc_len), after_doc_len: Number(row.after_doc_len) })),
    next_offset: rows.length > limit ? offset + limit : null };
}

/** 写入/更新目标与详情文档；省略的字段保留原值，两者均置空时删除该行。 */
export function putOrgGoal(
  networkId: string,
  scopeId: string,
  actorUserId: string,
  body: Record<string, unknown>,
  perms: OrgGoalViewerPerms,
  onChanged?: () => void,
): OrgGoalDetail | OrgGoalFail {
  return db.transaction(() => {
    // Serialize even concurrent first writes, when there is no goal row to lock.
    if (db.dialect === "postgres" && !db.get(ORG_GOALS_SQL.lockNetworkPg, networkId)) {
      return fail(404, "network_not_found");
    }
    return applyOrgGoal(networkId, scopeId, actorUserId, body, perms, onChanged);
  });
}

function applyOrgGoal(
  networkId: string, scopeId: string, actorUserId: string, body: Record<string, unknown>,
  perms: OrgGoalViewerPerms, markChanged?: () => void,
): OrgGoalDetail | OrgGoalFail {
  const isRoot = scopeId === ROOT_SCOPE_ID;
  const depts = departmentRowsOf(networkId);
  const deptById = new Map(depts.map((d) => [d.department_id, d]));
  if (!isRoot && !deptById.has(scopeId)) return fail(404, "department_not_found");
  if (isRoot) {
    if (!perms.canEditRoot) return fail(403, "owner/admin required");
  } else if (!perms.canEditDept(scopeId)) {
    return fail(403, "department_scope_denied");
  }

  const storageScopeId = toStorageScopeId(scopeId);
  const existing = db.get<GoalRow>(ORG_GOALS_SQL.selectOne, networkId, storageScopeId);

  let nextGoal: string | null = existing?.goal ?? null;
  if (Object.prototype.hasOwnProperty.call(body, "goal") && body.goal !== undefined) {
    if (body.goal === null) {
      nextGoal = null;
    } else if (typeof body.goal === "string") {
      const trimmed = body.goal.trim();
      if (trimmed.length === 0) {
        nextGoal = null;
      } else if ([...trimmed].length > ORG_GOAL_MAX_LEN) {
        return fail(400, "goal_too_long");
      } else {
        nextGoal = trimmed;
      }
    } else {
      return fail(400, "invalid_goal");
    }
  }

  let nextDoc: string | null = existing?.doc ?? null;
  if (Object.prototype.hasOwnProperty.call(body, "doc") && body.doc !== undefined) {
    if (body.doc === null) {
      nextDoc = null;
    } else if (typeof body.doc === "string") {
      if (body.doc.trim().length === 0) {
        nextDoc = null;
      } else if ([...body.doc].length > ORG_DOC_MAX_LEN) {
        return fail(400, "doc_too_long");
      } else {
        nextDoc = body.doc;
      }
    } else {
      return fail(400, "invalid_doc");
    }
  }

  const beforeGoal = existing?.goal ?? null;
  const beforeDoc = existing?.doc ?? null;
  if (beforeGoal === nextGoal && beforeDoc === nextDoc) return getOrgGoal(networkId, scopeId, perms);
  const clear = nextGoal === null && nextDoc === null;
  if (clear) {
    db.run(ORG_GOALS_SQL.deleteOne, [networkId, storageScopeId]);
  } else {
    db.run(ORG_GOALS_SQL.upsert, [networkId, storageScopeId, nextGoal, nextDoc, actorUserId]);
  }
  db.run(ORG_GOALS_SQL.insertAudit, [networkId, scopeId, clear ? "clear" : existing ? "update" : "create",
    actorUserId, redactTokens(beforeGoal), redactTokens(nextGoal),
    [...(beforeDoc ?? "")].length, [...(nextDoc ?? "")].length]);
  markChanged?.();

  return getOrgGoal(networkId, scopeId, perms);
}

/** Agent `org_whoami` 透出：按节点显式所属部门（nodes.department_id）拼接根组织与上级部门目标链。 */
export function getNodeOrgGoals(networkId: string, nodeId: string): OrgWhoamiGoals {
  const goals = goalMapOf(networkId);
  const rootGoal = goals.get(ROOT_STORAGE_SCOPE_ID)?.goal ?? null;
  const nodeRow = db.get<{ department_id: string | null }>(
    "SELECT department_id FROM nodes WHERE network_id = ?1 AND node_id = ?2",
    networkId,
    nodeId,
  );
  const deptId = nodeRow?.department_id?.trim() || null;
  if (!deptId) {
    const ancestors = rootGoal !== null
      ? [{ scope_id: ROOT_SCOPE_ID, name: networkNameOf(networkId), goal: rootGoal }]
      : [];
    return { root_goal: rootGoal, department_goal: null, ancestors };
  }

  const depts = departmentRowsOf(networkId);
  const deptById = new Map(depts.map((d) => [d.department_id, d]));
  if (!deptById.has(deptId)) {
    const ancestors = rootGoal !== null
      ? [{ scope_id: ROOT_SCOPE_ID, name: networkNameOf(networkId), goal: rootGoal }]
      : [];
    return { root_goal: rootGoal, department_goal: null, ancestors };
  }

  const departmentGoal = goals.get(deptId)?.goal ?? null;
  const ancestors = buildAncestors(networkId, deptId, deptById, goals)
    .filter((a): a is OrgGoalAncestor & { goal: string } => a.goal !== null)
    .map(({ scope_id, name, goal }) => ({ scope_id, name, goal }));
  return { root_goal: rootGoal, department_goal: departmentGoal, ancestors };
}

/** Agent `org_whoami` 全景透出：本网络所有已设置近期大目标或文档的部门摘要（按名/id 稳定排序，上限 100 条）。 */
export function listTeamGoalsForWhoami(networkId: string, limit = 100): TeamGoalOverview[] {
  const rows = db.all<{
    department_id: string;
    name: string;
    parent_id: string | null;
    goal: string | null;
    doc: string | null;
    updated_at: string;
  }>(ORG_GOALS_SQL.selectTeamGoalsOverview, networkId, Math.max(1, Math.min(100, limit)));
  return rows.map((r) => ({
    scope_id: r.department_id,
    name: r.name,
    parent_id: r.parent_id ?? null,
    goal: r.goal ?? null,
    has_doc: typeof r.doc === "string" && r.doc.length > 0,
    updated_at: r.updated_at,
  }));
}

/** #6888. The board reads the same goals as the org page. Never copy Markdown
 * into project records or fetch it for a list (500 departments × 20,000 chars). */
export function boardOrgGoals(networkId: string) {
  type Summary = Pick<TeamGoalOverview, "scope_id" | "goal" | "updated_at"> & { has_doc: boolean };
  const rows = db.all<Omit<Summary, "has_doc"> & { has_doc: number }>(
    "SELECT scope_id, goal, updated_at, CASE WHEN doc IS NULL OR doc = '' THEN 0 ELSE 1 END AS has_doc FROM network_org_goals WHERE network_id = ?1",
    networkId,
  );
  const goals = new Map<string, Summary>();
  for (const row of rows) {
    const scope_id = row.scope_id === ROOT_STORAGE_SCOPE_ID ? ROOT_SCOPE_ID : row.scope_id;
    if (row.goal || row.has_doc) goals.set(scope_id, { ...row, scope_id, has_doc: !!row.has_doc });
  }
  const root = goals.get(ROOT_SCOPE_ID);
  const rootEntry = root && { ...root, name: networkNameOf(networkId), path: [] as string[] };
  const depts = goals.size > (root ? 1 : 0) ? departmentRowsOf(networkId) : [];
  const byId = new Map(depts.map(d => [d.department_id, d]));
  // The schemas have no shared ID. An unambiguous exact name is a display
  // hint only. Count even goal-less departments to avoid false matches.
  const byName = new Map<string, DeptMetaRow | null>();
  for (const d of depts) byName.set(d.name, byName.has(d.name) ? null : d);
  const chain = (dept?: DeptMetaRow | null) => {
    const seen = new Set<string>();
    const result: DeptMetaRow[] = [];
    while (dept && !seen.has(dept.department_id)) {
      seen.add(dept.department_id);
      result.push(dept);
      dept = dept.parent_id ? byId.get(dept.parent_id) : undefined;
    }
    return result.reverse();
  };
  const entries = depts.flatMap(d => {
    const goal = goals.get(d.department_id);
    return goal ? [{ ...goal, name: d.name, path: chain(d).map(a => a.name) }] : [];
  });
  const byScope = new Map(entries.map(g => [g.scope_id, g]));
  const roots = rootEntry ? [rootEntry] : [];
  return {
    all: [...roots, ...entries],
    forProject(name?: string) {
      const result = [...roots];
      for (const d of chain(name ? byName.get(name) : null)) {
        const goal = byScope.get(d.department_id);
        if (goal) result.push(goal);
      }
      return result;
    },
  };
}

/** 删部门时联动清理对应目标行。 */
export function deleteOrgGoal(networkId: string, departmentId: string): void {
  db.run(ORG_GOALS_SQL.deleteOne, [networkId, departmentId]);
}

/** 删网络时联动清理整网目标行。 */
export function deleteOrgGoalsForNetwork(networkId: string): void {
  db.run(ORG_GOALS_SQL.deleteAudit, [networkId]);
  db.run(ORG_GOALS_SQL.deleteForNetwork, [networkId]);
}
