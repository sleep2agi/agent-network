// #6818 Actual MCP envelope and config readback using isolated test credentials.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetworkTokenForNode, register } from "./auth.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-par-6818-"));
const STAMP = Date.now();
let BASE = "";
let hub: any = null;
let NET = "";
let USER = "";
let ntok = "";
let utok = "";
let ALIAS = "";
let NODE_ID = "";

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function rpc(method: string, params: any, token = ntok) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { ...auth(token), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: method, arguments: params } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").find((l) => l.startsWith("data: "));
  const env = JSON.parse(line ? line.slice(6) : raw);
  return JSON.parse(env.result.content[0].text);
}

beforeAll(async () => {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";
  ALIAS = `par-6818-${STAMP}`;
  NODE_ID = `n_par6818_${STAMP}`;
  const reg = register(`u_par6818_${STAMP}`, "Par6818Passw0rd!x");
  utok = reg.token!;
  NET = reg.network_id!;
  USER = reg.user!.user_id;
  const minted = createNetworkTokenForNode(reg.user!.user_id, NET, ALIAS, NODE_ID);
  expect(minted.ok).toBe(true);
  ntok = minted.token!;
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("parallel sessions on the configuration wire", () => {
  const off = { version: 1, enabled: false, primary_slot: 1, max_slots: 1, waiting: 0, slots: [] };
  const active = { ...off, enabled: true, max_slots: 3 };
  const setting = { enabled: true, maxWriteWorkers: 3 };
  const flags = { experimentalMultiSession: setting };
  const pulse = (extra: object) => rpc("report_status", {
    resume_id: "acp-" + NODE_ID, alias: ALIAS, node_id: NODE_ID, status: "idle",
    agent: "agent-node:antigravity", runtime: "antigravity-acp", network_id: NET,
    config_snapshot: { config_update_capable: true, restart_supervised: true, ...extra },
  });
  const read = async () => await (await fetch(`${BASE}/api/nodes/${NODE_ID}/config`, { headers: auth(utok) })).json() as any;
  const update = (base_revision: number, enabled = true, maxWriteWorkers = 3) => rpc("update_node_config", {
    node_id: NODE_ID, base_revision, patch: { flags: { experimentalMultiSession: { enabled, maxWriteWorkers } } },
  }, utok);

  test("file capability and a node-bound file request survive status, config, task and inbox", async () => {
    for (const [state, expected] of [
      [{ ...active, attachment_workers: true }, undefined],
      [{ ...off, live_resize_max: 8, attachment_workers: true }, undefined],
      [{ ...active, live_resize_max: 8, attachment_workers: "true" }, undefined],
      [{ ...active, live_resize_max: 8, image_workers: true }, undefined],
      [{ ...active, live_resize_max: 8, attachment_workers: true, files: ["private"] }, true],
    ] as const) {
      expect((await pulse({ multi_session: state })).ok).toBe(true);
      const capacity = (await read()).multi_session;
      expect(capacity.attachment_workers).toBe(expected);
      expect(capacity.files).toBeUndefined();
    }
    const form = new FormData();
    form.set("file", new File(["a,b\n1,2\n"], "example.csv", { type: "text/csv" }));
    const upload = await fetch(`${BASE}/api/upload`, { method: "POST", headers: auth(utok), body: form });
    expect(upload.ok).toBe(true);
    const { file_id, size, mime } = await upload.json() as any;
    const hint = { node_id: NODE_ID, count: 1 };
    const body = JSON.stringify({
      alias: ALIAS, network_id: NET, task: "Review the table",
      attachments: [{ type: "file", file_id, size, mime, name: "example.csv" }],
      meta: { source: "dashboard-chat", client_request_id: "dreq_" + "b".repeat(32), parallel_attachments: hint },
    });
    const send = async () => (await fetch(`${BASE}/api/task`, {
      method: "POST", headers: { ...auth(utok), "Content-Type": "application/json" }, body,
    })).json() as Promise<any>;
    const { task_id } = await send();
    expect(task_id).toBeTruthy();
    expect((await send()).task_id).toBe(task_id);
    const { messages } = await rpc("get_inbox", { alias: ALIAS, network_id: NET });
    const rows = messages.filter((m: any) => m.task_id === task_id);
    expect(rows).toHaveLength(1);
    expect(rows[0].meta ?? JSON.parse(rows[0].meta_json)).toMatchObject({
      auth_origin: "user", parallel_attachments: hint, attachments: [{ file_id, name: "example.csv" }],
    });
  });

  test("old nodes and unsafe settings fail closed, a mismatch cannot finalize, real capacity is readable", async () => {
    expect((await pulse({})).ok).toBe(true);
    const revision = (await read()).config_revision;
    expect(await update(revision)).toMatchObject({ ok: false, reason: "upgrade_required" });
    await pulse({ multi_session: off, config_update_capable: false });
    expect(await update(revision)).toMatchObject({ ok: false, reason: "unsupervised" });
    await pulse({ multi_session: off, systemd_supervision: "not_supervised" });
    expect(await update(revision)).toMatchObject({ ok: false, reason: "unsupervised" });
    await pulse({ multi_session: off, restart_supervised: undefined });
    expect((await read()).multi_session.supervised).toBe(false);
    expect(await update(revision)).toMatchObject({ ok: false, reason: "unsupervised" });
    await pulse({ multi_session: { ...off, blocked: "workspace" } });
    expect(await update(revision)).toMatchObject({ ok: false, reason: "workspace" });
    await pulse({ multi_session: off });
    expect((await read()).multi_session).toEqual({ ...off, can_manage: true, supervised: true });
    const nodeUpdate = await rpc("update_node_config", { node_id: NODE_ID, base_revision: revision, patch: { flags } });
    expect(nodeUpdate.ok).toBe(false);
    const { db } = await import("./db.js");
    // Network role, not ownership of this particular node, controls the switch.
    db.run("UPDATE nodes SET owner_user_id=?1 WHERE node_id=?2", [USER, NODE_ID]);
    const role = (value: string) => db.run("UPDATE network_members SET role=?1 WHERE user_id=?2 AND network_id=?3", [value, USER, NET]);
    try {
      role("member");
      expect((await read()).multi_session.can_manage).toBe(false);
      expect(await update(revision)).toMatchObject({ ok: false, error: "insufficient_role_for_security_flag" });
      role("admin");
      expect((await read()).multi_session.can_manage).toBe(true);
    } finally {
      role("owner");
    }
    const request = await update(revision);
    expect(request).toMatchObject({ ok: true, apply_mode: "restart" });
    expect(await rpc("ack_config_update", { update_id: request.update_id, status: "applied", new_revision: revision + 10 }))
      .toMatchObject({ ok: false, error: "config_snapshot_required" });
    expect((await read()).config_revision).toBe(revision);
    expect((await rpc("ack_config_update", { update_id: request.update_id, status: "restarting" })).ok).toBe(true);
    await pulse({ flags, multi_session: { ...active, max_slots: 2 } });
    expect((await read()).config_revision).toBe(revision);
    await pulse({ flags, multi_session: { ...active, waiting: 1, prompt: "private",
      slots: [{ slot: 2, task_ref: "0123456789abcdef", phase: "running", taskId: "private", summary: "private" }] } });
    const cfg = await read();
    expect(cfg.runtime).toContain("antigravity");
    expect(cfg.config_revision).toBe(revision + 1);
    expect(cfg.multi_session).toEqual({ ...active, can_manage: true, supervised: true, waiting: 1, slots: [{ slot: 2, task_ref: "0123456789abcdef", phase: "running" }] });
    expect(cfg.last_update.status).toBe("applied");
    expect(await update(cfg.config_revision, false)).toMatchObject({ ok: false, reason: "busy" });
    await pulse({ flags, multi_session: active });
    const stop = await update(cfg.config_revision, false);
    expect(stop.ok).toBe(true);
    await pulse({ flags: { experimentalMultiSession: { ...setting, enabled: false } }, multi_session: off });
    expect((await read()).multi_session).toEqual({ ...off, can_manage: true, supervised: true });
    expect((await read()).config_revision).toBe(revision + 2);
    await pulse({ multi_session: { ...active, slots: [{ slot: 4, phase: "running" }] } });
    expect((await read()).multi_session).toBeUndefined();
  });

  test("busy 3 + 1 → 8 → 2 needs live capability, one update and matching capacity", async () => {
    const slots = Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, phase: "running" }));
    const busy = { ...active, waiting: 1, slots: slots.slice(0, 3) };
    await pulse({ flags, multi_session: busy });
    const rev = (await read()).config_revision;
    expect(await update(rev, true, 4)).toMatchObject({ reason: "busy" });
    await pulse({ flags, multi_session: active });
    expect(await update(rev, true, 8)).toMatchObject({ reason: "upgrade_required" });
    const live = { ...busy, live_resize_max: 8 };
    for (const [report, expected] of [
      [{ ...busy, image_workers: true }, undefined], [{ ...live, image_workers: "true" }, undefined],
      [{ ...live, image_workers: true }, true],
    ] as const) {
      await pulse({ runtime: "codex-app-server", flags, multi_session: report });
      expect((await read()).multi_session.image_workers).toBe(expected);
    }
    await pulse({ flags, multi_session: live });
    expect((await read()).multi_session.image_workers).toBeUndefined();
    expect((await read()).multi_session).toMatchObject(live);
    expect(await update(rev, false)).toMatchObject({ reason: "busy" });
    expect(await update(rev, true, 9)).toMatchObject({ error: "invalid_patch" });
    const up = await update(rev, true, 8);
    expect(up).toMatchObject({ ok: true, apply_mode: "hot" });
    expect((await rpc("get_config_update", {})).update).toMatchObject({
      update_id: up.update_id, apply_mode: "hot", patch: { flags: { experimentalMultiSession: { enabled: true, maxWriteWorkers: 8 } } },
    });
    expect(await update(rev, true, 5)).toMatchObject({ error: "update_in_flight" });
    expect(await rpc("ack_config_update", { update_id: up.update_id, status: "applied" }))
      .toMatchObject({ error: "config_snapshot_required" });
    const withLimit = (n: number) => ({ experimentalMultiSession: { enabled: true, maxWriteWorkers: n } });
    await pulse({ flags: withLimit(8), multi_session: live });
    expect((await read()).config_revision).toBe(rev);
    const eight = { ...live, max_slots: 8, waiting: 0, slots };
    await pulse({ flags: withLimit(8), multi_session: eight });
    expect(await read()).toMatchObject({ config_revision: rev + 1, multi_session: eight, last_update: { status: "applied" } });
    expect(await update(rev, true, 2)).toMatchObject({ error: "revision_conflict" });
    expect(await update(rev + 1, true, 2)).toMatchObject({ ok: true, apply_mode: "hot" });
    await pulse({ flags: withLimit(2), multi_session: { ...eight, max_slots: 2 } });
    expect(await read()).toMatchObject({ config_revision: rev + 2, multi_session: { max_slots: 2, slots }, last_update: { status: "applied" } });
    await pulse({ flags: withLimit(2), multi_session: { ...eight, max_slots: 2, slots: [{ slot: 9, phase: "running" }] } });
    expect((await read()).multi_session).toBeUndefined();
    await pulse({ flags: withLimit(2), multi_session: { ...eight, max_slots: 2, slots: [] } });
    expect(await update(rev + 2, false, 2)).toMatchObject({ ok: true, apply_mode: "restart" });
    await pulse({ flags: { experimentalMultiSession: { enabled: false, maxWriteWorkers: 2 } }, multi_session: { ...off, live_resize_max: 8 } });
    expect(await update(rev + 3, true, 8)).toMatchObject({ ok: true, apply_mode: "restart" });
    await pulse({ flags: withLimit(8), multi_session: { ...eight, slots: [] } });
    expect((await read()).config_revision).toBe(rev + 4);
  });
});
