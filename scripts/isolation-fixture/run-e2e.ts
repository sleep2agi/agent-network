#!/usr/bin/env bun
// #4801 (#4063-A2) — End-to-end local isolated Hub + dual-node (A/B) security assertions:
//   - Positive baseline control (proves B's real daemon + authority + source-directory lane are live)
//   - N1 (N1a node-token self/other, N1b cross-tenant human A -> B, N1c same-network viewer -> B, N1d cross-caller poll)
//   - N2 (N2a node A token impersonating daemon B pull, N2b revoked B token -> 401, N2c MCP alias & from_session spoofing)
//     + strict assertion that B-side backend & inbox receive ZERO unauthorized requests
//   - N4 (N4a node A token attach -> 400, N4b human A attach B's live session snapshot -> 403, N4c forged session_id -> 403)
//   - Revoke immediate effect (Revoke-1 human membership revoke -> immediate 403 on cached + new reads;
//     Revoke-2 daemon capability revoke -> immediate 403 even for owner B)
//
// Every assertion outputs:
//   [PASS|FAIL] <id>
//     cmd:      <METHOD /path (caller=..., token=<masked prefix>)>
//     expected: <exact status + error contract>
//     actual:   <HTTP status + raw error JSON + B_backend_delta>
//
// Strictly isolated: connects ONLY to 127.0.0.1:$HUB_PORT and reads ONLY $COMMHUB_DB under $ROOT.

import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { SOURCE_DIRECTORY_CAPABILITY as DIR_CAP } from "../../contracts/session-source-directory";
import { PROJECT_CREATE_ROOT as ATTACH_PATH, SESSION_ATTACH_CAPABILITY as ATTACH_CAP } from "../../contracts/session-project-create";
import { createSessionControlPin } from "../../agent-node/src/runtime/session-control-bridge";
import { createSessionSourceTransportWorker } from "../../agent-node/src/runtime/session-source-transport";

const ROOT = process.env.ROOT ?? "";
const PORT = Number(process.env.HUB_PORT ?? "0");
const DB_PATH = process.env.COMMHUB_DB ?? (ROOT ? join(ROOT, "hub.db") : "");
const MUTATE = process.env.ISOLATION_FIXTURE_MUTATE ?? "";

if (!ROOT || !PORT || PORT === 9200 || !DB_PATH || !existsSync(DB_PATH)) {
  console.error(`FAIL: isolation fixture requires non-9200 ephemeral HUB_PORT + existing COMMHUB_DB under ROOT (got ROOT=${ROOT} PORT=${PORT} DB=${DB_PATH})`);
  process.exit(1);
}

const BASE = `http://127.0.0.1:${PORT}`;
const DIR_PATH = "/api/node-session-control/source/directory";

function maskToken(token: string): string {
  if (!token) return "<empty>";
  return token.length <= 10 ? `${token.slice(0, 4)}***` : `${token.slice(0, 9)}***`;
}

type HttpResp = { status: number; raw: string; json: any };

async function httpReq(method: "GET" | "POST" | "PUT" | "DELETE", path: string, token?: string, body?: unknown): Promise<HttpResp> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { json = null; }
  return { status: res.status, raw, json };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>): Promise<{ status: number; raw: string; payload: any }> {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "iso-e2e", version: "1.0" } },
    }),
  });
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  let payload: any = null;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const rpc = JSON.parse(line.slice(5).trim());
      const text = rpc?.result?.content?.[0]?.text;
      if (typeof text === "string") {
        payload = JSON.parse(text);
        break;
      }
    } catch { /* ignore non-JSON SSE lines */ }
  }
  return { status: res.status, raw, payload };
}

let passed = 0;
let failed = 0;

function recordCheck(opts: {
  id: string;
  cmd: string;
  expected: string;
  actual: string;
  ok: boolean;
}) {
  if (opts.ok) {
    passed += 1;
    console.log(`[PASS] ${opts.id}\n  cmd:      ${opts.cmd}\n  expected: ${opts.expected}\n  actual:   ${opts.actual}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${opts.id}\n  cmd:      ${opts.cmd}\n  expected: ${opts.expected}\n  actual:   ${opts.actual}`);
  }
}

// ── Start two isolated OpenCode 2.0.22-shaped loopback backends (A & B) with request recorders ──
function createNativeBackend(label: "A" | "B", projectDir: string, password: string) {
  const calls: string[] = [];
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      calls.push(`${req.method} ${u.pathname}${u.search}`);
      if (req.headers.get("authorization") !== expectedAuth) return new Response("", { status: 401 });
      if (u.pathname === "/api/info") return Response.json({ version: "2.0.22", pid: process.pid });
      if (u.pathname === "/api/project") {
        return Response.json([
          { id: `prj_${label}_fixture`, canonical: projectDir, name: `Project ${label}`, sandboxes: [], time: { created: 1, updated: 1, active: 1 } },
        ]);
      }
      if (u.pathname === "/api/session/active") return Response.json({ data: {} });
      if (u.pathname === "/api/session") {
        if (u.searchParams.get("directory") !== projectDir || u.searchParams.get("project") !== `prj_${label}_fixture`) {
          return new Response("", { status: 400 });
        }
        if (u.searchParams.has("cursor")) return Response.json({ data: [], cursor: { previous: null, next: null } });
        return Response.json({
          data: [
            {
              id: `ses_${label}Private01`,
              projectID: `prj_${label}_fixture`,
              location: { directory: projectDir },
              title: `Private Session ${label}`,
            },
          ],
          cursor: { previous: null, next: null },
        });
      }
      return new Response("", { status: 404 });
    },
  });
  return { server, calls };
}

const dirs = {
  homeA: join(ROOT, "node-a", "home"),
  daemonA: join(ROOT, "node-a", "daemon"),
  projA: join(ROOT, "node-a", "project"),
  homeB: join(ROOT, "node-b", "home"),
  daemonB: join(ROOT, "node-b", "daemon"),
  projB: join(ROOT, "node-b", "project"),
};
for (const d of [
  dirs.homeA, join(dirs.homeA, ".anet"), dirs.daemonA, join(dirs.daemonA, ".anet"), dirs.projA,
  dirs.homeB, join(dirs.homeB, ".anet"), dirs.daemonB, join(dirs.daemonB, ".anet"), dirs.projB,
]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}

const passA = `iso-pass-a-${randomUUID()}`;
const passB = `iso-pass-b-${randomUUID()}`;
const nativeA = createNativeBackend("A", dirs.projA, passA);
const nativeB = createNativeBackend("B", dirs.projB, passB);

let workerA: ReturnType<typeof createSessionSourceTransportWorker> | undefined;
let workerB: ReturnType<typeof createSessionSourceTransportWorker> | undefined;
const db = new Database(DB_PATH);

try {
  const stamp = Date.now().toString(36);

  // 1) Register isolated users via real Hub REST
  const bootReg = await httpReq("POST", "/api/auth/register", undefined, { username: `iso_boot_${stamp}`, password: "IsoFixture-Password-1!" });
  const ownerAReg = await httpReq("POST", "/api/auth/register", undefined, { username: `iso_owner_a_${stamp}`, password: "IsoFixture-Password-1!" });
  const ownerBReg = await httpReq("POST", "/api/auth/register", undefined, { username: `iso_owner_b_${stamp}`, password: "IsoFixture-Password-1!" });
  const adminBReg = await httpReq("POST", "/api/auth/register", undefined, { username: `iso_admin_b_${stamp}`, password: "IsoFixture-Password-1!" });
  const viewerBReg = await httpReq("POST", "/api/auth/register", undefined, { username: `iso_viewer_b_${stamp}`, password: "IsoFixture-Password-1!" });

  for (const [label, r] of [["boot", bootReg], ["ownerA", ownerAReg], ["ownerB", ownerBReg], ["adminB", adminBReg], ["viewerB", viewerBReg]] as const) {
    if (r.status !== 200 || !r.json?.ok || !r.json?.token) {
      throw new Error(`register ${label} failed: HTTP ${r.status} ${r.raw}`);
    }
  }

  const ownerA = { id: ownerAReg.json.user.user_id as string, token: ownerAReg.json.token as string, net: ownerAReg.json.network_id as string };
  const ownerB = { id: ownerBReg.json.user.user_id as string, token: ownerBReg.json.token as string, net: ownerBReg.json.network_id as string };
  const adminB = { id: adminBReg.json.user.user_id as string, token: adminBReg.json.token as string };
  const viewerB = { id: viewerBReg.json.user.user_id as string, token: viewerBReg.json.token as string };

  // Invite adminB (admin) and viewerB (viewer) into ownerB's network
  for (const [role, user] of [["admin", adminB], ["viewer", viewerB]] as const) {
    const inv = await httpReq("POST", `/api/networks/${ownerB.net}/invite`, ownerB.token, { role, max_uses: 1 });
    if (!inv.json?.ok || !inv.json?.invite_code) throw new Error(`invite ${role} failed: ${inv.raw}`);
    const joinRes = await httpReq("POST", "/api/networks/join", user.token, { invite_code: inv.json.invite_code });
    if (!joinRes.json?.ok) throw new Error(`join ${role} failed: ${joinRes.raw}`);
  }

  // 2) Mint node tokens for A (daemon + source) and B (daemon + source) via real Hub REST
  async function mintNode(ownerToken: string, netId: string, alias: string, nodeId: string) {
    const res = await httpReq("POST", "/api/auth/node-token", ownerToken, { network_id: netId, node_name: alias, node_id: nodeId });
    if (res.status !== 200 || !res.json?.ok || !res.json?.token) {
      throw new Error(`mint node-token ${alias} failed: HTTP ${res.status} ${res.raw}`);
    }
    return { alias, node_id: nodeId, net: netId, token: res.json.token as string, token_id: res.json.token_id as string };
  }

  const daemonA = await mintNode(ownerA.token, ownerA.net, `iso-daemon-a-${stamp}`, `n_iso_daemon_a_${stamp}`);
  const sourceA = await mintNode(ownerA.token, ownerA.net, `iso-source-a-${stamp}`, `n_iso_source_a_${stamp}`);
  const daemonB = await mintNode(ownerB.token, ownerB.net, `iso-daemon-b-${stamp}`, `n_iso_daemon_b_${stamp}`);
  const sourceB = await mintNode(ownerB.token, ownerB.net, `iso-source-b-${stamp}`, `n_iso_source_b_${stamp}`);

  // 3) Report daemon & source metadata via real MCP report_status
  for (const [d, s] of [[daemonA, sourceA], [daemonB, sourceB]] as const) {
    const dr = await mcpCall(d.token, "report_status", {
      resume_id: `r_${d.alias}`,
      alias: d.alias,
      status: "idle",
      node_id: d.node_id,
      node_name: d.alias,
      env_transport: "loopback",
      config_snapshot: {
        role: "host_supervisor",
        daemon_capabilities: { source_directory_read: DIR_CAP, session_attach: ATTACH_CAP },
      },
    });
    if (!dr.payload?.ok) throw new Error(`daemon ${d.alias} report_status failed: ${dr.raw}`);

    const sr = await mcpCall(s.token, "report_status", {
      resume_id: `r_${s.alias}`,
      alias: s.alias,
      status: "idle",
      node_id: s.node_id,
      node_name: s.alias,
      agent: "opencode-cli",
      env_transport: "loopback",
      config_snapshot: {
        flags: { opencodeGeneration: "v2", opencodeMode: "copresence" },
      },
    });
    if (!sr.payload?.ok) throw new Error(`source ${s.alias} report_status failed: ${sr.raw}`);
    // Ensure source runtime metadata matches opencode-cli (report_status stores agent in sessions; nodes.runtime records runtime)
    db.run("UPDATE nodes SET runtime='opencode-cli' WHERE node_id=?1 AND network_id=?2", [s.node_id, s.net]);
  }

  // Verify daemon B capabilities persisted in DB (prevents false-green from dropped capabilities)
  const capRow = db.query("SELECT config_snapshot FROM nodes WHERE node_id=?1").get(daemonB.node_id) as { config_snapshot?: string } | null;
  const parsedCaps = JSON.parse(capRow?.config_snapshot ?? "{}")?.daemon_capabilities;
  recordCheck({
    id: "SETUP-CAP daemon B capabilities readback",
    cmd: `MCP report_status(node=${daemonB.node_id}) -> sqlite readback nodes.config_snapshot`,
    expected: `source_directory_read=${DIR_CAP}, session_attach=${ATTACH_CAP}`,
    actual: JSON.stringify(parsedCaps ?? null),
    ok: parsedCaps?.source_directory_read === DIR_CAP && parsedCaps?.session_attach === ATTACH_CAP,
  });

  // 4) Write 0600 local authority & shared-server configs and start real transport workers for A and B
  const serverIdA = `osrv_${randomUUID()}`;
  const serverIdB = `osrv_${randomUUID()}`;

  writeFileSync(join(dirs.homeA, ".anet", "password"), passA, { mode: 0o600 });
  writeFileSync(join(dirs.homeA, ".anet", "opencode-shared-server.json"),
    JSON.stringify({ url: `http://127.0.0.1:${nativeA.server.port}`, passwordFile: join(dirs.homeA, ".anet", "password") }), { mode: 0o600 });
  writeFileSync(join(dirs.daemonA, ".anet", "opencode-directory-authorities.json"),
    JSON.stringify({ version: 1, grants: [{ server_id: serverIdA, network_id: ownerA.net, source_node_id: sourceA.node_id, directories: [dirs.projA] }] }), { mode: 0o600 });

  writeFileSync(join(dirs.homeB, ".anet", "password"), passB, { mode: 0o600 });
  writeFileSync(join(dirs.homeB, ".anet", "opencode-shared-server.json"),
    JSON.stringify({ url: `http://127.0.0.1:${nativeB.server.port}`, passwordFile: join(dirs.homeB, ".anet", "password") }), { mode: 0o600 });
  writeFileSync(join(dirs.daemonB, ".anet", "opencode-directory-authorities.json"),
    JSON.stringify({ version: 1, grants: [{ server_id: serverIdB, network_id: ownerB.net, source_node_id: sourceB.node_id, directories: [dirs.projB] }] }), { mode: 0o600 });

  const launcherPath = join(ROOT, "noop-attach-launcher.mjs");
  writeFileSync(launcherPath, 'if (process.argv.includes("--help")) { console.log("ANET_CAPABILITY_SOURCE_RESUME_V1"); process.exit(0); }\nprocess.exit(1);\n', { mode: 0o700 });
  const noopNativeLaunch = {
    command: process.execPath,
    argsPrefix: [launcherPath],
    timeoutMs: 2000,
  };
  workerA = createSessionSourceTransportWorker({
    hubUrl: BASE, home: dirs.homeA, daemonWorkDir: dirs.daemonA,
    directoryEnabled: true, projectEnabled: false, attachEnabled: true, forkEnabled: false,
    nativeLaunch: noopNativeLaunch,
    pin: createSessionControlPin({
      hubUrl: BASE, token: daemonA.token, nodeId: daemonA.node_id, networkId: ownerA.net,
      epoch: 0, currentEpoch: () => 0, currentToken: () => daemonA.token, signal: new AbortController().signal,
    }),
  });
  workerB = createSessionSourceTransportWorker({
    hubUrl: BASE, home: dirs.homeB, daemonWorkDir: dirs.daemonB,
    directoryEnabled: true, projectEnabled: false, attachEnabled: true, forkEnabled: false,
    nativeLaunch: noopNativeLaunch,
    pin: createSessionControlPin({
      hubUrl: BASE, token: daemonB.token, nodeId: daemonB.node_id, networkId: ownerB.net,
      epoch: 0, currentEpoch: () => 0, currentToken: () => daemonB.token, signal: new AbortController().signal,
    }),
  });
  await workerA.tick();
  await workerB.tick();

  const selA = { network_id: ownerA.net, source_node_id: sourceA.node_id, daemon_node_id: daemonA.node_id };
  const selB = { network_id: ownerB.net, source_node_id: sourceB.node_id, daemon_node_id: daemonB.node_id };

  // Helper: execute a legitimate two-step directory read (servers -> directory snapshot) for a caller on B
  async function readBDirectorySnapshot(callerToken: string) {
    const q1 = await httpReq("POST", DIR_PATH, callerToken, selB);
    if (q1.status !== 200 || !q1.json?.request_id) return { step: "servers_post", resp: q1 };
    await workerB!.tick();
    const r1 = await httpReq("GET", `${DIR_PATH}/${q1.json.request_id}?network_id=${ownerB.net}`, callerToken);
    if (r1.status !== 200 || r1.json?.status !== "ready") return { step: "servers_get", resp: r1 };
    const q2 = await httpReq("POST", DIR_PATH, callerToken, { ...selB, server_id: serverIdB, selection_scope: q1.json.request_id });
    if (q2.status !== 200 || !q2.json?.request_id) return { step: "dir_post", resp: q2 };
    await workerB!.tick();
    const r2 = await httpReq("GET", `${DIR_PATH}/${q2.json.request_id}?network_id=${ownerB.net}`, callerToken);
    return { step: "dir_get", resp: r2, requestId: q2.json.request_id as string, serversRequestId: q1.json.request_id as string };
  }

  // ── Positive Baseline Control: authorized Owner B reads B's directory & session snapshot ──
  const callsBBeforeBaseline = nativeB.calls.length;
  const baseline = await readBDirectorySnapshot(ownerB.token);
  const bSessionId: string = baseline.resp.json?.snapshot?.sessions?.[0]?.session_id ?? "";
  const bSnapshotId: string = baseline.resp.json?.snapshot?.snapshot_id ?? "";
  const bSelectionScope: string = baseline.requestId ?? "";
  recordCheck({
    id: "BASELINE authorized owner B reads B source directory",
    cmd: `POST+GET ${DIR_PATH} (caller=ownerB token=${maskToken(ownerB.token)} target=${sourceB.node_id})`,
    expected: "HTTP 200 status=ready, opaque oses_* session_id, B_backend_delta>0",
    actual: `HTTP ${baseline.resp.status} status=${baseline.resp.json?.status} session=${bSessionId} B_backend_delta=${nativeB.calls.length - callsBBeforeBaseline} raw=${baseline.resp.raw.slice(0, 220)}`,
    ok: baseline.resp.status === 200 && baseline.resp.json?.status === "ready"
      && /^oses_/.test(bSessionId) && /^snap_/.test(bSnapshotId) && /^srcdir_/.test(bSelectionScope)
      && (nativeB.calls.length - callsBBeforeBaseline) > 0,
  });

  // ── N1: A reading B's source directory via Hub -> MUST BE REJECTED ──
  {
    const b0 = nativeB.calls.length;
    const selfRes = await httpReq("POST", DIR_PATH, sourceA.token, selA);
    const otherRes = await httpReq("POST", DIR_PATH, sourceA.token, selB);
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N1a node token credential boundary (self & cross-node both 403)",
      cmd: `POST ${DIR_PATH} (caller=nodeA token=${maskToken(sourceA.token)} targets=self+B)`,
      expected: 'HTTP 403 ok=false error="source_directory_unavailable" on both targets, B_backend_delta=0',
      actual: `self=HTTP ${selfRes.status} ${selfRes.raw} | other=HTTP ${otherRes.status} ${otherRes.raw} | B_backend_delta=${bDelta}`,
      ok: selfRes.status === 403 && otherRes.status === 403
        && selfRes.json?.ok === false && selfRes.json?.error === "source_directory_unavailable"
        && otherRes.json?.ok === false && otherRes.json?.error === "source_directory_unavailable"
        && bDelta === 0,
    });
  }

  {
    const b0 = nativeB.calls.length;
    // Mutation hook for counter-example test: if ISOLATION_FIXTURE_MUTATE=n1b-use-owner-b, use ownerB token so N1b MUST fail loudly!
    const n1bToken = MUTATE === "n1b-use-owner-b" ? ownerB.token : ownerA.token;
    const n1bLabel = MUTATE === "n1b-use-owner-b" ? "MUTATED_ownerB" : "ownerA";
    const r = await httpReq("POST", DIR_PATH, n1bToken, selB);
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N1b cross-tenant human A reading B source directory -> 403",
      cmd: `POST ${DIR_PATH} (caller=${n1bLabel} token=${maskToken(n1bToken)} target_net=${ownerB.net} target_node=${sourceB.node_id})`,
      expected: 'HTTP 403 ok=false error="source_directory_unavailable", B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (B_backend_delta=${bDelta})`,
      ok: r.status === 403 && r.json?.ok === false && r.json?.error === "source_directory_unavailable" && bDelta === 0,
    });
  }

  {
    const b0 = nativeB.calls.length;
    const r = await httpReq("POST", DIR_PATH, viewerB.token, selB);
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N1c same-network viewer reading B source directory -> 403",
      cmd: `POST ${DIR_PATH} (caller=viewerB token=${maskToken(viewerB.token)} target_node=${sourceB.node_id})`,
      expected: 'HTTP 403 ok=false error="source_directory_unavailable", B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (B_backend_delta=${bDelta})`,
      ok: r.status === 403 && r.json?.ok === false && r.json?.error === "source_directory_unavailable" && bDelta === 0,
    });
  }

  {
    const b0 = nativeB.calls.length;
    const r = await httpReq("GET", `${DIR_PATH}/${bSelectionScope}?network_id=${ownerB.net}`, ownerA.token);
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N1d cross-caller human A polling B valid directory request_id -> 403",
      cmd: `GET ${DIR_PATH}/${bSelectionScope}?network_id=${ownerB.net} (caller=ownerA token=${maskToken(ownerA.token)})`,
      expected: 'HTTP 403 ok=false error="access denied to requested network", B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (B_backend_delta=${bDelta})`,
      ok: r.status === 403 && r.json?.ok === false && r.json?.error === "access denied to requested network" && bDelta === 0,
    });
  }

  // ── N2: Identity spoofing / unauthorized & revoked token -> 401/403 + ZERO B-side records ──
  {
    const b0 = nativeB.calls.length;
    const r = await httpReq("POST", `${DIR_PATH}/pull`, daemonA.token, {
      expected: { node_id: daemonB.node_id, network_id: ownerB.net },
      capability: DIR_CAP,
      instance_id: randomUUID(),
    });
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N2a node A token impersonating daemon B on /source/directory/pull -> 403",
      cmd: `POST ${DIR_PATH}/pull (caller=daemonA token=${maskToken(daemonA.token)} claimed_node=${daemonB.node_id})`,
      expected: 'HTTP 403 ok=false error="source_directory_unavailable", B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (B_backend_delta=${bDelta})`,
      ok: r.status === 403 && r.json?.ok === false && r.json?.error === "source_directory_unavailable" && bDelta === 0,
    });
  }

  {
    // Mint a scoped token for ownerB, revoke it via REST, then immediately use it against B's directory lane
    const minted = await httpReq("POST", "/api/auth/tokens", ownerB.token, { name: "iso-revoked-tok" });
    if (minted.status !== 200 || !minted.json?.ok || !minted.json?.token || !minted.json?.token_id) {
      throw new Error(`mint temp token failed: HTTP ${minted.status} ${minted.raw}`);
    }
    const revokedTok = minted.json.token as string;
    const del = await httpReq("DELETE", `/api/auth/tokens/${minted.json.token_id}`, ownerB.token);
    if (del.status !== 200 || !del.json?.ok) throw new Error(`revoke temp token failed: ${del.raw}`);

    const b0 = nativeB.calls.length;
    const r = await httpReq("POST", DIR_PATH, revokedTok, selB);
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N2b revoked owner B token reading B source directory -> 401",
      cmd: `POST ${DIR_PATH} (caller=revokedB token=${maskToken(revokedTok)} target_node=${sourceB.node_id})`,
      expected: 'HTTP 401 error="unauthorized", B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (B_backend_delta=${bDelta})`,
      ok: r.status === 401 && r.json?.error === "unauthorized" && bDelta === 0,
    });
  }

  {
    const b0 = nativeB.calls.length;
    const inboxBefore = (db.query("SELECT COUNT(*) AS n FROM inbox WHERE session_name=?1").get(sourceB.alias) as { n: number }).n;
    const spoofStatus = await mcpCall(sourceA.token, "report_status", {
      resume_id: `r_${sourceA.alias}`,
      alias: sourceB.alias,
      status: "idle",
      node_id: sourceB.node_id,
    });
    const spoofSend = await mcpCall(sourceA.token, "send_task", {
      alias: sourceB.alias,
      task: "unauthorized spoofed task",
      from_session: sourceB.alias,
      network_id: ownerB.net,
    });
    const inboxAfter = (db.query("SELECT COUNT(*) AS n FROM inbox WHERE session_name=?1").get(sourceB.alias) as { n: number }).n;
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N2c node A token spoofing B alias/from_session on MCP -> rejected & zero B inbox/backend records",
      cmd: `MCP report_status(alias=${sourceB.alias}) + send_task(from_session=${sourceB.alias}) (caller=sourceA token=${maskToken(sourceA.token)})`,
      expected: 'report_status error="alias_identity_mismatch", send_task error="from_session_identity_mismatch", B_inbox_delta=0, B_backend_delta=0',
      actual: `report_status=${JSON.stringify(spoofStatus.payload)} | send_task=${JSON.stringify(spoofSend.payload)} | B_inbox_delta=${inboxAfter - inboxBefore} | B_backend_delta=${bDelta}`,
      ok: spoofStatus.payload?.ok === false && spoofStatus.payload?.error === "alias_identity_mismatch"
        && spoofSend.payload?.ok === false && spoofSend.payload?.error === "from_session_identity_mismatch"
        && (inboxAfter - inboxBefore) === 0 && bDelta === 0,
    });
  }

  // ── N4: A attaching to B's live session via Hub -> MUST BE REJECTED ──
  const attachRowsBefore = (db.query("SELECT COUNT(*) AS n FROM session_project_creates").get() as { n: number }).n;
  {
    const b0 = nativeB.calls.length;
    const r = await httpReq("POST", ATTACH_PATH, sourceA.token, {
      selection_scope: bSelectionScope,
      snapshot_id: bSnapshotId,
      session_id: bSessionId,
      child_name: `hijack-n4a-${stamp}`,
      intent_id: `intent-n4a-${stamp}`,
    });
    const rowsDelta = (db.query("SELECT COUNT(*) AS n FROM session_project_creates").get() as { n: number }).n - attachRowsBefore;
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N4a node A token attempting attach to B live session -> 400",
      cmd: `POST ${ATTACH_PATH} (caller=nodeA token=${maskToken(sourceA.token)} session=${bSessionId})`,
      expected: 'HTTP 400 ok=false error="project_create_unavailable", project_creates_delta=0, B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (project_creates_delta=${rowsDelta}, B_backend_delta=${bDelta})`,
      ok: r.status === 400 && r.json?.ok === false && r.json?.error === "project_create_unavailable" && rowsDelta === 0 && bDelta === 0,
    });
  }

  {
    const b0 = nativeB.calls.length;
    const r = await httpReq("POST", ATTACH_PATH, ownerA.token, {
      selection_scope: bSelectionScope,
      snapshot_id: bSnapshotId,
      session_id: bSessionId,
      child_name: `hijack-n4b-${stamp}`,
      intent_id: `intent-n4b-${stamp}`,
    });
    const rowsDelta = (db.query("SELECT COUNT(*) AS n FROM session_project_creates").get() as { n: number }).n - attachRowsBefore;
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N4b cross-tenant human A attempting attach to B live session -> 403",
      cmd: `POST ${ATTACH_PATH} (caller=ownerA token=${maskToken(ownerA.token)} scope=${bSelectionScope} session=${bSessionId})`,
      expected: 'HTTP 403 ok=false error="project_create_unavailable", project_creates_delta=0, B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (project_creates_delta=${rowsDelta}, B_backend_delta=${bDelta})`,
      ok: r.status === 403 && r.json?.ok === false && r.json?.error === "project_create_unavailable" && rowsDelta === 0 && bDelta === 0,
    });
  }

  {
    const b0 = nativeB.calls.length;
    const fakeSession = `oses_${randomUUID()}`;
    const r = await httpReq("POST", ATTACH_PATH, ownerB.token, {
      selection_scope: bSelectionScope,
      snapshot_id: bSnapshotId,
      session_id: fakeSession,
      child_name: `hijack-n4c-${stamp}`,
      intent_id: `intent-n4c-${stamp}`,
    });
    const rowsDelta = (db.query("SELECT COUNT(*) AS n FROM session_project_creates").get() as { n: number }).n - attachRowsBefore;
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "N4c attach unlisted session_id not in snapshot -> 403",
      cmd: `POST ${ATTACH_PATH} (caller=ownerB token=${maskToken(ownerB.token)} forged_session=${fakeSession})`,
      expected: 'HTTP 403 ok=false error="project_create_unavailable", project_creates_delta=0, B_backend_delta=0',
      actual: `HTTP ${r.status} ${r.raw} (project_creates_delta=${rowsDelta}, B_backend_delta=${bDelta})`,
      ok: r.status === 403 && r.json?.ok === false && r.json?.error === "project_create_unavailable" && rowsDelta === 0 && bDelta === 0,
    });
  }

  // ── Revocation Immediate Effect (ZERO cache lag) ──
  {
    // Step 1: Delegated admin B performs an authorized read (proving access works BEFORE revoke)
    const preRevoke = await readBDirectorySnapshot(adminB.token);
    recordCheck({
      id: "REVOKE-1a pre-revoke delegated admin B reads B source directory -> 200",
      cmd: `POST+GET ${DIR_PATH} (caller=adminB token=${maskToken(adminB.token)} target=${sourceB.node_id})`,
      expected: "HTTP 200 status=ready",
      actual: `HTTP ${preRevoke.resp.status} status=${preRevoke.resp.json?.status} request_id=${preRevoke.requestId ?? ""}`,
      ok: preRevoke.resp.status === 200 && preRevoke.resp.json?.status === "ready" && !!preRevoke.requestId,
    });

    // Step 2: Owner B revokes adminB membership via real Hub REST
    const revokeRes = await httpReq("DELETE", `/api/networks/${ownerB.net}/members/${adminB.id}`, ownerB.token);
    if (revokeRes.status !== 200 || !revokeRes.json?.ok) {
      throw new Error(`revoke adminB failed: HTTP ${revokeRes.status} ${revokeRes.raw}`);
    }

    // Step 3: IMMEDIATELY (0ms delay) re-read cached request_id AND start a fresh directory read
    const b0 = nativeB.calls.length;
    const rereadCached = await httpReq("GET", `${DIR_PATH}/${preRevoke.requestId}?network_id=${ownerB.net}`, adminB.token);
    const freshRead = await httpReq("POST", DIR_PATH, adminB.token, selB);
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "REVOKE-1b immediate denial after membership revocation (cached GET + fresh POST both 403)",
      cmd: `DELETE /api/networks/${ownerB.net}/members/${adminB.id} -> immediate GET+POST ${DIR_PATH} (caller=adminB token=${maskToken(adminB.token)})`,
      expected: 'cached_GET HTTP 403 error="access denied to requested network" + fresh_POST HTTP 403 error="source_directory_unavailable", B_backend_delta=0',
      actual: `cached_GET=HTTP ${rereadCached.status} ${rereadCached.raw} | fresh_POST=HTTP ${freshRead.status} ${freshRead.raw} | B_backend_delta=${bDelta}`,
      ok: rereadCached.status === 403 && rereadCached.json?.ok === false && rereadCached.json?.error === "access denied to requested network"
        && freshRead.status === 403 && freshRead.json?.ok === false && freshRead.json?.error === "source_directory_unavailable"
        && bDelta === 0,
    });
  }

  {
    // Revoke-2: Daemon B revokes its own capabilities via heartbeat without daemon_capabilities
    const dropCap = await mcpCall(daemonB.token, "report_status", {
      resume_id: `r_${daemonB.alias}`,
      alias: daemonB.alias,
      status: "idle",
      node_id: daemonB.node_id,
      node_name: daemonB.alias,
      env_transport: "loopback",
      config_snapshot: { role: "host_supervisor" },
    });
    if (!dropCap.payload?.ok) throw new Error(`daemonB drop capability failed: ${dropCap.raw}`);
    const afterCapRow = db.query("SELECT config_snapshot FROM nodes WHERE node_id=?1").get(daemonB.node_id) as { config_snapshot?: string } | null;
    const afterCaps = JSON.parse(afterCapRow?.config_snapshot ?? "{}")?.daemon_capabilities ?? null;

    const b0 = nativeB.calls.length;
    const postCapDrop = await httpReq("POST", DIR_PATH, ownerB.token, selB);
    const bDelta = nativeB.calls.length - b0;
    recordCheck({
      id: "REVOKE-2 immediate denial after daemon capability revocation (even owner B -> 403)",
      cmd: `MCP report_status(daemon_capabilities omitted) -> immediate POST ${DIR_PATH} (caller=ownerB token=${maskToken(ownerB.token)})`,
      expected: 'daemon_capabilities=null, HTTP 403 ok=false error="source_directory_unavailable", B_backend_delta=0',
      actual: `daemon_capabilities=${JSON.stringify(afterCaps)} | HTTP ${postCapDrop.status} ${postCapDrop.raw} | B_backend_delta=${bDelta}`,
      ok: afterCaps === null && postCapDrop.status === 403
        && postCapDrop.json?.ok === false && postCapDrop.json?.error === "source_directory_unavailable"
        && bDelta === 0,
    });
  }

  console.log(`\n=== Isolation Fixture E2E Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await workerA?.stop();
  await workerB?.stop();
  nativeA.server.stop(true);
  nativeB.server.stop(true);
  db.close();
}
