import "./require-explicit-test-db";
import { test, expect } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { register, addNetworkMember, createNetworkTokenForNode } from "./auth.js";
import { db } from "./db.js";
import { vaultUpsert } from "./vault.js";
import { ensurePlanAccountRow, issuePlanToken } from "./plan-tokens.js";
import { setPlanGatewayTransportForTest } from "./plan-gateway.js";

test("employee devices share reservations, settle usage and lose access on revocation", async () => {
  process.env.ANET_PLAN_ENABLED = "1";
  delete process.env.ANET_ENTERPRISE_MODEL_ENABLED;
  process.env.ANET_HUB_SECRET_VAULT_KEY = randomBytes(32).toString("hex");
  const owner = register("emp_owner", randomUUID() + "Z7!");
  const employee = register("emp_member", randomUUID() + "Z7!");
  const outsider = register("emp_other", randomUUID() + "Z7!");
  const net = owner.network_id!,
    uid = employee.user!.user_id;
  expect(addNetworkMember(net, uid, "member", undefined, { agentAccess: "all" }).ok).toBe(true);
  const device = (id: string) => createNetworkTokenForNode(uid, net, id, id);
  const a = device("laptop"),
    b = device("desktop");
  expect(a.ok && b.ok).toBe(true);
  ensurePlanAccountRow(net, owner.user!.user_id);
  db.run("UPDATE plan_accounts SET balance_micro_usd=99999,tier_id='pro' WHERE network_id=?1", [net]);
  for (const model of ["claude-example", "other"])
    db.run(
      `INSERT INTO plan_pricing
    (model_id,upstream_id,upstream_model,protocol,input_per_1m_micro_usd,cached_input_per_1m_micro_usd,
    output_per_1m_micro_usd,upstream_in_per_1m_micro_usd,upstream_out_per_1m_micro_usd,max_output_tokens,enabled,updated_at)
    VALUES (?1,'fixture',?1,'anthropic-messages',1000000,1000000,1000000,1,1,4096,1,?2)`,
      [model, new Date().toISOString()],
    );
  db.run("UPDATE plan_pricing SET upstream_id='legacy' WHERE model_id='other'");
  const secret = randomUUID(), rotated = randomUUID();
  vaultUpsert(net, "ENTERPRISE_TEST_KEY", secret);
  const configure = (networkId: string) =>
    (process.env.ANET_PLAN_UPSTREAMS_JSON = JSON.stringify({
      legacy: { baseUrl: "https://api.anthropic.com/v1", apiKey: secret },
      fixture: { baseUrl: "https://api.anthropic.com/v1", vaultKey: "ENTERPRISE_TEST_KEY", networkId },
    }));
  configure(net);
  const hub = (await import("./server.js")).bootServer({ hostname: "127.0.0.1", port: 0 });
  const api = async (token: string, path: string, method = "GET", data?: object) => {
    const res = await fetch(`http://127.0.0.1:${hub.port}/api/plan/${path}`, {
      method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    const raw = await res.text();
    expect(raw.includes(secret) || raw.includes(rotated)).toBe(false);
    return { status: res.status, data: JSON.parse(raw) };
  };
  const path = "employee?network_id=" + net,
    policy = path + "&user_id=" + uid;
  const nodePath = (id: string) => "employee/nodes?network_id=" + net + "&user_id=" + uid + "&node_id=" + id;
  const allow = (id: string) => api(owner.token!, nodePath(id), "PUT", {});
  const grant = { monthly_limit_micro_usd: 120, models: ["claude-example"] };
  const lease = (token: string) => api(token, "employee/lease", "POST");
  const balance = async () => (await api(employee.token!, path)).data;
  const ask = (token: string, model = "claude-example") =>
    api(token, "v1/messages", "POST", { model, max_tokens: 20, messages: [] });
  let release!: () => void,
    arrived!: () => void,
    calls = 0,
    fail = false;
  const sent = new Promise<void>((resolve) => (arrived = resolve));
  const wait = new Promise<void>((resolve) => (release = resolve));
  setPlanGatewayTransportForTest({
    lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    send: async (req) => {
      calls++;
      expect(req.headers["x-api-key"] === (JSON.parse(req.body).model === "other" ? secret : rotated)).toBe(true);
      arrived();
      await wait;
      return {
        status: fail ? 500 : 200,
        headers: { "content-type": "application/json" },
        bodyStream: Response.json({ type: "message", usage: { input_tokens: 5, output_tokens: 2 } }).body!,
      };
    },
  });
  try {
    // An upgraded Hub with only the old Plan switch exposes no employee endpoints.
    const oldInbox = async () => {
      const r = await fetch(`http://127.0.0.1:${hub.port}/api/inbox?alias=desktop`, {
        headers: { Authorization: "Bearer " + b.token },
      });
      await r.text();
      return r.status;
    };
    expect(await oldInbox()).toBe(200);
    const legacy = issuePlanToken({
      networkId: net,
      ownerUserId: owner.user!.user_id,
      createdBy: owner.user!.user_id,
      label: "prior",
    });
    if (!legacy.ok) throw new Error("legacy issuance failed");
    expect((await api(legacy.plaintext, "v1/models")).status).toBe(200);
    expect((await api(owner.token!, policy, "PUT", grant)).status).toBe(404);
    expect((await lease(a.token!)).status).toBe(404);
    expect((await allow("laptop")).status).toBe(404);
    process.env.ANET_ENTERPRISE_MODEL_ENABLED = "1";
    expect((await api(outsider.token!, policy)).status).toBe(403);
    expect((await api(employee.token!, policy, "PUT", grant)).status).toBe(403);
    expect((await lease(a.token!)).status).toBe(403);
    expect((await api(owner.token!, policy, "PUT", grant)).status).toBe(200);
    expect((await balance()).anthropic_models).toEqual(grant.models);
    expect((await api(owner.token!, policy, "PUT", { ...grant, models: ["*"] })).status).toBe(400);
    expect((await api(a.token!, policy, "PUT", grant)).status).toBe(403);
    expect((await lease(employee.token!)).status).toBe(403);
    expect((await lease(a.token!)).status).toBe(403);
    expect((await api(employee.token!, nodePath("laptop"), "PUT", {})).status).toBe(403);
    expect((await api(a.token!, nodePath("laptop"), "PUT", {})).status).toBe(403);
    expect((await allow("missing")).status).toBe(404);
    expect((await allow("laptop")).status).toBe(200);
    expect(await oldInbox()).toBe(200);
    expect((await lease(b.token!)).status).toBe(403);
    expect((await allow("desktop")).status).toBe(200);
    expect((await balance()).approved_node_ids).toEqual(["desktop", "laptop"]);
    const manage="employee/manage?network_id="+net;
    const change={provider_id:"fixture",enabled:false};
    expect((await api(a.token!,manage)).status).toBe(403);
    expect((await api(employee.token!,manage)).status).toBe(403);
    expect((await api(employee.token!,manage,"PUT",change)).status).toBe(403);
    expect((await api(owner.token!,manage,"PUT",{...change,provider_id:"legacy"})).status).toBe(400);
    expect((await api(owner.token!,manage,"PUT",change)).status).toBe(200);
    expect((await balance()).available_models).toEqual([]);
    expect((await api(owner.token!,manage,"PUT",{...change,enabled:true,secret:rotated})).status).toBe(200);
    expect((await balance()).available_models).toEqual(grant.models);
    expect((await balance()).approved_devices.length).toBe(2);
    const first = await lease(a.token!),
      second = await lease(b.token!);
    expect([first.status, second.status]).toEqual([200, 200]);
    const one = first.data.token,
      two = second.data.token;
    expect((await api(one, "v1/models")).data.data.map((m: any) => m.id)).toEqual(grant.models);
    process.env.ANET_ENTERPRISE_MODEL_ENABLED = "0";
    expect((await ask(one)).status).toBe(401);
    expect((await api(one, "v1/models")).status).toBe(401);
    expect((await lease(a.token!)).status).toBe(404);
    expect((await api(legacy.plaintext, "v1/models")).status).toBe(200);
    process.env.ANET_ENTERPRISE_MODEL_ENABLED = "1";
    expect((await ask(one, "other")).status).toBe(403);
    configure("foreign");
    expect((await ask(one)).status).toBe(503);
    configure(net);
    const pending = ask(one);
    expect(await Promise.race([sent.then(() => 0), pending.then((r) => r.status)])).toBe(0);
    expect((await balance()).held_micro_usd).toBeGreaterThan(60);
    expect((await ask(two)).status).toBe(402);
    expect(calls).toBe(1);
    release();
    expect((await pending).status).toBe(200);
    expect(await balance()).toMatchObject({ held_micro_usd: 0, spent_micro_usd: 7, remaining_micro_usd: 113 });
    for (const enabled of ["0", "1"]) {
      process.env.ANET_ENTERPRISE_MODEL_ENABLED = enabled;
      expect((await api(legacy.plaintext, "v1/models")).data.data.map((m: any) => m.id)).toEqual(["other"]);
      expect((await ask(legacy.plaintext)).status).toBe(503);
      expect((await ask(legacy.plaintext, "other")).status).toBe(200);
    }
    const report=(await api(owner.token!,manage)).data;
    expect(report.network_id).toBe(net);
    expect(report.people.find((p:any)=>p.user_id===uid).spent).toBe(7);
    expect(report.people.some((p:any)=>p.user_id===outsider.user!.user_id)).toBe(false);
    expect(report.providers.map((p:any)=>p.id)).toEqual(["fixture"]);
    expect((await balance()).spent_micro_usd).toBe(7);
    fail = true;
    expect((await ask(two)).status).toBeGreaterThanOrEqual(500);
    expect((await balance()).remaining_micro_usd).toBe(113);
    expect((await api(owner.token!, nodePath("desktop"), "DELETE")).status).toBe(200);
    expect((await ask(two)).status).toBe(401);
    expect(await oldInbox()).toBe(200);
    expect((await lease(b.token!)).status).toBe(403);
    expect((await api(one, "v1/models")).status).toBe(200);
    expect((await allow("desktop")).status).toBe(200);
    expect((await ask(two)).status).toBe(401);
    const replacement = device("desktop");
    expect(replacement.ok).toBe(true);
    expect((await lease(replacement.token!)).status).toBe(403);
    const desktop = (await lease(b.token!)).data.token;
    expect((await api(desktop, "v1/models")).status).toBe(200);
    db.run("UPDATE users SET status='disabled' WHERE user_id=?1", [uid]);
    expect((await ask(one)).status).toBe(401);
    db.run("UPDATE users SET status='active' WHERE user_id=?1", [uid]);
    db.run("UPDATE nodes SET owner_user_id=NULL WHERE node_id='desktop'");
    expect((await ask(desktop)).status).toBe(401);
    expect((await api(owner.token!, policy, "DELETE")).status).toBe(200);
    expect((await ask(one)).status).toBe(401);
    expect((await api(owner.token!, policy, "PUT", grant)).status).toBe(200);
    expect((await ask(one)).status).toBe(401);
    expect((await balance()).spent_micro_usd).toBe(7);
    expect((await lease(a.token!)).status).toBe(403);
    expect((await allow("laptop")).status).toBe(200);
    const renewed = (await lease(a.token!)).data.token;
    expect((await api(renewed, "v1/models")).status).toBe(200);
    db.run("UPDATE network_members SET agent_access='granted' WHERE network_id=?1 AND user_id=?2", [net, uid]);
    expect((await ask(renewed)).status).toBe(401);
    db.run("UPDATE network_members SET agent_access='all' WHERE network_id=?1 AND user_id=?2", [net, uid]);
    db.run("UPDATE plan_employee_keys SET expires_at=0 WHERE parent_id=?1", [a.token_id]);
    expect((await ask(renewed)).status).toBe(401);
    const last = (await lease(a.token!)).data.token;
    db.run("UPDATE api_tokens SET revoked_at=datetime('now') WHERE token_id=?1", [a.token_id]);
    expect((await ask(last)).status).toBe(401);
    db.run("UPDATE plan_holds SET created_at='2000-01-01T00:00:00.000Z'");
    expect((await balance()).remaining_micro_usd).toBe(120);
    expect(calls).toBe(4);
  } finally {
    release();
    setPlanGatewayTransportForTest(null);
    hub.stop(true);
  }
});
