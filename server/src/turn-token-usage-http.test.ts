// #6757 (parent #6721 / GH #4469 PR1) — Unit, HTTP permission, anti-double-counting,
// three-state cost, and PostgreSQL translation regression tests for per-turn token usage.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-turn-token-usage-"));
if (!process.env.COMMHUB_TEST_PG_URL) {
  process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");
}

let db: typeof import("./db.js").db;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let netB = "";
let ownerAToken = "";
let strangerBToken = "";
let deptAdminToken = "";
let grantedMemberToken = "";
let zeroGrantMemberToken = "";
let nodeEngToken = "";
let nodeSalesToken = "";
let nodeBToken = "";
let ownerAId = "";

let nodeEngId = "";
let nodeSalesId = "";
let nodeBId = "";
let taskEngMultiTurn = "";
let taskEngHistorical = "";
let taskSalesPrivate = "";
let taskEngToSales = "";
let taskNetB = "";
let turnPrefix = "";

const TOKEN_USAGE_PATH = "/api/token-usage";
const SESSIONS_TOKEN_USAGE_PATH = "/api/sessions/token-usage";

async function reqJson(
  method: "GET" | "POST" | "PUT",
  path: string,
  token?: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, cacheControl: r.headers.get("cache-control") };
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  await import("./node-token-usage.js");
  await import("./turn-token-usage.js");
  await import("./departments.js");
  await import("./user-grants.js");
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const { setUserGrant } = await import("./user-grants.js");
  const stamp = Date.now();

  const ownerA = register(`ttu_ownerA_${stamp}`, "TtuOwnerA-Strong-1!");
  const strangerB = register(`ttu_strangerB_${stamp}`, "TtuStrangerB-Strong-1!");
  const deptAdmin = register(`ttu_deptAdmin_${stamp}`, "TtuDeptAdmin-Strong-1!");
  const grantedMem = register(`ttu_granted_${stamp}`, "TtuGranted-Strong-1!");
  const zeroMem = register(`ttu_zero_${stamp}`, "TtuZero-Strong-1!");
  for (const r of [ownerA, strangerB, deptAdmin, grantedMem, zeroMem]) expect(r.ok).toBe(true);

  netA = ownerA.network_id!;
  netB = strangerB.network_id!;
  ownerAToken = ownerA.token!;
  strangerBToken = strangerB.token!;
  deptAdminToken = deptAdmin.token!;
  grantedMemberToken = grantedMem.token!;
  zeroGrantMemberToken = zeroMem.token!;

  const uid = (u: string) =>
    db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", u)!.user_id;
  ownerAId = uid(`ttu_ownerA_${stamp}`);
  const strangerBId = uid(`ttu_strangerB_${stamp}`);
  const deptAdminId = uid(`ttu_deptAdmin_${stamp}`);
  const grantedMemId = uid(`ttu_granted_${stamp}`);
  const zeroMemId = uid(`ttu_zero_${stamp}`);

  for (const u of [ownerAId, strangerBId, deptAdminId, grantedMemId, zeroMemId]) {
    db.run("UPDATE users SET role = 'user' WHERE user_id = ?1", [u]);
  }

  db.run(
    "INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'admin', 'all')",
    [netA, deptAdminId],
  );
  for (const u of [grantedMemId, zeroMemId]) {
    db.run(
      "INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'member', 'granted')",
      [netA, u],
    );
  }

  nodeEngId = `n_ttu_eng_${stamp}`;
  nodeSalesId = `n_ttu_sales_${stamp}`;
  nodeBId = `n_ttu_b_${stamp}`;
  turnPrefix = `t${stamp}`;
  const deptEngId = `dept_ttu_eng_${stamp}`;
  const deptSalesId = `dept_ttu_sales_${stamp}`;

  db.run(
    `INSERT INTO network_departments (network_id, department_id, name, parent_id, sort)
     VALUES (?1, ?2, '研发部', NULL, 0),
            (?1, ?3, '销售部', NULL, 1)`,
    [netA, deptEngId, deptSalesId],
  );

  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, department_id, owner_user_id) VALUES (?1, 'eng-node', 'eng-node', ?2, ?3, ?4)",
    [nodeEngId, netA, deptEngId, ownerAId],
  );
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, department_id, owner_user_id) VALUES (?1, 'sales-node', 'sales-node', ?2, ?3, ?4)",
    [nodeSalesId, netA, deptSalesId, ownerAId],
  );
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, department_id, owner_user_id) VALUES (?1, 'b-node', 'b-node', ?2, NULL, ?3)",
    [nodeBId, netB, strangerBId],
  );

  setUserGrant({
    networkId: netA,
    userId: deptAdminId,
    capability: "manage_nodes",
    scopeKind: "department",
    scopeId: deptEngId,
    level: "read",
    grantedBy: ownerAId,
  });
  db.run(
    "INSERT INTO network_member_agent_grants (network_id, user_id, node_id, can_message) VALUES (?1, ?2, ?3, 1)",
    [netA, grantedMemId, nodeEngId],
  );

  const ntEng = createNetworkTokenForNode(ownerAId, netA, "eng-node", nodeEngId);
  const ntSales = createNetworkTokenForNode(ownerAId, netA, "sales-node", nodeSalesId);
  const ntB = createNetworkTokenForNode(strangerBId, netB, "b-node", nodeBId);
  expect(ntEng.ok && ntSales.ok && ntB.ok).toBe(true);
  nodeEngToken = ntEng.token!;
  nodeSalesToken = ntSales.token!;
  nodeBToken = ntB.token!;

  taskEngMultiTurn = `t_eng_multi_${stamp}`;
  taskEngHistorical = `t_eng_hist_${stamp}`;
  taskSalesPrivate = `t_sales_priv_${stamp}`;
  taskEngToSales = `t_eng_sales_${stamp}`;
  taskNetB = `t_netb_${stamp}`;

  const insertTask = (
    taskId: string,
    networkId: string,
    fromName: string,
    toName: string,
    fromNodeId: string | null,
    toNodeId: string | null,
  ) => {
    db.run(
      `INSERT INTO tasks (task_id, network_id, from_name, to_name, from_node_id, to_node_id, status, content)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'replied', 'test task')`,
      [taskId, networkId, fromName, toName, fromNodeId, toNodeId],
    );
  };
  insertTask(taskEngMultiTurn, netA, `ttu_ownerA_${stamp}`, "eng-node", null, nodeEngId);
  insertTask(taskEngHistorical, netA, `ttu_ownerA_${stamp}`, "eng-node", null, nodeEngId);
  insertTask(taskSalesPrivate, netA, `ttu_ownerA_${stamp}`, "sales-node", null, nodeSalesId);
  insertTask(taskEngToSales, netA, "eng-node", "sales-node", nodeEngId, nodeSalesId);
  insertTask(taskNetB, netB, `ttu_strangerB_${stamp}`, "b-node", null, nodeBId);

  const mod: any = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  rmSync(PRIVATE_DB_DIR, { recursive: true, force: true });
});

describe("#4469 reply accounting from the real message feed", () => {
  test("matches the logical task of a visible reply only and does not project raw metadata or session ids", async () => {
    const put = (id: string, task: string, from: string, to: string) => {
      db.run(`INSERT INTO inbox (id, network_id, type, from_session, session_name, in_reply_to, content, meta_json)
              VALUES (?1, ?2, 'reply', ?3, ?4, ?5, 'done', '{"private_field":"omit"}')`,
        [id, netA, from, to, task]);
    };
    const owner = db.get<{ from_name: string }>("SELECT from_name FROM tasks WHERE task_id = ?1", taskEngMultiTurn)!.from_name;
    const reply = "reply_" + taskEngMultiTurn;
    const mismatch = "wrong_sender_" + taskEngMultiTurn;
    const other = "other_" + taskEngMultiTurn;
    const outside = "outside_" + taskEngMultiTurn;
    put(reply, taskEngMultiTurn, "eng-node", owner);
    put(mismatch, taskEngMultiTurn, "sales-node", owner);
    put(other, taskSalesPrivate, "sales-node", owner);
    put(outside, taskNetB, "b-node", owner);
    const path = `/api/messages?network_id=${netA}`;
    const feed = async (token: string, refs = true) => {
      const r = await reqJson("GET", path + (refs ? "&include_usage_refs=1" : ""), token);
      expect(r.status).toBe(200);
      return (id: string) => r.json.messages.find((m: any) => m.id === id);
    };
    expect((await feed(ownerAToken, false))(reply).task_id).toBeUndefined();
    const admin = await feed(ownerAToken);
    expect(admin(reply).task_id).toBe(taskEngMultiTurn);
    expect(admin(reply).meta_json).toBeUndefined();
    expect(admin(reply).session_key).toBeUndefined();
    expect(admin(mismatch).task_id).toBeUndefined();
    expect(admin(outside).task_id).toBeUndefined();
    expect(admin(other).task_id).toBe(taskSalesPrivate);
    const dept = await feed(deptAdminToken);
    expect(dept(reply).task_id).toBe(taskEngMultiTurn);
    expect(dept(other)?.task_id).toBeUndefined();
    expect((await feed(zeroGrantMemberToken))(reply)).toBeUndefined();
  });

  test("returns an opt-in aggregate for a single verified session, never a raw session id or ambiguous attribution", async () => {
    const id = "task_binding_" + taskEngMultiTurn;
    const key = "session_binding_" + taskEngMultiTurn;
    db.run(`INSERT INTO tasks (task_id, network_id, from_name, to_name, to_node_id, status, content)
            VALUES (?1, ?2, 'tester', 'eng-node', ?3, 'replied', 'test')`, [id, netA, nodeEngId]);
    const record = async (task_id: string | null, session_key: string | null, turn: string) => {
      const r = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, {
        // Historical replies must resolve without changing this network's live cost window.
        hour: "2000-01-02T00",
        task_id, session_key, turn_key: turn + id, model: "claude-sonnet-4-5",
        billing_mode: "api", uncached_input_tokens: 10, cache_read_tokens: 5, output_tokens: 20,
      });
      expect(r.status).toBe(200);
    };
    await record(id, key, "turn1");
    await record(null, key, "turn2");
    const path = `/api/tasks/${id}/token-usage?network_id=${netA}`;
    const withSession = path + "&include_session=1";
    expect((await reqJson("GET", path, ownerAToken)).json.session_usage).toBeUndefined();
    const r = await reqJson("GET", withSession, ownerAToken);
    expect(r.status).toBe(200);
    expect(r.cacheControl).toBe("no-store");
    expect(r.json.total_tokens_with_cache).toBe(35);
    expect(r.json.session_usage.task_count).toBe(1);
    expect(r.json.session_usage.total_tokens_with_cache).toBe(70);
    expect(JSON.stringify(r.json)).not.toContain(key);
    expect((await reqJson("GET", withSession, nodeEngToken)).status).toBe(403);
    expect((await reqJson("GET", withSession, strangerBToken)).json.session_usage).toBeUndefined();
    expect((await reqJson("GET", withSession, zeroGrantMemberToken)).json.session_usage).toBeUndefined();
    const { setUserPreferences } = await import("./user-preferences.js");
    setUserPreferences(ownerAId, { show_model_info: false });
    try {
      const limited = await reqJson("GET", withSession, grantedMemberToken);
      expect(limited.status).toBe(200);
      expect(limited.json.session_usage.by_model.map((row: any) => row.model)).toEqual(["hidden"]);
      expect(JSON.stringify(limited.json)).not.toContain("claude-sonnet");
    } finally {
      setUserPreferences(ownerAId, { show_model_info: true });
    }
    await record(id, "new_" + key, "turn3");
    const split = await reqJson("GET", withSession, ownerAToken);
    expect(split.json.turn_count).toBe(2);
    expect(split.json.session_usage).toBeUndefined();
    db.run("UPDATE node_turn_token_usage SET session_key = NULL WHERE network_id = ?1 AND turn_key = ?2", [netA, "turn3" + id]);
    expect((await reqJson("GET", withSession, ownerAToken)).json.session_usage).toBeUndefined();
  });
});

describe("#6757 turn pricing & PG translation invariants", () => {
  test("lookupModelPricing distinguishes exact/snapshot variants and rejects unknown models without zero coercion", async () => {
    const { evaluateTurnPricing, lookupModelPricing } = await import("./turn-token-usage.js");

    expect(lookupModelPricing("anthropic/claude-sonnet-4-5-20250929")?.inputPer1M).toBe(3.0);
    expect(lookupModelPricing("openai/gpt-4o-mini")?.inputPer1M).toBe(0.15);
    expect(lookupModelPricing("gpt-4o")?.inputPer1M).toBe(2.5);
    expect(lookupModelPricing("gpt-4o-custom-unpriced")).toBeNull();
    expect(lookupModelPricing("my-private-model-v9")).toBeNull();
    expect(lookupModelPricing("unknown")).toBeNull();

    // API mode + known model: estimated_cost_usd populated, api_equivalent_usd null; reasoning never double-counted.
    const apiKnown = evaluateTurnPricing({
      model: "claude-sonnet-4-5",
      billingMode: "api",
      uncachedInputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      outputTokens: 1_000_000, // includes reasoning tokens
      reportedCostUsd: 17.5,
    });
    expect(apiKnown.actualCostUsd).toBe(17.5);
    expect(apiKnown.estimatedCostUsd).toBe(18.3); // 3.0 + 0.3 + 15.0
    expect(apiKnown.apiEquivalentUsd).toBeNull();
    expect(apiKnown.pricingStatus).toBe("known");

    // Subscription mode + known model: api_equivalent_usd populated, estimated & actual null.
    const subKnown = evaluateTurnPricing({
      model: "gpt-5.3-codex",
      billingMode: "subscription",
      uncachedInputTokens: 200_000,
      cacheReadTokens: 800_000,
      outputTokens: 100_000,
      reportedCostUsd: null,
    });
    expect(subKnown.actualCostUsd).toBeNull();
    expect(subKnown.estimatedCostUsd).toBeNull();
    expect(subKnown.apiEquivalentUsd).toBe(1.89); // 0.35 + 0.14 + 1.40
    expect(subKnown.pricingStatus).toBe("known");

    // Unknown model without actual bill: strictly null + unknown, NEVER 0.
    const unknownPrice = evaluateTurnPricing({
      model: "private-local-70b",
      billingMode: "api",
      uncachedInputTokens: 50_000,
      cacheReadTokens: 10_000,
      outputTokens: 5_000,
      reportedCostUsd: null,
    });
    expect(unknownPrice.actualCostUsd).toBeNull();
    expect(unknownPrice.estimatedCostUsd).toBeNull();
    expect(unknownPrice.apiEquivalentUsd).toBeNull();
    expect(unknownPrice.pricingStatus).toBe("unknown");
  });

  test("PostgreSQL translation of node_turn_token_usage DDL & upsert statements stays clean", async () => {
    const { TURN_TOKEN_USAGE_DDL } = await import("./turn-token-usage.js");
    const { splitSqlStatements, sqliteToPostgres } = await import("./db-adapter.js");

    const stmts = splitSqlStatements(TURN_TOKEN_USAGE_DDL);
    expect(stmts.length).toBe(4);
    expect(stmts.some(s => sqliteToPostgres(s).includes("idx_turn_usage_hour"))).toBe(true);
    const pgCreate = sqliteToPostgres(stmts[0]);
    expect(pgCreate).toContain("BIGINT");
    expect(pgCreate).toContain("DOUBLE PRECISION");
    expect(pgCreate).toContain("AT TIME ZONE 'UTC'");
    expect(pgCreate).not.toMatch(/\browid\b/i);

    const pgInsert = sqliteToPostgres(
      `INSERT INTO node_turn_token_usage (network_id, node_id, turn_key, created_at)
       VALUES (?1, ?2, ?3, datetime('now'))
       ON CONFLICT(network_id, node_id, turn_key) DO NOTHING`,
    );
    expect(pgInsert).toContain("$1, $2, $3");
    expect(pgInsert).toContain("ON CONFLICT(network_id, node_id, turn_key) DO NOTHING");
    expect(pgInsert).not.toContain("?");
  });
});

describe("#6757 HTTP ingestion, dedup, session isolation & permission gating", () => {
  test("POST /api/token-usage enforces node auth, validates anti-double-count bounds, and deduplicates retries across both tables", async () => {
    // Auth checks
    expect((await reqJson("POST", TOKEN_USAGE_PATH, undefined, { turn_key: "t0", output_tokens: 1 })).status).toBe(401);
    const userDenied = await reqJson("POST", TOKEN_USAGE_PATH, ownerAToken, { turn_key: "t0", output_tokens: 1 });
    expect(userDenied.status).toBe(403);
    expect(userDenied.json.error).toBe("node_token_required");

    // Validation: reasoning_tokens > output_tokens MUST be rejected to prevent double-counting.
    const badReasoning = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, {
      turn_key: "bad_reasoning",
      task_id: taskEngMultiTurn,
      session_key: "sess_alpha",
      model: "claude-sonnet-4-5",
      billing_mode: "api",
      uncached_input_tokens: 1000,
      output_tokens: 100,
      reasoning_tokens: 150,
    });
    expect(badReasoning.status).toBe(400);
    expect(badReasoning.json.error).toBe("reasoning_tokens_exceeds_output_tokens");

    // Conflicting input_tokens vs uncached_input_tokens rejected.
    const badAmbiguous = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, {
      turn_key: "bad_ambiguous",
      uncached_input_tokens: 100,
      input_tokens: 200,
      output_tokens: 10,
    });
    expect(badAmbiguous.status).toBe(400);
    expect(badAmbiguous.json.error).toBe("ambiguous_input_tokens");

    // Turn 1 (API billed, priced model, with cache + reasoning subset + reported cost)
    const turn1Payload = {
      turn_key: `${turnPrefix}_multi_1`,
      task_id: taskEngMultiTurn,
      session_key: "sess_alpha",
      model: "anthropic/claude-sonnet-4-5-20250929",
      billing_mode: "api",
      uncached_input_tokens: 10_000,
      cache_read_tokens: 90_000,
      output_tokens: 2_000,
      reasoning_tokens: 600,
      reported_cost_usd: 0.08,
    };
    const r1 = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, turn1Payload);
    expect(r1.status).toBe(200);
    expect(r1.cacheControl).toBe("no-store");
    expect(r1.json.mode).toBe("turn");
    expect(r1.json.deduplicated).toBe(false);
    expect(r1.json.actual_cost_usd).toBe(0.08);
    // 10k * 3/1M (0.03) + 90k * 0.3/1M (0.027) + 2k * 15/1M (0.03) = 0.087 (reasoning 600 NOT added again!)
    expect(r1.json.estimated_cost_usd).toBe(0.087);
    expect(r1.json.api_equivalent_usd).toBeNull();
    expect(r1.json.pricing_status).toBe("known");

    const hourlyBeforeRetry = db.get<{ input_tokens: number; output_tokens: number; turns: number }>(
      "SELECT input_tokens, output_tokens, turns FROM node_token_usage WHERE network_id = ?1 AND node_id = ?2 AND model = 'anthropic/claude-sonnet-4-5-20250929'",
      netA, nodeEngId,
    );
    expect(hourlyBeforeRetry).toEqual({ input_tokens: 10_000, output_tokens: 2_000, turns: 1 });

    // Retry exact same turn_key => idempotent dedup, zero increment in BOTH tables!
    const r1Retry = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, turn1Payload);
    expect(r1Retry.status).toBe(200);
    expect(r1Retry.json.deduplicated).toBe(true);
    expect(r1Retry.json.estimated_cost_usd).toBe(0.087);

    const hourlyAfterRetry = db.get<{ input_tokens: number; output_tokens: number; turns: number }>(
      "SELECT input_tokens, output_tokens, turns FROM node_token_usage WHERE network_id = ?1 AND node_id = ?2 AND model = 'anthropic/claude-sonnet-4-5-20250929'",
      netA, nodeEngId,
    );
    expect(hourlyAfterRetry).toEqual({ input_tokens: 10_000, output_tokens: 2_000, turns: 1 });

    // Turn 2 on SAME task_id & SAME session_key, with UNKNOWN model pricing (no reported cost => partial task pricing)
    const r2 = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, {
      turn_key: `${turnPrefix}_multi_2`,
      task_id: taskEngMultiTurn,
      session_key: "sess_alpha",
      model: "custom-internal-model-x",
      billing_mode: "api",
      uncached_input_tokens: 5_000,
      cache_read_tokens: 5_000,
      output_tokens: 1_000,
      reasoning_tokens: 200,
    });
    expect(r2.status).toBe(200);
    expect(r2.json.deduplicated).toBe(false);
    expect(r2.json.actual_cost_usd).toBeNull();
    expect(r2.json.estimated_cost_usd).toBeNull();
    expect(r2.json.api_equivalent_usd).toBeNull();
    expect(r2.json.pricing_status).toBe("unknown");

    // Turn 3 on DIFFERENT session_key (sess_beta) with subscription billing mode
    const r3 = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, {
      turn_key: `${turnPrefix}_beta_1`,
      task_id: null,
      session_key: "sess_beta",
      model: "gpt-5.3-codex",
      billing_mode: "subscription",
      uncached_input_tokens: 100_000,
      cache_read_tokens: 400_000,
      output_tokens: 50_000,
      reasoning_tokens: 15_000,
    });
    expect(r3.status).toBe(200);
    expect(r3.json.actual_cost_usd).toBeNull();
    expect(r3.json.estimated_cost_usd).toBeNull();
    // 100k*1.75/1M (0.175) + 400k*0.175/1M (0.07) + 50k*14/1M (0.70) = 0.945
    expect(r3.json.api_equivalent_usd).toBe(0.945);
    expect(r3.json.pricing_status).toBe("known");

    // Sales node & netB node turns for permission isolation checks
    expect((await reqJson("POST", TOKEN_USAGE_PATH, nodeSalesToken, {
      turn_key: `${turnPrefix}_sales_1`,
      task_id: taskSalesPrivate,
      session_key: "sess_sales",
      model: "gpt-4o",
      billing_mode: "api",
      uncached_input_tokens: 2_000,
      cache_read_tokens: 0,
      output_tokens: 500,
    })).status).toBe(200);
    expect((await reqJson("POST", TOKEN_USAGE_PATH, nodeSalesToken, {
      turn_key: `${turnPrefix}_eng_sales_1`,
      task_id: taskEngToSales,
      session_key: "sess_sales",
      model: "gpt-4o",
      billing_mode: "api",
      uncached_input_tokens: 1_000,
      output_tokens: 200,
    })).status).toBe(200);
    expect((await reqJson("POST", TOKEN_USAGE_PATH, nodeBToken, {
      turn_key: `${turnPrefix}_b_1`,
      task_id: taskNetB,
      session_key: "sess_b",
      model: "deepseek-chat",
      billing_mode: "api",
      uncached_input_tokens: 4_000,
      output_tokens: 1_000,
    })).status).toBe(200);

    // Legacy hourly-only mode (no turn_key) still succeeds cleanly
    const legacyRes = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, {
      model: "legacy-model",
      input_tokens: 123,
      output_tokens: 45,
    });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.json.mode).toBe("hourly");
  });

  test("GET /api/tasks/:task_id/token-usage aggregates multi-turn task, handles historical missing data, and enforces strict permissions", async () => {
    // Owner reads multi-turn task (1 priced + 1 unknown => partial; cache & reasoning never double-counted)
    const rMulti = await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, ownerAToken);
    expect(rMulti.status).toBe(200);
    expect(rMulti.cacheControl).toBe("no-store");
    expect(rMulti.json.has_turn_usage).toBe(true);
    expect(rMulti.json.turn_count).toBe(2);
    expect(rMulti.json.uncached_input_tokens).toBe(15_000);
    expect(rMulti.json.cache_read_tokens).toBe(95_000);
    expect(rMulti.json.total_input_tokens).toBe(110_000);
    expect(rMulti.json.output_tokens).toBe(3_000);
    expect(rMulti.json.reasoning_tokens).toBe(800);
    expect(rMulti.json.reasoning_included_in_output).toBe(true);
    expect(rMulti.json.total_tokens).toBe(18_000); // 15k uncached + 3k output (NOT +800 reasoning, NOT +95k cache)
    expect(rMulti.json.total_tokens_with_cache).toBe(113_000); // 110k total_input + 3k output
    expect(rMulti.json.actual_cost_usd).toBe(0.08);
    expect(rMulti.json.estimated_cost_usd).toBe(0.087);
    expect(rMulti.json.api_equivalent_usd).toBeNull();
    expect(rMulti.json.pricing_status).toBe("partial");
    expect(rMulti.json.priced_turn_count).toBe(1);
    expect(rMulti.json.unpriced_turn_count).toBe(1);

    // Historical task with zero turn rows => graceful has_turn_usage: false, null costs, unknown status (never 0!)
    const rHist = await reqJson("GET", `/api/tasks/${taskEngHistorical}/token-usage`, ownerAToken);
    expect(rHist.status).toBe(200);
    expect(rHist.cacheControl).toBe("no-store");
    expect(rHist.json.has_turn_usage).toBe(false);
    expect(rHist.json.turn_count).toBe(0);
    expect(rHist.json.actual_cost_usd).toBeNull();
    expect(rHist.json.estimated_cost_usd).toBeNull();
    expect(rHist.json.api_equivalent_usd).toBeNull();
    expect(rHist.json.pricing_status).toBe("unknown");

    // Auth & permission isolation:
    expect((await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`)).status).toBe(401);
    const nodeDenied = await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, nodeEngToken);
    expect(nodeDenied.status).toBe(403);
    expect(nodeDenied.json.error).toBe("user_token_required");

    // Granted member sees eng-node task, CANNOT see sales-node task OR eng->sales task (invisible other end)
    expect((await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, grantedMemberToken)).status).toBe(200);
    expect((await reqJson("GET", `/api/tasks/${taskSalesPrivate}/token-usage`, grantedMemberToken)).status).toBe(404);
    expect((await reqJson("GET", `/api/tasks/${taskEngToSales}/token-usage`, grantedMemberToken)).status).toBe(404);

    // Zero-grant member CANNOT see any task
    expect((await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, zeroGrantMemberToken)).status).toBe(404);

    // Dept-scoped admin sees dept_eng task, DENIED on dept_sales task
    expect((await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, deptAdminToken)).status).toBe(200);
    expect((await reqJson("GET", `/api/tasks/${taskSalesPrivate}/token-usage`, deptAdminToken)).status).toBe(403);

    // Cross-network isolation (stranger in netB CANNOT read netA task, owner in netA CANNOT read netB task)
    expect((await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, strangerBToken)).status).toBe(404);
    expect((await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage?network_id=${netA}`, strangerBToken)).status).toBe(403);
    expect((await reqJson("GET", `/api/tasks/${taskNetB}/token-usage`, ownerAToken)).status).toBe(404);
  });

  test("GET /api/sessions/token-usage isolates sessions by session_key and enforces node & network visibility", async () => {
    // sess_alpha has turns 1 + 2 on taskEngMultiTurn
    const rAlpha = await reqJson(
      "GET",
      `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_alpha`,
      ownerAToken,
    );
    expect(rAlpha.status).toBe(200);
    expect(rAlpha.cacheControl).toBe("no-store");
    expect(rAlpha.json.has_turn_usage).toBe(true);
    expect(rAlpha.json.turn_count).toBe(2);
    expect(rAlpha.json.task_count).toBe(1);
    expect(rAlpha.json.total_tokens).toBe(18_000);
    expect(rAlpha.json.estimated_cost_usd).toBe(0.087);
    expect(rAlpha.json.api_equivalent_usd).toBeNull();
    expect(rAlpha.json.pricing_status).toBe("partial");

    // sess_beta is completely isolated from sess_alpha (subscription mode => api_equivalent_usd only)
    const rBeta = await reqJson(
      "GET",
      `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_beta`,
      ownerAToken,
    );
    expect(rBeta.status).toBe(200);
    expect(rBeta.json.has_turn_usage).toBe(true);
    expect(rBeta.json.turn_count).toBe(1);
    expect(rBeta.json.task_count).toBe(0);
    expect(rBeta.json.total_tokens).toBe(150_000); // 100k uncached + 50k output (reasoning 15k NOT added!)
    expect(rBeta.json.total_tokens_with_cache).toBe(550_000);
    expect(rBeta.json.actual_cost_usd).toBeNull();
    expect(rBeta.json.estimated_cost_usd).toBeNull();
    expect(rBeta.json.api_equivalent_usd).toBe(0.945);
    expect(rBeta.json.pricing_status).toBe("known");
    expect(rBeta.json.billing_modes).toEqual(["subscription"]);

    // Fresh/historical session with no turns => graceful has_turn_usage: false
    const rEmpty = await reqJson(
      "GET",
      `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_never_used`,
      ownerAToken,
    );
    expect(rEmpty.status).toBe(200);
    expect(rEmpty.json.has_turn_usage).toBe(false);
    expect(rEmpty.json.actual_cost_usd).toBeNull();
    expect(rEmpty.json.estimated_cost_usd).toBeNull();
    expect(rEmpty.json.api_equivalent_usd).toBeNull();
    expect(rEmpty.json.pricing_status).toBe("unknown");

    // Missing required params => 400
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}`, ownerAToken)).status).toBe(400);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&session_key=sess_alpha`, ownerAToken)).status).toBe(400);

    // Permissions: node token 403, stranger 403, cross-network node_id 404, unauthorized member/dept-admin 403
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_alpha`, nodeEngToken)).status).toBe(403);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_alpha`, strangerBToken)).status).toBe(403);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeBId}&session_key=sess_b`, ownerAToken)).status).toBe(404);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_alpha`, grantedMemberToken)).status).toBe(200);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeSalesId}&session_key=sess_sales`, grantedMemberToken)).status).toBe(403);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_alpha`, zeroGrantMemberToken)).status).toBe(403);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeSalesId}&session_key=sess_sales`, deptAdminToken)).status).toBe(403);
    expect((await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=sess_alpha`, deptAdminToken)).status).toBe(200);
  });

  test("model visibility redaction hides commercial model IDs from non-owner viewers when owner disables show_model_info", async () => {
    const { setUserPreferences } = await import("./user-preferences.js");
    setUserPreferences(ownerAId, { show_model_info: false });
    try {
      const ownerView = await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, ownerAToken);
      expect(ownerView.status).toBe(200);
      expect(ownerView.json.by_model.some((m: any) => m.model.includes("claude-sonnet-4-5"))).toBe(true);

      const memberView = await reqJson("GET", `/api/tasks/${taskEngMultiTurn}/token-usage`, grantedMemberToken);
      expect(memberView.status).toBe(200);
      expect(memberView.json.by_model.every((m: any) => m.model === "hidden")).toBe(true);
      expect(memberView.json.total_tokens).toBe(18_000);
    } finally {
      setUserPreferences(ownerAId, { show_model_info: true });
    }
  });
});

describe("turn prices for the token dashboard", () => {
  test("breakdown is opt-in, ignores legacy empty bills and never adds an estimate to a reported price", async () => {
    const url = TOKEN_USAGE_PATH + "?network_id=" + encodeURIComponent(netA);
    const plain = await reqJson("GET", url, ownerAToken);
    expect(plain.json.turn_costs).toBeUndefined();
    expect(plain.json.subscription_month).toBeUndefined();
    const calendar = url + "&include_subscription_month=1";
    const monthly = (await reqJson("GET", calendar, grantedMemberToken)).json.subscription_month;
    expect(monthly.nodes).toEqual([{ node_id: nodeEngId, turn_count: 1, unpriced_turn_count: 0, api_equivalent_usd: 0.945 }]);
    expect((await reqJson("GET", calendar, zeroGrantMemberToken)).json.subscription_month.nodes).toEqual([]);
    expect((await reqJson("GET", calendar + "&node_id=" + nodeSalesId, grantedMemberToken)).status).toBe(403);
    const detail = url + "&include_breakdown=1";
    const r = await reqJson("GET", detail, ownerAToken);
    expect(r.status).toBe(200);
    expect(r.cacheControl).toContain("no-store");
    expect(r.json.nodes).toEqual(plain.json.nodes);
    expect(r.json.totals).toEqual(plain.json.totals);
    const eng = { turn_count: 3, unpriced_turn_count: 1, actual_cost_usd: 0.08, estimated_only_usd: null, api_equivalent_usd: 0.945 };
    const sales = { turn_count: 2, unpriced_turn_count: 0, actual_cost_usd: null, estimated_only_usd: 0.0145, api_equivalent_usd: null };
    expect(r.json.turn_costs.totals).toEqual({ ...eng, turn_count: 5, estimated_only_usd: 0.0145 });
    expect(r.json.turn_costs.nodes).toEqual([{ node_id: nodeEngId, ...eng }, { node_id: nodeSalesId, ...sales }]);
    const engOnly = { totals: eng, nodes: [{ node_id: nodeEngId, ...eng }] };
    for (const caller of [grantedMemberToken, deptAdminToken]) {
      const scoped = await reqJson("GET", detail, caller);
      expect(scoped.json.turn_costs).toEqual(engOnly);
      expect((await reqJson("GET", detail + "&node_id=" + nodeSalesId, caller)).status).toBe(403);
    }
    expect((await reqJson("GET", detail + "&node_id=" + nodeEngId, ownerAToken)).json.turn_costs).toEqual(engOnly);
    expect((await reqJson("GET", detail, zeroGrantMemberToken)).json.turn_costs).toEqual({
      totals: { turn_count: 0, unpriced_turn_count: 0, actual_cost_usd: null, estimated_only_usd: null, api_equivalent_usd: null },
      nodes: [],
    });
    expect((await reqJson("GET", detail, strangerBToken)).status).toBe(403);
    expect((await reqJson("GET", detail, nodeEngToken)).status).toBe(403);
  });

  test("a true zero is preserved, no observations stay null, and time and node scope apply before aggregation", async () => {
    const { reportTurnTokenUsage, readNetworkTurnCosts } = await import("./turn-token-usage.js");
    const networkId = "costs-" + turnPrefix;
    const nowMs = Date.parse("2026-09-25T12:05:00Z");
    const put = (hour: string, nodeId: string, amount?: number) => {
      const res = reportTurnTokenUsage({ networkId, nodeId, hour, turnKey: hour + nodeId, model: "unknown",
        uncachedInputTokens: 100, reportedCostUsd: amount });
      expect(res.ok).toBe(true);
    };
    put("2026-09-25T11", "free", 0);
    put("2026-09-25T12", "unknown");
    put("2026-09-23T07", "free", 550);
    put("2026-09-25T13", "free", 100);
    const costs = readNetworkTurnCosts(networkId, 24, { nowMs });
    expect(costs.totals).toEqual({ turn_count: 2, unpriced_turn_count: 1,
      actual_cost_usd: 0, estimated_only_usd: null, api_equivalent_usd: null });
    expect(costs.nodes.map(n => n.actual_cost_usd)).toEqual([0, null]);
    expect(readNetworkTurnCosts(networkId, 24, { nowMs, nodeId: "free", allowedNodeIds: new Set(["unknown"]) }).nodes).toEqual([]);
    expect(readNetworkTurnCosts(networkId, 72, { nowMs }).totals.actual_cost_usd).toBe(550);
  });

  test("subscription comparison uses only the visible calendar month, including its very first UTC hour", async () => {
    const { reportTurnTokenUsage, readSubscriptionMonth } = await import("./turn-token-usage.js");
    const networkId = "calendar-" + turnPrefix;
    const nowMs = Date.parse("2027-01-01T00:02:00Z");
    const put = (nodeId: string, hour: string, model = "gpt-4o", billingMode = "subscription") => {
      expect(reportTurnTokenUsage({ networkId, nodeId, hour, billingMode, model,
        turnKey: hour + nodeId + model + billingMode, uncachedInputTokens: 1_000_000 }).ok).toBe(true);
    };
    put("a", "2026-12-31T23");
    put("a", "2027-01-01T00");
    put("a", "2027-01-01T00", "unknown");
    put("a", "2027-01-01T00", "gpt-4o", "api");
    put("b", "2027-01-01T00", "unknown");
    put("c", "2027-01-01T01");
    const a = { node_id: "a", turn_count: 2, unpriced_turn_count: 1, api_equivalent_usd: 2.5 };
    const b = { node_id: "b", turn_count: 1, unpriced_turn_count: 1, api_equivalent_usd: null };
    expect(readSubscriptionMonth(networkId, { nowMs })).toEqual({ month: "2027-01", through: "2027-01-01T00", nodes: [a, b] });
    expect(readSubscriptionMonth(networkId, { nowMs, allowedNodeIds: new Set(["b"]) }).nodes).toEqual([b]);
    expect(readSubscriptionMonth(networkId, { nowMs, nodeId: "a", allowedNodeIds: new Set(["b"]) }).nodes).toEqual([]);
  });
});

describe("network-scoped custom tariffs", () => {
  const base = { input: 3, cache: 1, output: 5 };
  const night = { start: 22, end: 6, input: 1, cache: 0.5, output: 2 };
  const rate = { currency: "CNY", billing_mode: "api", base, periods: [night] };
  const route = (model: string) => `/api/token-usage/pricing?network_id=${netA}&node_id=${nodeEngId}&model=${model}`;

  test("uses exact whole-hour boundaries, rejects malformed or intersecting tariffs and preserves a real zero", async () => {
    const { parseTurnPriceRule, rateAt } = await import("./turn-price-rules.js");
    const rule = parseTurnPriceRule(rate)!;
    for (const [utc, price] of [["13", 3], ["14", 1], ["19", 1], ["21", 1], ["22", 3]] as const) {
      expect(rateAt(rule, "2020-01-01T" + utc).input).toBe(price);
    }
    for (const invalid of [
      { currency: "other" }, { billing_mode: "other" }, { periods: [{ ...night, start: 22.2 }] },
      { periods: [night, { ...night, start: 5, end: 10 }] }, { periods: [{ ...night, start: 6 }] },
      { base: { ...base, cache: -1 } }, { base: { ...base, cache: null } }, { base: { ...base, input: "2" } },
    ]) expect(parseTurnPriceRule({ ...rate, ...invalid })).toBeNull();
    expect(parseTurnPriceRule({ ...rate, base: { ...base, input: 0 } })?.base.input).toBe(0);
  });

  test("only authorized human admins can read or revise a rule in their network", async () => {
    const path = route("tariff-test-permissions");
    const listing = path.replace("model=tariff-test-permissions", "models=1");
    for (const token of [nodeEngToken, grantedMemberToken, zeroGrantMemberToken, deptAdminToken, strangerBToken]) {
      expect((await reqJson("GET", path, token)).status).toBe(403);
      expect((await reqJson("GET", listing, token)).status).toBe(403);
      expect((await reqJson("PUT", path, token, { revision: 0, rule: rate })).status).toBe(403);
    }
    expect((await reqJson("GET", path)).status).toBe(401);
    expect((await reqJson("GET", path.replace(nodeEngId, "nonexistent"), ownerAToken)).status).toBe(404);
    expect((await reqJson("PUT", path, ownerAToken, { revision: 0, rule: { ...rate, periods: [night, night] } })).status).toBe(400);
    expect((await reqJson("PUT", path, ownerAToken, { revision: 0, rule: rate })).json.revision).toBe(1);
    expect((await reqJson("PUT", path, ownerAToken, { revision: 0, rule: rate })).status).toBe(409);
    const get = await reqJson("GET", path, ownerAToken);
    expect(get.cacheControl).toContain("no-store");
    expect(get.json.rule).toEqual(rate);
    const choices = await reqJson("GET", listing, ownerAToken);
    expect(choices.json.models).toContain("tariff-test-permissions");
    expect(choices.json.configured).toContain("tariff-test-permissions");
    expect(choices.json.models).not.toContain("unknown");
    expect(choices.json.rule).toBeUndefined();
    expect((await reqJson("PUT", path, ownerAToken, { revision: 1, rule: null })).json.rule).toBeNull();
    expect((await reqJson("PUT", path, ownerAToken, { revision: 1, rule: rate })).status).toBe(409);
    expect((await reqJson("GET", path, ownerAToken)).json.revision).toBe(2);
    expect((await reqJson("GET", listing, ownerAToken)).json.models).not.toContain("tariff-test-permissions");
  });

  test("keeps CNY and USD separate across tasks and sessions, retry, repricing, and monthly scopes", async () => {
    const { readNetworkTurnCosts, readSubscriptionMonth } = await import("./turn-token-usage.js");
    const model = "custom-tariff";
    const id = "price_" + taskEngMultiTurn;
    db.run(`INSERT INTO tasks (task_id, network_id, from_name, to_name, to_node_id, status, content)
            VALUES (?1, ?2, 'tester', 'eng-node', ?3, 'replied', 'test')`, [id, netA, nodeEngId]);
    const save = async (revision: number, rule: object | null) => {
      const r = await reqJson("PUT", route(model), ownerAToken, { revision, rule });
      expect(r.status).toBe(200);
    };
    const record = async (turn: number, hour = "14", more = {}) => {
      const r = await reqJson("POST", TOKEN_USAGE_PATH, nodeEngToken, {
        task_id: id, session_key: id, turn_key: id + turn, model, hour: "2001-05-10T" + hour,
        billing_mode: "unknown", uncached_input_tokens: 100_000, cache_read_tokens: 20_000,
        output_tokens: 10_000, reasoning_tokens: 5_000, ...more,
      });
      expect(r.status).toBe(200);
      return r.json;
    };
    await save(0, rate);
    const first = await record(1);
    expect(first.estimated_cost_cny).toBe(0.13);
    expect(first.estimated_cost_usd).toBeNull();
    expect((await record(2, "22")).estimated_cost_cny).toBe(0.37);
    await record(3, "14", { reported_cost_usd: 0.05 });
    await save(1, { ...rate, billing_mode: "subscription" });
    expect((await record(4)).api_equivalent_cny).toBe(0.13);
    await save(2, { ...rate, currency: "USD", billing_mode: "subscription" });
    expect((await record(5)).api_equivalent_usd).toBe(0.13);
    await save(3, null);
    const duplicate = await record(1);
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.estimated_cost_cny).toBe(0.13);
    expect((await record(6)).pricing_status).toBe("unknown");
    const task = (await reqJson("GET", `/api/tasks/${id}/token-usage?network_id=${netA}`, ownerAToken)).json;
    const session = (await reqJson("GET", `${SESSIONS_TOKEN_USAGE_PATH}?network_id=${netA}&node_id=${nodeEngId}&session_key=${id}`, ownerAToken)).json;
    for (const view of [task, session]) {
      expect(view.pricing_status).toBe("partial");
      expect(view.turn_count).toBe(6);
      expect(view.actual_cost_usd).toBe(0.05);
      expect(view.estimated_cost_cny).toBe(0.5);
      expect(view.api_equivalent_cny).toBe(0.13);
      expect(view.api_equivalent_usd).toBe(0.13);
      expect(view.estimated_cost_usd).toBeNull();
    }
    const nowMs = Date.parse("2001-05-10T23:00Z");
    const costs = readNetworkTurnCosts(netA, 24, { nowMs });
    expect(costs.totals).toMatchObject({ turn_count: 6, unpriced_turn_count: 1, actual_cost_usd: 0.05,
      estimated_cost_cny: 0.5, api_equivalent_cny: 0.13, api_equivalent_usd: 0.13 });
    expect(readSubscriptionMonth(netA, { nowMs }).nodes[0]).toMatchObject({
      turn_count: 2, cny_turn_count: 1, unpriced_turn_count: 0, api_equivalent_cny: 0.13, api_equivalent_usd: 0.13,
    });
    expect(readNetworkTurnCosts(netA, 24, { nowMs, allowedNodeIds: new Set([nodeSalesId]) }).nodes).toEqual([]);
  });
});
