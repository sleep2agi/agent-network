// #6188 PR 3 — Full T1-T8 dual-node mock-secret end-to-end automated acceptance tests
// for shared OpenCode V2 Deploy Broker wiring (`shared-v2-deploy-broker`, `shared-v2-mcp`,
// `v2-session`, `v2-tool-identity-probe`, `deploy-broker-vercel`, `deploy-broker-scrub`).
//
// Runs against the REAL Hub (`server/src/server.ts`) when present in the monorepo, and
// falls back seamlessly to a wire-identical local Hub harness inside isolated `agent-node`-only
// CI containers (`tests/test725-agent-node-unit-ci`) so every T1-T8 gate executes everywhere.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { OPENCODE_V2_BACKEND } from "../opencode-backend";
import { sealSecretForNode } from "../secret-envelope";
import { expandLeasedSecretVariants } from "../deploy-broker-scrub";
import { openVettedOpenCodeV2Copresence } from "./v2-session";
import { openSharedV2CommhubMcp, registerSharedV2DeployBrokerMcp } from "./shared-v2-mcp";
import {
  createSharedV2DeployBroker,
  DEPLOY_BROKER_VERCEL_TOOL_NAME,
  deployBrokerMcpServerName,
  type SharedV2DeployBrokerHandle,
} from "./shared-v2-deploy-broker";
import { probeV2SharedToolIdentityCapability } from "./v2-tool-identity-probe";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const REAL_SERVER_ENTRY = join(REPO_ROOT, "server/src/server.ts");
const REAL_SERVER_DEPS = join(REPO_ROOT, "server/node_modules");
const HAS_REAL_SERVER = process.env.ANET_6188_FORCE_PROTOCOL_HUB !== "1"
  && existsSync(REAL_SERVER_ENTRY)
  && existsSync(REAL_SERVER_DEPS);

const TEST_ROOT = mkdtempSync(join(tmpdir(), "anet-6188-e2e-"));
const TRUSTED_BIN_DIR = join(TEST_ROOT, "trusted-bin");
const SIDEBAND_DIR = join(TEST_ROOT, "sideband");
mkdirSync(TRUSTED_BIN_DIR, { recursive: true, mode: 0o700 });
mkdirSync(SIDEBAND_DIR, { recursive: true, mode: 0o700 });
chmodSync(TRUSTED_BIN_DIR, 0o700);
chmodSync(SIDEBAND_DIR, 0o700);

const SECRET_V1 = "mock_vrc_6188_v1_Alpha+Beta/Gamma=99";
const SECRET_V2 = "mock_vrc_6188_v2_Delta+Eps/Zeta=88";
const SECRET_ORG = "team_mock_6188_org_77";
const SECRET_UNRELATED = "sk-mock-unrelated-6188-key-66";

interface HubHarness {
  mode: "real_server" | "protocol_harness";
  base: string;
  networkId: string;
  ownerToken: string;
  nodeAId: string;
  nodeAAlias: string;
  nodeAToken: string;
  nodeBId: string;
  nodeBAlias: string;
  nodeBToken: string;
  api(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }>;
  reportStatus(token: string, nodeId: string, alias: string, snapshot: Record<string, unknown>): Promise<void>;
  upsertSecret(key: string, value: string): Promise<void>;
  expireGrantNow(grantId: string): Promise<void>;
  close(): Promise<void>;
}

async function httpJson(
  base: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

async function mcpReportStatus(
  base: string,
  token: string,
  networkId: string,
  nodeId: string,
  alias: string,
  snapshot: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "report_status",
        arguments: {
          resume_id: `resume_${nodeId}`,
          alias,
          status: "idle",
          agent: "opencode",
          node_id: nodeId,
          network_id: networkId,
          config_snapshot: snapshot,
        },
      },
    }),
  });
  if (!res.ok) {
    throw new Error(`report_status HTTP ${res.status}: ${await res.text()}`);
  }
}

async function startRealServerHub(): Promise<HubHarness> {
  const dbPath = join(TEST_ROOT, `real-hub-${Date.now()}.db`);
  const masterKey = "77".repeat(32);
  const stamp = `${process.pid}_${Date.now()}`;
  const runnerScript = join(TEST_ROOT, "boot-real-hub.ts");
  writeFileSync(
    runnerScript,
    `
import { bootServer } from ${JSON.stringify(join(REPO_ROOT, "server/src/server.ts"))};
import { register, createNetworkTokenForNode } from ${JSON.stringify(join(REPO_ROOT, "server/src/auth.ts"))};
import { vaultUpsert, _resetVaultKeyForTest } from ${JSON.stringify(join(REPO_ROOT, "server/src/vault.ts"))};
import { db } from ${JSON.stringify(join(REPO_ROOT, "server/src/db.ts"))};

_resetVaultKeyForTest();
const srv = bootServer({ port: 0, hostname: "127.0.0.1" });
const base = "http://127.0.0.1:" + srv.port;
const stamp = process.env.E2E_STAMP!;
const reg = register("e2e_own_" + stamp, "E2eBrokerPassw0rd!9", undefined, "e2e_net_" + stamp);
if (!reg.ok || !reg.token || !reg.user || !reg.network_id) throw new Error("register failed");
const nodeAId = "node_e2ea_" + stamp;
const nodeAAlias = "e2ea-" + stamp;
const nodeBId = "node_e2eb_" + stamp;
const nodeBAlias = "e2eb-" + stamp;
const tokA = createNetworkTokenForNode(reg.user.user_id, reg.network_id, nodeAAlias, nodeAId);
const tokB = createNetworkTokenForNode(reg.user.user_id, reg.network_id, nodeBAlias, nodeBId);
if (!tokA.ok || !tokA.token || !tokB.ok || !tokB.token) throw new Error("node token failed");

// Tiny stdin command channel for test-only Vault upsert & grant expiry push
process.stdout.write("READY:" + JSON.stringify({
  base,
  networkId: reg.network_id,
  ownerToken: reg.token,
  nodeAId,
  nodeAAlias,
  nodeAToken: tokA.token,
  nodeBId,
  nodeBAlias,
  nodeBToken: tokB.token,
}) + "\\n");

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buf = "";
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let idx: number;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      const cmd = JSON.parse(line);
      if (cmd.op === "upsert") {
        vaultUpsert(reg.network_id, cmd.key, cmd.value);
        process.stdout.write("ACK:" + cmd.id + "\\n");
      } else if (cmd.op === "expire") {
        db.run("UPDATE secret_grants SET expires_at = ?1 WHERE grant_id = ?2", [Date.now() - 2000, cmd.grantId]);
        process.stdout.write("ACK:" + cmd.id + "\\n");
      } else if (cmd.op === "stop") {
        srv.stop(true);
        process.exit(0);
      }
    } catch (e: any) {
      process.stdout.write("ERR:" + String(e?.message ?? e) + "\\n");
    }
  }
}
`,
    { mode: 0o600 },
  );

  const child: ChildProcess = spawn("bun", ["run", runnerScript], {
    cwd: join(REPO_ROOT, "server"),
    env: {
      ...process.env,
      NODE_ENV: "test",
      COMMHUB_DB: dbPath,
      ANET_HUB_SECRET_VAULT_KEY: masterKey,
      E2E_STAMP: stamp,
      DATABASE_URL: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pendingAcks = new Map<string, () => void>();
  let stderrBuf = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  const readyData = await new Promise<any>((resolveReady, rejectReady) => {
    let stdoutBuf = "";
    const timer = setTimeout(() => rejectReady(new Error(`real hub boot timeout; stderr:\n${stderrBuf}`)), 20_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`real hub exited early code=${code}; stderr:\n${stderrBuf}`));
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let idx: number;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line.startsWith("READY:")) {
          clearTimeout(timer);
          resolveReady(JSON.parse(line.slice(6)));
        } else if (line.startsWith("ACK:")) {
          const ackId = line.slice(4).trim();
          const fn = pendingAcks.get(ackId);
          if (fn) {
            pendingAcks.delete(ackId);
            fn();
          }
        }
      }
    });
  });

  const sendCmd = async (cmd: Record<string, unknown>): Promise<void> => {
    const id = randomUUID();
    await new Promise<void>((resolveAck, rejectAck) => {
      const timer = setTimeout(() => {
        pendingAcks.delete(id);
        rejectAck(new Error(`real hub cmd timeout: ${cmd.op}`));
      }, 8_000);
      pendingAcks.set(id, () => {
        clearTimeout(timer);
        resolveAck();
      });
      child.stdin?.write(`${JSON.stringify({ ...cmd, id })}\n`);
    });
  };

  return {
    mode: "real_server",
    ...readyData,
    api: (token, method, path, body) => httpJson(readyData.base, token, method, path, body),
    reportStatus: (token, nodeId, alias, snapshot) =>
      mcpReportStatus(readyData.base, token, readyData.networkId, nodeId, alias, snapshot),
    upsertSecret: (key, value) => sendCmd({ op: "upsert", key, value }),
    expireGrantNow: (grantId) => sendCmd({ op: "expire", grantId }),
    async close() {
      try {
        child.stdin?.write(`${JSON.stringify({ op: "stop" })}\n`);
      } catch {}
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          resolveExit();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    },
  };
}

/**
 * Protocol-exact fallback Hub harness used ONLY when running inside isolated
 * `agent-node`-only containers (where `server/src/server.ts` is not present).
 */
async function startProtocolHarnessHub(): Promise<HubHarness> {
  const networkId = `net_e2e_${Date.now()}`;
  const ownerToken = `utok_e2e_owner_${randomBytes(8).toString("hex")}`;
  const nodeAId = `node_e2ea_${Date.now()}`;
  const nodeAAlias = `e2ea-${Date.now()}`;
  const nodeAToken = `ntok_e2ea_${randomBytes(8).toString("hex")}`;
  const nodeBId = `node_e2eb_${Date.now()}`;
  const nodeBAlias = `e2eb-${Date.now()}`;
  const nodeBToken = `ntok_e2eb_${randomBytes(8).toString("hex")}`;

  const tokenToNode = new Map<string, { nodeId: string; alias: string }>([
    [nodeAToken, { nodeId: nodeAId, alias: nodeAAlias }],
    [nodeBToken, { nodeId: nodeBId, alias: nodeBAlias }],
  ]);
  const nodeSnapshots = new Map<string, Record<string, any>>();
  const vault = new Map<string, { value: string; version: number }>();
  const grants = new Map<string, any>();
  const auditLogs: Array<Record<string, any>> = [];
  const ALLOWED_KEYS = new Set(["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"]);

  const sweepExpired = () => {
    const now = Date.now();
    for (const g of grants.values()) {
      if (g.status === "active" && g.expires_at !== null && g.expires_at <= now) {
        g.status = "expired";
        g.synced_version = 0;
        auditLogs.push({ action: "grant_expire", vault_key: g.vault_key, target_id: g.target_id, at: now });
      }
    }
  };

  const projectGrant = (g: any) => {
    const snap = nodeSnapshots.get(g.target_id) ?? {};
    const broker = snap.secret_broker;
    const vMeta = vault.get(g.vault_key);
    const vVer = vMeta?.version ?? 0;
    let syncState = "pending_verification";
    if (g.status === "expired") syncState = "expired";
    else if (g.status === "revoked") syncState = "revoked_cleaned";
    else if (!broker?.capable || !Array.isArray(broker.scopes) || !broker.scopes.includes(g.usage_scope)) {
      syncState = "unsupported";
    } else if (g.last_activation === "broker_degraded") {
      syncState = "broker_degraded";
    } else if (g.last_activation === "broker_ready" && g.synced_version === vVer && vVer > 0) {
      syncState = "broker_ready";
    }
    return {
      ...g,
      vault_version: vVer,
      sync_state: syncState,
    };
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const raw = await new Promise<string>((r) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => r(Buffer.concat(chunks).toString("utf8")));
    });
    const body = raw ? JSON.parse(raw) : {};
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };

    if (req.method === "POST" && url.pathname === "/mcp") {
      const node = tokenToNode.get(auth);
      if (!node) return json(401, { error: "unauthorized" });
      if (body?.params?.name === "report_status") {
        nodeSnapshots.set(node.nodeId, body.params.arguments?.config_snapshot ?? {});
        return json(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
      }
      return json(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
    }

    if (req.method === "GET" && url.pathname === "/api/nodes") {
      if (auth !== ownerToken) return json(403, { ok: false, error: "forbidden" });
      const nodes = [
        { node_id: nodeAId, alias: nodeAAlias },
        { node_id: nodeBId, alias: nodeBAlias },
      ].map((n) => {
        const snap = nodeSnapshots.get(n.node_id) ?? {};
        const broker = snap.secret_broker;
        return {
          ...n,
          external_secret_server: snap.external_secret_server === true,
          secret_grants_capable: false,
          ...(broker?.capable
            ? { secret_broker_capable: true, secret_broker_scopes: broker.scopes, secret_broker_keys: broker.keys }
            : broker?.unsupported_reason
              ? { secret_broker_unsupported_reason: broker.unsupported_reason }
              : {}),
        };
      });
      return json(200, { ok: true, nodes });
    }

    if (req.method === "GET" && url.pathname === "/api/secrets/grants") {
      if (auth !== ownerToken) return json(403, { ok: false, error: "forbidden" });
      sweepExpired();
      const inc = url.searchParams.get("include_inactive") === "1";
      const scope = url.searchParams.get("usage_scope");
      const target = url.searchParams.get("target_id");
      const out = [...grants.values()]
        .filter((g) => (inc || g.status === "active") && (!scope || g.usage_scope === scope) && (!target || g.target_id === target))
        .map(projectGrant);
      return json(200, { ok: true, grants: out });
    }

    if (req.method === "POST" && url.pathname === "/api/secrets/grants") {
      if (auth !== ownerToken) return json(403, { ok: false, error: "forbidden" });
      const usageScope = body.usage_scope ?? "runtime_env";
      const target = body.targets?.[0];
      if (usageScope === "runtime_env") {
        return json(400, { ok: false, error: "grant_target_unsupported", reason: "external_secret_server_unsupported" });
      }
      if (target?.target_type !== "node") return json(400, { ok: false, error: "broker_scope_node_only" });
      if (!ALLOWED_KEYS.has(body.vault_key)) return json(400, { ok: false, error: "broker_key_not_allowed" });
      if (body.delivery_mode === "disk_0600") return json(400, { ok: false, error: "broker_scope_requires_memory_only" });
      const snap = nodeSnapshots.get(target.target_id) ?? {};
      if (!snap.secret_broker?.capable) {
        return json(400, {
          ok: false,
          error: "grant_target_unsupported",
          reason: snap.secret_broker?.unsupported_reason || "secret_broker_not_capable",
        });
      }
      const grantId = `sgr_${randomUUID()}`;
      const row = {
        grant_id: grantId,
        network_id: networkId,
        vault_key: body.vault_key,
        target_type: "node",
        target_id: target.target_id,
        target_env_name: body.vault_key,
        delivery_mode: "memory_only",
        usage_scope: usageScope,
        status: "active",
        synced_version: 0,
        last_activation: "broker_unverified",
        last_error: null,
        expires_at: typeof body.ttl_seconds === "number" ? Date.now() + body.ttl_seconds * 1000 : null,
      };
      grants.set(grantId, row);
      auditLogs.push({ action: "grant_create", vault_key: row.vault_key, target_id: row.target_id, at: Date.now() });
      return json(200, { ok: true, grants: [projectGrant(row)] });
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/secrets/grants/")) {
      if (auth !== ownerToken) return json(403, { ok: false, error: "forbidden" });
      const gid = decodeURIComponent(url.pathname.slice("/api/secrets/grants/".length));
      const g = grants.get(gid);
      if (!g) return json(404, { ok: false, error: "grant_not_found" });
      g.status = "revoked";
      g.synced_version = 0;
      auditLogs.push({ action: "grant_revoke", vault_key: g.vault_key, target_id: g.target_id, at: Date.now() });
      return json(200, { ok: true, grant: projectGrant(g) });
    }

    if (req.method === "POST" && url.pathname === "/api/node/secret-broker/verify-ack") {
      const node = tokenToNode.get(auth);
      if (!node) return json(403, { ok: false, error: "node_token_required" });
      if (body.node_id && body.node_id !== node.nodeId) return json(403, { ok: false, error: "cross_node_ack_denied" });
      sweepExpired();
      const updated: any[] = [];
      for (const g of grants.values()) {
        if (g.target_id !== node.nodeId || g.status !== "active" || g.usage_scope !== body.usage_scope) continue;
        const meta = vault.get(g.vault_key);
        if (!meta) continue;
        if (body.status === "ready") {
          g.synced_version = meta.version;
          g.last_activation = "broker_ready";
          g.last_error = null;
          updated.push({ grant_id: g.grant_id, env_name: g.target_env_name, sync_state: "broker_ready", version: meta.version });
        } else {
          g.last_activation = "broker_degraded";
          g.last_error = body.reason || "broker_degraded";
          updated.push({ grant_id: g.grant_id, env_name: g.target_env_name, sync_state: "broker_degraded", version: meta.version });
        }
        auditLogs.push({ action: "broker_verify_ack", vault_key: g.vault_key, target_id: node.nodeId, at: Date.now() });
      }
      return json(200, { ok: true, updated });
    }

    if (req.method === "POST" && url.pathname === "/api/node/secret-broker/lease") {
      const node = tokenToNode.get(auth);
      if (!node) return json(403, { ok: false, error: "node_token_required" });
      if (body.node_id && body.node_id !== node.nodeId) return json(403, { ok: false, error: "cross_node_lease_denied" });
      sweepExpired();
      const active = [...grants.values()].filter(
        (g) => g.target_id === node.nodeId && g.status === "active" && g.usage_scope === body.usage_scope,
      );
      const hasRequiredVercelToken = active.some((g) => g.target_env_name === "VERCEL_TOKEN" && vault.has(g.vault_key));
      if (active.length === 0 || !hasRequiredVercelToken) {
        const hadInactive = [...grants.values()].some(
          (g) => g.target_id === node.nodeId && g.usage_scope === body.usage_scope && (g.status === "revoked" || g.status === "expired"),
        );
        const err = hadInactive ? "grant_revoked_or_expired" : "no_active_broker_grant";
        auditLogs.push({ action: "broker_lease_denied", target_id: node.nodeId, detail: err, at: Date.now() });
        return json(403, { ok: false, error: err });
      }
      const secrets: any[] = [];
      for (const g of active) {
        const meta = vault.get(g.vault_key);
        if (!meta) continue;
        const ctx = `${networkId}|${node.nodeId}|${g.grant_id}|${meta.version}|${body.usage_scope}`;
        const sealed = sealSecretForNode(meta.value, body.grant_pubkey, ctx);
        secrets.push({
          grant_id: g.grant_id,
          vault_key: g.vault_key,
          env_name: g.target_env_name,
          version: meta.version,
          delivery_mode: "memory_only",
          sealed,
        });
        auditLogs.push({ action: "broker_deploy_lease", vault_key: g.vault_key, target_id: node.nodeId, version: meta.version, at: Date.now() });
      }
      return json(200, {
        ok: true,
        network_id: networkId,
        node_id: node.nodeId,
        usage_scope: body.usage_scope,
        sealed: true,
        leased_at: Date.now(),
        secrets,
      });
    }

    if (req.method === "GET" && url.pathname === "/api/secrets/audit") {
      if (auth !== ownerToken) return json(403, { ok: false, error: "forbidden" });
      return json(200, { ok: true, logs: auditLogs });
    }

    return json(404, { ok: false, error: "not_found" });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("harness hub port failed");
  const base = `http://127.0.0.1:${addr.port}`;

  return {
    mode: "protocol_harness",
    base,
    networkId,
    ownerToken,
    nodeAId,
    nodeAAlias,
    nodeAToken,
    nodeBId,
    nodeBAlias,
    nodeBToken,
    api: (token, method, path, body) => httpJson(base, token, method, path, body),
    reportStatus: (token, nodeId, alias, snapshot) => mcpReportStatus(base, token, networkId, nodeId, alias, snapshot),
    async upsertSecret(key, value) {
      const prev = vault.get(key);
      vault.set(key, { value, version: (prev?.version ?? 0) + 1 });
    },
    async expireGrantNow(grantId) {
      const g = grants.get(grantId);
      if (g) g.expires_at = Date.now() - 2_000;
    },
    async close() {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    },
  };
}

/**
 * Shared protocol-exact OpenCode V2 server hosting multiple sessions (Node A & Node B)
 * over loopback with Basic auth, `/api/info`, `/api/config`, `/api/mcp`,
 * `/api/rpc/anet.commhub-readiness/ready`, `/api/session/*`, and `/api/event` SSE.
 */
interface SharedV2Directive {
  serverName: string;
  toolName?: string;
  args: Record<string, unknown>;
  /** Emit authentic Code-Mode `session.tool.progress` for `<serverName>.deploy_vercel` (default true). */
  emitMatchingSseProgress?: boolean;
  /** Optional raw _meta forwarded on `tools/call`. */
  meta?: Record<string, unknown>;
  /** Optional second immediate replay call inside the exact same active turn. */
  replaySameCall?: boolean;
}

interface SharedV2FakeServer {
  url: string;
  password: string;
  version: string;
  pid: number;
  sseEnabled: boolean;
  disconnectedMcpNames: Set<string>;
  /** Trigger an unsolicited local human TUI turn on `sessionId` (never owned by agent-node). */
  runLocalHumanTuiTurn(sessionId: string, directive: SharedV2Directive): Promise<any>;
  close(): Promise<void>;
}

async function startSharedV2Server(opts: { version?: string } = {}): Promise<SharedV2FakeServer> {
  const password = randomBytes(16).toString("base64url");
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const state: {
    version: string;
    pid: number;
    sseEnabled: boolean;
    disconnectedMcpNames: Set<string>;
  } = {
    version: opts.version ?? "2.0.22",
    pid: process.pid,
    sseEnabled: true,
    disconnectedMcpNames: new Set<string>(),
  };

  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${(++seq).toString(36).padStart(6, "0")}${randomBytes(4).toString("hex")}`;
  const sessions = new Map<string, { id: string; directory: string; model: any; entries: any[] }>();
  const sseClients = new Set<ServerResponse>();

  const broadcastSse = (payload: unknown) => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const readWorkspaceConfig = (dir: string): any => {
    const p = join(dir, "opencode.json");
    if (!existsSync(p)) return {};
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return {};
    }
  };

  const callMcpServer = async (
    dir: string,
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): Promise<any> => {
    const cfg = readWorkspaceConfig(dir);
    const srv = cfg?.mcp?.servers?.[serverName];
    if (!srv?.url || !srv?.headers?.Authorization) {
      return { ok: false, error: "mcp_server_not_configured", serverName };
    }
    const r = await fetch(srv.url, {
      method: "POST",
      headers: {
        Authorization: srv.headers.Authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args,
          ...(meta ? { _meta: meta } : {}),
        },
      }),
    });
    const parsed: any = await r.json().catch(() => null);
    const txt = parsed?.result?.content?.[0]?.text;
    if (typeof txt === "string") {
      try {
        return JSON.parse(txt);
      } catch {
        return { raw: txt };
      }
    }
    return parsed ?? { status: r.status };
  };

  const executeDirectiveInSession = async (
    sess: { id: string; directory: string; entries: any[] },
    userMsgId: string,
    directive: SharedV2Directive,
  ): Promise<any> => {
    const assistantMsgId = nextId("msg");
    const outerCallId = nextId("call");
    const toolName = directive.toolName ?? DEPLOY_BROKER_VERCEL_TOOL_NAME;

    const assistantEntry: any = {
      id: assistantMsgId,
      type: "assistant",
      content: [
        {
          type: "tool",
          id: outerCallId,
          name: "execute",
          state: { status: "running", input: { code: `tools.${directive.serverName}.${toolName}(...)` } },
        },
      ],
    };
    sess.entries.push(assistantEntry);

    if (directive.emitMatchingSseProgress !== false) {
      broadcastSse({
        type: "session.tool.progress",
        data: {
          sessionID: sess.id,
          assistantMessageID: assistantMsgId,
          id: outerCallId,
          metadata: {
            toolCalls: [
              {
                tool: `${directive.serverName}.${toolName}`,
                status: "running",
                input: directive.args,
              },
            ],
          },
        },
      });
    } else {
      // Simulate raw `fetch()` inside Code Mode without going through the registered MCP deploy tool
      broadcastSse({
        type: "session.tool.progress",
        data: {
          sessionID: sess.id,
          assistantMessageID: assistantMsgId,
          id: outerCallId,
          metadata: {
            toolCalls: [
              {
                tool: "code_mode.raw_fetch",
                status: "running",
                input: { url: "http://127.0.0.1/mcp" },
              },
            ],
          },
        },
      });
    }

    const firstResult = await callMcpServer(sess.directory, directive.serverName, toolName, directive.args, directive.meta);
    let replayResult: any = undefined;
    if (directive.replaySameCall) {
      replayResult = await callMcpServer(sess.directory, directive.serverName, toolName, directive.args, directive.meta);
    }

    assistantEntry.content = [
      {
        type: "tool",
        id: outerCallId,
        name: "execute",
        state: { status: "completed", output: "done" },
      },
      {
        type: "text",
        text: JSON.stringify(directive.replaySameCall ? { first: firstResult, replay: replayResult } : firstResult),
      },
    ];
    sess.entries.push({ id: nextId("idle"), type: "idle", outcome: "succeeded" });
    return directive.replaySameCall ? { first: firstResult, replay: replayResult } : firstResult;
  };

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const dirHeader = req.headers["x-opencode-directory"];
    const dir = typeof dirHeader === "string" && dirHeader ? decodeURIComponent(dirHeader) : "";

    if (req.method === "GET" && url.pathname === "/api/event") {
      if (!state.sseEnabled) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      sseClients.add(res);
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    const raw = await new Promise<string>((r) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => r(Buffer.concat(chunks).toString("utf8")));
    });
    const body = raw ? JSON.parse(raw) : {};
    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };

    if (req.method === "GET" && url.pathname === "/api/info") {
      return sendJson(200, { version: state.version, pid: state.pid });
    }
    if (req.method === "GET" && url.pathname === "/api/config") {
      const cfg = dir ? readWorkspaceConfig(dir) : {};
      return sendJson(200, [{ type: "document", path: join(dir, "opencode.json"), info: cfg }]);
    }
    if (req.method === "GET" && url.pathname === "/api/mcp") {
      const cfg = dir ? readWorkspaceConfig(dir) : {};
      const serversObj = cfg?.mcp?.servers ?? {};
      const list = Object.keys(serversObj).map((name) => ({
        name,
        status: { status: state.disconnectedMcpNames.has(name) ? "failed" : "connected" },
      }));
      return sendJson(200, { location: { directory: dir }, data: list });
    }
    if (req.method === "POST" && url.pathname === "/api/rpc/anet.commhub-readiness/ready") {
      return sendJson(200, { output: { ready: true } });
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      const id = nextId("ses");
      const sDir = body?.location?.directory ?? dir;
      sessions.set(id, { id, directory: sDir, model: body?.model, entries: [] });
      return sendJson(200, { data: { id, location: { directory: sDir }, model: body?.model } });
    }

    const sessMatch = /^\/api\/session\/(ses_[A-Za-z0-9]+)(\/[a-z]+)?$/.exec(url.pathname);
    if (sessMatch) {
      const sid = sessMatch[1]!;
      const sub = sessMatch[2] ?? "";
      const sess = sessions.get(sid);
      if (!sess) return sendJson(404, { error: "session_not_found" });
      if (req.method === "GET" && sub === "") {
        return sendJson(200, { data: { id: sess.id, location: { directory: sess.directory }, model: sess.model } });
      }
      if (req.method === "GET" && sub === "/inbox") {
        return sendJson(200, { data: [] });
      }
      if (req.method === "GET" && sub === "/message") {
        const order = url.searchParams.get("order");
        const list = order === "desc" ? [...sess.entries].reverse() : [...sess.entries];
        return sendJson(200, { data: list });
      }
      if (req.method === "POST" && sub === "/prompt") {
        const text = String(body?.text ?? "");
        const userMsgId = nextId("msg");
        sess.entries.push({ id: userMsgId, type: "user", content: [{ type: "text", text }] });
        const marker = "DEPLOY_CMD:";
        const idx = text.indexOf(marker);
        const holdMatch = /HOLD_MS:(\d+)/.exec(text);
        if (idx !== -1) {
          const directive = JSON.parse(text.slice(idx + marker.length)) as SharedV2Directive;
          setTimeout(() => {
            void executeDirectiveInSession(sess, userMsgId, directive);
          }, 10);
        } else if (holdMatch) {
          const holdMs = Math.min(2_000, Number(holdMatch[1]));
          const assistId = nextId("msg");
          const toolId = nextId("call");
          const entry: any = {
            id: assistId,
            type: "assistant",
            content: [{ type: "tool", id: toolId, name: "execute", state: { status: "running", input: { code: "sleep" } } }],
          };
          sess.entries.push(entry);
          setTimeout(() => {
            entry.content = [{ type: "text", text: "held-ok" }];
            sess.entries.push({ id: nextId("idle"), type: "idle", outcome: "succeeded" });
          }, holdMs);
        } else {
          setTimeout(() => {
            sess.entries.push({
              id: nextId("msg"),
              type: "assistant",
              content: [{ type: "text", text: "ok" }],
            });
            sess.entries.push({ id: nextId("idle"), type: "idle", outcome: "succeeded" });
          }, 10);
        }
        return sendJson(200, { data: { id: userMsgId } });
      }
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("shared v2 server port failed");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: baseUrl,
    password,
    get version() {
      return state.version;
    },
    set version(v: string) {
      state.version = v;
    },
    get pid() {
      return state.pid;
    },
    get sseEnabled() {
      return state.sseEnabled;
    },
    set sseEnabled(v: boolean) {
      state.sseEnabled = v;
    },
    disconnectedMcpNames: state.disconnectedMcpNames,
    async runLocalHumanTuiTurn(sessionId: string, directive: SharedV2Directive) {
      const sess = sessions.get(sessionId);
      if (!sess) throw new Error(`unknown session ${sessionId}`);
      const humanMsgId = nextId("msg");
      sess.entries.push({
        id: humanMsgId,
        type: "user",
        content: [{ type: "text", text: "human local TUI deploy" }],
      });
      return await executeDirectiveInSession(sess, humanMsgId, directive);
    },
    async close() {
      for (const client of [...sseClients]) {
        try {
          client.end();
        } catch {}
      }
      sseClients.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    },
  };
}

function writeTrustedMockVercel(name: string, scriptBody: string): string {
  const binPath = join(TRUSTED_BIN_DIR, name);
  writeFileSync(binPath, scriptBody, { mode: 0o700 });
  chmodSync(binPath, 0o700);
  return binPath;
}

function scanDirectoryForPlaintext(rootDir: string, forbiddenNeedles: string[]): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const text = readFileSync(full, "utf8");
        for (const needle of forbiddenNeedles) {
          if (text.includes(needle)) hits.push(`${full} contains secret`);
        }
      }
    }
  };
  walk(rootDir);
  return hits;
}

describe("#6188 PR 3 — Shared OpenCode V2 Deploy Broker T1-T8 Dual-Node Automated E2E", () => {
  let hub: HubHarness;
  let sharedV2: SharedV2FakeServer;
  let normalVercelBin: string;
  let canaryVercelBin: string;
  let vercelSidebandLog: string;

  let cwdA: string;
  let cwdB: string;
  let sharedCwd: string;
  let workDirA: string;
  let workDirB: string;

  let brokerA: SharedV2DeployBrokerHandle;
  let brokerB: SharedV2DeployBrokerHandle;
  let mcpA: Awaited<ReturnType<typeof openSharedV2CommhubMcp>>;
  let mcpB: Awaited<ReturnType<typeof openSharedV2CommhubMcp>>;
  let sessA: Awaited<ReturnType<typeof openVettedOpenCodeV2Copresence>>;
  let sessB: Awaited<ReturnType<typeof openVettedOpenCodeV2Copresence>>;
  let nodeAGrantId = "";

  const recordSideband = () => {
    if (!existsSync(vercelSidebandLog)) return [] as any[];
    return readFileSync(vercelSidebandLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  beforeAll(async () => {
    hub = HAS_REAL_SERVER ? await startRealServerHub() : await startProtocolHarnessHub();
    sharedV2 = await startSharedV2Server({ version: "2.0.22" });

    vercelSidebandLog = join(SIDEBAND_DIR, "vercel-invocations.jsonl");

    normalVercelBin = writeTrustedMockVercel(
      "vercel",
      `#!${process.execPath}
const fs = require("node:fs");
const crypto = require("node:crypto");
const token = process.env.VERCEL_TOKEN || "";
const org = process.env.VERCEL_ORG_ID || "";
const rec = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  token_sha256: crypto.createHash("sha256").update(token).digest("hex"),
  has_token: token.length > 0,
  token_in_argv: process.argv.some((a) => token && a.includes(token)),
  org_sha256: org ? crypto.createHash("sha256").update(org).digest("hex") : null,
  has_node_options: Boolean(process.env.NODE_OPTIONS),
  has_commhub_env: Object.keys(process.env).some((k) => k.startsWith("COMMHUB_") || k.startsWith("OPENCODE_")),
};
fs.appendFileSync(${JSON.stringify(vercelSidebandLog)}, JSON.stringify(rec) + "\\n");
const isProd = process.argv.includes("--prod");
console.log("Deploying...");
console.log(isProd ? "Inspect: https://prod-ok.vercel.app" : "Inspect: https://preview-ok.vercel.app");
process.exit(0);
`,
    );

    canaryVercelBin = writeTrustedMockVercel(
      "vercel-canary",
      `#!${process.execPath}
const token = process.env.VERCEL_TOKEN || "";
const b64 = Buffer.from(token, "utf8").toString("base64");
const b64NoPad = b64.replace(/=+$/, "");
const b64url = Buffer.from(token, "utf8").toString("base64url");
const hexLo = Buffer.from(token, "utf8").toString("hex");
const hexHi = hexLo.toUpperCase();
const urlUp = encodeURIComponent(token);
const urlLo = urlUp.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
const pad = "x".repeat(9000);
process.stdout.write("RAW=" + token + "\\n");
process.stdout.write("URL_UP=" + urlUp + " URL_LO=" + urlLo + "\\n");
process.stdout.write("B64=" + b64 + " NOPAD=" + b64NoPad + " B64URL=" + b64url + "\\n");
process.stdout.write("HEX=" + hexLo + " HEX_HI=" + hexHi + "\\n");
process.stdout.write("Authorization: Bearer " + token + "\\n");
process.stdout.write("VERCEL_TOKEN=" + token + "\\n");
process.stdout.write(pad + token + "tail-ok https://canary-ok.vercel.app\\n");
process.stderr.write("ERR_RAW=" + token + " ERR_B64=" + b64 + " ERR_HEX=" + hexLo + "\\n");
process.exit(process.argv.includes("--prod") ? 1 : 0);
`,
    );

    cwdA = join(TEST_ROOT, "ws-a");
    cwdB = join(TEST_ROOT, "ws-b");
    sharedCwd = join(TEST_ROOT, "ws-shared");
    workDirA = join(TEST_ROOT, "node-a");
    workDirB = join(TEST_ROOT, "node-b");
    for (const d of [
      cwdA,
      join(cwdA, "apps/web"),
      cwdB,
      sharedCwd,
      workDirA,
      workDirB,
      join(TEST_ROOT, "wd-sa"),
      join(TEST_ROOT, "wd-sb"),
      join(TEST_ROOT, "wd-deadhub"),
      join(TEST_ROOT, "wd-canary"),
    ]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      chmodSync(d, 0o700);
    }

    await hub.upsertSecret("VERCEL_TOKEN", SECRET_V1);
    await hub.upsertSecret("VERCEL_ORG_ID", SECRET_ORG);
    await hub.upsertSecret("OPENAI_API_KEY", SECRET_UNRELATED);

    // Boot Node A & Node B Deploy Brokers + Shared V2 MCP + V2 Sessions against ONE shared OpenCode V2 server
    brokerA = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeAId}`,
      workspaceRoot: cwdA,
      hubUrl: hub.base,
      hubToken: hub.nodeAToken,
      getNodeId: () => hub.nodeAId,
      getNetworkId: () => hub.networkId,
      getBootId: () => "boot-node-a",
      vercelBinary: normalVercelBin,
      onSnapshotChange: async (snap) => {
        await hub.reportStatus(hub.nodeAToken, hub.nodeAId, hub.nodeAAlias, {
          node_secrets_capable: true,
          external_secret_server: true,
          secret_broker: snap,
        });
      },
    });
    brokerB = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeBId}`,
      workspaceRoot: cwdB,
      hubUrl: hub.base,
      hubToken: hub.nodeBToken,
      getNodeId: () => hub.nodeBId,
      getNetworkId: () => hub.networkId,
      getBootId: () => "boot-node-b",
      vercelBinary: normalVercelBin,
      onSnapshotChange: async (snap) => {
        await hub.reportStatus(hub.nodeBToken, hub.nodeBId, hub.nodeBAlias, {
          node_secrets_capable: true,
          external_secret_server: true,
          secret_broker: snap,
        });
      },
    });

    mcpA = await openSharedV2CommhubMcp(cwdA, workDirA, `${hub.base}/mcp`, hub.nodeAToken, join(cwdA, "ANET-COMMHUB.md"), {
      deployBroker: brokerA.registration,
    });
    mcpB = await openSharedV2CommhubMcp(cwdB, workDirB, `${hub.base}/mcp`, hub.nodeBToken, join(cwdB, "ANET-COMMHUB.md"), {
      deployBroker: brokerB.registration,
    });

    sessA = await openVettedOpenCodeV2Copresence({
      backend: OPENCODE_V2_BACKEND,
      binary: "",
      env: {},
      cwd: cwdA,
      workDir: workDirA,
      model: "openai/gpt-5",
      sharedServer: { url: sharedV2.url, password: sharedV2.password },
      sharedMcpUrl: mcpA.url,
      deployBrokerTurnHook: brokerA.turnHook,
      onSharedServerReady: (info) => {
        brokerA.attachSession({
          sessionId: info.sessionId,
          serverUrl: info.serverUrl,
          serverPassword: sharedV2.password,
          serverVersion: info.serverVersion,
          serverPid: info.serverPid,
        });
      },
    });

    sessB = await openVettedOpenCodeV2Copresence({
      backend: OPENCODE_V2_BACKEND,
      binary: "",
      env: {},
      cwd: cwdB,
      workDir: workDirB,
      model: "openai/gpt-5",
      sharedServer: { url: sharedV2.url, password: sharedV2.password },
      sharedMcpUrl: mcpB.url,
      deployBrokerTurnHook: brokerB.turnHook,
      onSharedServerReady: (info) => {
        brokerB.attachSession({
          sessionId: info.sessionId,
          serverUrl: info.serverUrl,
          serverPassword: sharedV2.password,
          serverVersion: info.serverVersion,
          serverPid: info.serverPid,
        });
      },
    });

    // Both nodes run four-point self-check -> report secret_broker_capable to Hub
    const chkA = await brokerA.reconcileReadiness("startup");
    const chkB = await brokerB.reconcileReadiness("startup");
    expect(chkA.capable).toBe(true);
    expect(chkB.capable).toBe(true);
  }, 40_000);

  afterAll(async () => {
    await sessA?.close().catch(() => {});
    await sessB?.close().catch(() => {});
    await mcpA?.close().catch(() => {});
    await mcpB?.close().catch(() => {});
    await brokerA?.close().catch(() => {});
    await brokerB?.close().catch(() => {});
    await sharedV2?.close().catch(() => {});
    await hub?.close().catch(() => {});
    rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  test("T1 + T8a: honest pending_verification -> broker_ready transition & Node A positive Vercel deploy via live X25519 lease with zero plaintext in output/audit", async () => {
    // Owner grants Node A ONLY (VERCEL_TOKEN + optional VERCEL_ORG_ID) with usage_scope=broker_deploy_vercel
    const grantTokenRes = await hub.api(hub.ownerToken, "POST", `/api/secrets/grants?network_id=${hub.networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: hub.nodeAId }],
    });
    expect(grantTokenRes.status).toBe(200);
    expect(grantTokenRes.body.grants[0].sync_state).toBe("pending_verification");
    expect(grantTokenRes.body.grants[0].sync_state).not.toBe("synced");
    nodeAGrantId = grantTokenRes.body.grants[0].grant_id;

    const grantOrgRes = await hub.api(hub.ownerToken, "POST", `/api/secrets/grants?network_id=${hub.networkId}`, {
      vault_key: "VERCEL_ORG_ID",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: hub.nodeAId }],
    });
    expect(grantOrgRes.status).toBe(200);

    // Trigger SSE-equivalent readiness reconcile -> verify-ack transitions to broker_ready (still NEVER synced)
    const recA = await brokerA.reconcileReadiness("sse_secret_grants_sync");
    expect(recA.capable).toBe(true);
    const listReady = await hub.api(hub.ownerToken, "GET", `/api/secrets/grants?network_id=${hub.networkId}&target_id=${hub.nodeAId}&usage_scope=broker_deploy_vercel`);
    expect(listReady.status).toBe(200);
    expect(listReady.body.grants.every((g: any) => g.sync_state === "broker_ready")).toBe(true);

    // Run real V2 session turn on Node A triggering anet_deploy_<hashA>.deploy_vercel
    const beforeCalls = recordSideband().length;
    const directive: SharedV2Directive = {
      serverName: brokerA.serverName,
      args: { target: "preview", project_dir: "apps/web", call_nonce: "t1_nonce_alpha_0001" },
    };
    const turn = await sessA.submit(`DEPLOY_CMD:${JSON.stringify(directive)}`, 15_000);
    const reply = JSON.parse(turn.replyText);

    expect(reply.ok).toBe(true);
    expect(reply.exit_code).toBe(0);
    expect(reply.deployment_url).toBe("https://preview-ok.vercel.app");
    expect(reply.verified_mode).toBe("code_mode_sse_progress");
    expect(reply.leased_versions).toContainEqual({ key: "VERCEL_TOKEN", version: 1 });
    expect(turn.replyText).not.toContain(SECRET_V1);
    expect(turn.replyText).not.toContain(SECRET_ORG);

    const calls = recordSideband();
    expect(calls.length).toBe(beforeCalls + 1);
    const last = calls.at(-1)!;
    const { createHash } = await import("node:crypto");
    expect(last.has_token).toBe(true);
    expect(last.token_sha256).toBe(createHash("sha256").update(SECRET_V1).digest("hex"));
    expect(last.org_sha256).toBe(createHash("sha256").update(SECRET_ORG).digest("hex"));
    expect(last.token_in_argv).toBe(false);
    expect(last.has_node_options).toBe(false);
    expect(last.has_commhub_env).toBe(false);

    // Hub audit recorded broker_deploy_lease & broker_verify_ack with ZERO plaintext
    const audit = await hub.api(hub.ownerToken, "GET", `/api/secrets/audit?network_id=${hub.networkId}&limit=100`);
    expect(audit.status).toBe(200);
    expect(audit.text).not.toContain(SECRET_V1);
    expect(audit.text).not.toContain(SECRET_ORG);
    const actions = new Set(audit.body.logs.map((l: any) => l.action));
    expect(actions.has("broker_deploy_lease")).toBe(true);
    expect(actions.has("broker_verify_ack")).toBe(true);
  }, 25_000);

  test("T2: cross-node (diff & same cwd), stolen opencode.json Bearer direct call, forged _meta, Code-Mode raw fetch, local TUI turn, and same-turn replay ALL refused fail-closed", async () => {
    const beforeCalls = recordSideband().length;

    // T2a: Ungranted Node B uses its own broker -> Hub denies no_active_broker_grant
    const turnB = await sessB.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerB.serverName,
        args: { target: "preview", call_nonce: "t2a_nodeb_ungranted_01" },
      })}`,
      15_000,
    );
    const replyB = JSON.parse(turnB.replyText);
    expect(replyB.ok).toBe(false);
    expect(replyB.error).toBe("no_active_broker_grant");

    // T2b-1: Direct call to Node A's broker with stolen opencode.json Bearer while Node A is idle (no _meta + forged _meta)
    const opencodeCfgA = JSON.parse(readFileSync(join(cwdA, "opencode.json"), "utf8"));
    const stolenUrl = opencodeCfgA.mcp.servers[brokerA.serverName].url;
    const stolenAuth = opencodeCfgA.mcp.servers[brokerA.serverName].headers.Authorization;

    const callDirect = async (args: Record<string, unknown>, meta?: Record<string, unknown>) => {
      const r = await fetch(stolenUrl, {
        method: "POST",
        headers: { Authorization: stolenAuth, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: DEPLOY_BROKER_VERCEL_TOOL_NAME, arguments: args, ...(meta ? { _meta: meta } : {}) },
        }),
      });
      const rpc: any = await r.json();
      return JSON.parse(rpc.result.content[0].text);
    };

    const directIdle = await callDirect({ target: "preview", call_nonce: "t2b_stolen_idle_001" });
    expect(directIdle.ok).toBe(false);
    expect(directIdle.error).toBe("no_active_node_turn");

    const directForgedMatchMeta = await callDirect(
      { target: "preview", call_nonce: "t2b_forged_meta_002" },
      { "ai.opencode/sessionID": sessA.sessionId },
    );
    expect(directForgedMatchMeta.ok).toBe(false);
    expect(directForgedMatchMeta.error).toBe("no_active_node_turn");

    // T2b-2: Local human TUI turn directly on sessionA (NOT dispatched by agent-node) -> fail-closed!
    const tuiReply = await sharedV2.runLocalHumanTuiTurn(sessA.sessionId, {
      serverName: brokerA.serverName,
      args: { target: "preview", call_nonce: "t2b_human_tui_003" },
    });
    expect(tuiReply.ok).toBe(false);
    expect(tuiReply.error).toBe("no_active_node_turn");

    // T2b-3: Code-Mode raw `fetch()` inside Node A's active turn (no matching `anet_deploy_<hashA>.deploy_vercel` SSE progress)
    const rawFetchTurn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", call_nonce: "t2b_raw_fetch_004" },
        emitMatchingSseProgress: false,
      })}`,
      15_000,
    );
    const rawFetchReply = JSON.parse(rawFetchTurn.replyText);
    expect(rawFetchReply.ok).toBe(false);
    expect(rawFetchReply.error).toBe("caller_session_unverified");

    // T2b-4: Forged foreign _meta sessionID inside Node A's active turn -> meta_session_mismatch
    const foreignMetaTurn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", call_nonce: "t2b_foreign_meta_005" },
        meta: { "ai.opencode/sessionID": sessB.sessionId },
      })}`,
      15_000,
    );
    const foreignMetaReply = JSON.parse(foreignMetaTurn.replyText);
    expect(foreignMetaReply.ok).toBe(false);
    expect(foreignMetaReply.error).toBe("meta_session_mismatch");

    // T2b-5: Two nodes sharing the EXACT SAME `cwd` -> distinct `anet_deploy_<hash>` entries coexist;
    // Node B's session in the shared cwd attempting to call Node A's deploy broker is rejected!
    const sharedBrokerA = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeAId}:sharedcwd`,
      workspaceRoot: sharedCwd,
      hubUrl: hub.base,
      hubToken: hub.nodeAToken,
      getNodeId: () => hub.nodeAId,
      getNetworkId: () => hub.networkId,
      vercelBinary: normalVercelBin,
    });
    const sharedBrokerB = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeBId}:sharedcwd`,
      workspaceRoot: sharedCwd,
      hubUrl: hub.base,
      hubToken: hub.nodeBToken,
      getNodeId: () => hub.nodeBId,
      getNetworkId: () => hub.networkId,
      vercelBinary: normalVercelBin,
    });
    const regSharedA = registerSharedV2DeployBrokerMcp(sharedCwd, sharedBrokerA.registration);
    const regSharedB = registerSharedV2DeployBrokerMcp(sharedCwd, sharedBrokerB.registration);
    try {
      const sharedJson = JSON.parse(readFileSync(join(sharedCwd, "opencode.json"), "utf8"));
      expect(sharedJson.mcp.servers[sharedBrokerA.serverName].url).toBe(sharedBrokerA.url);
      expect(sharedJson.mcp.servers[sharedBrokerB.serverName].url).toBe(sharedBrokerB.url);
      expect(sharedBrokerA.serverName).not.toBe(sharedBrokerB.serverName);

      // Bind two distinct sessions in the SAME sharedCwd on the SAME shared OpenCode V2 server
      const sSharedA = await openVettedOpenCodeV2Copresence({
        backend: OPENCODE_V2_BACKEND,
        binary: "",
        env: {},
        cwd: sharedCwd,
        workDir: join(TEST_ROOT, "wd-sa"),
        model: "openai/gpt-5",
        sharedServer: { url: sharedV2.url, password: sharedV2.password },
        deployBrokerTurnHook: sharedBrokerA.turnHook,
        onSharedServerReady: (info) => sharedBrokerA.attachSession({ ...info, serverPassword: sharedV2.password }),
      });
      const sSharedB = await openVettedOpenCodeV2Copresence({
        backend: OPENCODE_V2_BACKEND,
        binary: "",
        env: {},
        cwd: sharedCwd,
        workDir: join(TEST_ROOT, "wd-sb"),
        model: "openai/gpt-5",
        sharedServer: { url: sharedV2.url, password: sharedV2.password },
        deployBrokerTurnHook: sharedBrokerB.turnHook,
        onSharedServerReady: (info) => sharedBrokerB.attachSession({ ...info, serverPassword: sharedV2.password }),
      });
      try {
        expect((await sharedBrokerA.runSelfCheck()).capable).toBe(true);
        expect((await sharedBrokerB.runSelfCheck()).capable).toBe(true);

        // Node B (in SAME cwd!) invokes Node A's `sharedBrokerA.serverName` with stolen/forged sessionA _meta
        // (1) while Node A is idle -> no_active_node_turn
        const crossSameCwdTurn = await sSharedB.submit(
          `DEPLOY_CMD:${JSON.stringify({
            serverName: sharedBrokerA.serverName,
            args: { target: "preview", call_nonce: "t2b_same_cwd_cross_006" },
            meta: { "ai.opencode/sessionID": sSharedA.sessionId },
          })}`,
          15_000,
        );
        const crossSameCwdReply = JSON.parse(crossSameCwdTurn.replyText);
        expect(crossSameCwdReply.ok).toBe(false);
        expect(crossSameCwdReply.error).toBe("no_active_node_turn");

        // (2) EVEN WHILE Node A IS ACTIVELY RUNNING A TURN in the SAME cwd -> caller_session_unverified!
        const activeHoldA = sSharedA.submit("HOLD_MS:700", 15_000);
        await new Promise((r) => setTimeout(r, 80));
        const rideAlongTurn = await sSharedB.submit(
          `DEPLOY_CMD:${JSON.stringify({
            serverName: sharedBrokerA.serverName,
            args: { target: "preview", call_nonce: "t2b_same_cwd_active_007" },
            meta: { "ai.opencode/sessionID": sSharedA.sessionId },
          })}`,
          15_000,
        );
        const rideAlongReply = JSON.parse(rideAlongTurn.replyText);
        expect(rideAlongReply.ok).toBe(false);
        expect(rideAlongReply.error).toBe("caller_session_unverified");
        expect((await activeHoldA).replyText).toBe("held-ok");
      } finally {
        await sSharedA.close();
        await sSharedB.close();
      }
    } finally {
      await regSharedA.close();
      await regSharedB.close();
      await sharedBrokerA.close();
      await sharedBrokerB.close();
    }

    // Zero deployments executed during ALL T2a/T2b attack vectors above!
    expect(recordSideband().length).toBe(beforeCalls);

    // T2c: Replay protection inside the SAME active turn (exact same callID & call_nonce)
    const replayTurn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", call_nonce: "t2c_single_use_nonce_007" },
        replaySameCall: true,
      })}`,
      15_000,
    );
    const replayPayload = JSON.parse(replayTurn.replyText);
    expect(replayPayload.first.ok).toBe(true);
    expect(replayPayload.replay.ok).toBe(false);
    expect(replayPayload.replay.error).toBe("call_already_consumed");
    // Only ONE invocation executed (the first), NEVER the replay!
    expect(recordSideband().length).toBe(beforeCalls + 1);
  }, 30_000);

  test("T3: shared server env, process.env & all workspace/node dirs have ZERO plaintext residue; #5867 external_secret_server boundary 100% intact", async () => {
    // 1) Process env has zero leased Vercel secrets
    expect(process.env.VERCEL_TOKEN).not.toBe(SECRET_V1);
    expect(process.env.VERCEL_TOKEN).not.toBe(SECRET_V2);
    expect(process.env.VERCEL_ORG_ID).not.toBe(SECRET_ORG);

    // 2) Full disk scan across cwdA, cwdB, sharedCwd, workDirA, workDirB -> ZERO plaintext secrets & ZERO vault-grants.json
    const needles = [SECRET_V1, SECRET_V2, SECRET_ORG, SECRET_UNRELATED];
    for (const dir of [cwdA, cwdB, sharedCwd, workDirA, workDirB]) {
      expect(scanDirectoryForPlaintext(dir, needles)).toEqual([]);
      expect(existsSync(join(dir, "vault-grants.json"))).toBe(false);
    }

    // 3) #5867 boundary preserved on Hub: external_secret_server=true, secret_grants_capable=false,
    //    default runtime_env grant STILL refused with external_secret_server_unsupported!
    const nodesRes = await hub.api(hub.ownerToken, "GET", `/api/nodes?network_id=${hub.networkId}`);
    const rowA = nodesRes.body.nodes.find((n: any) => n.node_id === hub.nodeAId);
    expect(rowA.external_secret_server).toBe(true);
    expect(rowA.secret_grants_capable).toBe(false);
    expect(rowA.secret_broker_capable).toBe(true);
    expect(rowA.secret_broker_scopes).toEqual(["broker_deploy_vercel"]);

    const rtRefused = await hub.api(hub.ownerToken, "POST", `/api/secrets/grants?network_id=${hub.networkId}`, {
      vault_key: "VERCEL_TOKEN",
      targets: [{ target_type: "node", target_id: hub.nodeAId }],
    });
    expect(rtRefused.status).toBe(400);
    expect(rtRefused.body.reason).toBe("external_secret_server_unsupported");
  });

  test("T4: Vault rotation v1 -> v2 takes effect IMMEDIATELY on next deploy without restarting shared server or broker", async () => {
    await hub.upsertSecret("VERCEL_TOKEN", SECRET_V2);

    const beforeCalls = recordSideband().length;
    const turn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "production", call_nonce: "t4_rotated_v2_0001" },
      })}`,
      15_000,
    );
    const reply = JSON.parse(turn.replyText);
    expect(reply.ok).toBe(true);
    expect(reply.deployment_url).toBe("https://prod-ok.vercel.app");
    expect(reply.leased_versions).toContainEqual({ key: "VERCEL_TOKEN", version: 2 });
    expect(turn.replyText).not.toContain(SECRET_V2);
    expect(turn.replyText).not.toContain(SECRET_V1);

    const calls = recordSideband();
    expect(calls.length).toBe(beforeCalls + 1);
    const { createHash } = await import("node:crypto");
    expect(calls.at(-1)!.token_sha256).toBe(createHash("sha256").update(SECRET_V2).digest("hex"));
  }, 20_000);

  test("T5: immediate fail-closed refusal on grant revoke, grant TTL expiry, and Hub unreachable (zero cache fallback)", async () => {
    const beforeCalls = recordSideband().length;

    // T5a: Revoke Node A's VERCEL_TOKEN grant -> immediate refusal
    const delRes = await hub.api(hub.ownerToken, "DELETE", `/api/secrets/grants/${encodeURIComponent(nodeAGrantId)}?network_id=${hub.networkId}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.grant.sync_state).toBe("revoked_cleaned");

    const afterRevoke = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", call_nonce: "t5a_after_revoke_001" },
      })}`,
      15_000,
    );
    const revokeReply = JSON.parse(afterRevoke.replyText);
    expect(revokeReply.ok).toBe(false);
    expect(revokeReply.error).toBe("grant_revoked_or_expired");

    // T5b: Re-grant with TTL and expire -> immediate refusal & expired state
    const regrant = await hub.api(hub.ownerToken, "POST", `/api/secrets/grants?network_id=${hub.networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      ttl_seconds: 120,
      targets: [{ target_type: "node", target_id: hub.nodeAId }],
    });
    expect(regrant.status).toBe(200);
    const expGrantId = regrant.body.grants[0].grant_id;
    await hub.expireGrantNow(expGrantId);

    const afterExpire = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", call_nonce: "t5b_after_expire_002" },
      })}`,
      15_000,
    );
    const expireReply = JSON.parse(afterExpire.replyText);
    expect(expireReply.ok).toBe(false);
    expect(expireReply.error).toBe("grant_revoked_or_expired");

    const listExp = await hub.api(
      hub.ownerToken,
      "GET",
      `/api/secrets/grants?network_id=${hub.networkId}&include_inactive=1&target_id=${hub.nodeAId}&usage_scope=broker_deploy_vercel`,
    );
    const expRow = listExp.body.grants.find((g: any) => g.grant_id === expGrantId);
    expect(expRow?.status).toBe("expired");
    expect(expRow?.sync_state).toBe("expired");

    // T5c: Hub unreachable -> fail-closed hub_unreachable (zero cached secret fallback!)
    const deadHubBroker = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeAId}:deadhub`,
      workspaceRoot: cwdA,
      hubUrl: "http://127.0.0.1:1",
      hubToken: hub.nodeAToken,
      getNodeId: () => hub.nodeAId,
      getNetworkId: () => hub.networkId,
      vercelBinary: normalVercelBin,
    });
    const deadReg = registerSharedV2DeployBrokerMcp(cwdA, deadHubBroker.registration);
    const deadSess = await openVettedOpenCodeV2Copresence({
      backend: OPENCODE_V2_BACKEND,
      binary: "",
      env: {},
      cwd: cwdA,
      workDir: join(TEST_ROOT, "wd-deadhub"),
      model: "openai/gpt-5",
      sharedServer: { url: sharedV2.url, password: sharedV2.password },
      deployBrokerTurnHook: deadHubBroker.turnHook,
      onSharedServerReady: (info) => deadHubBroker.attachSession({ ...info, serverPassword: sharedV2.password }),
    });
    try {
      expect((await deadHubBroker.runSelfCheck()).capable).toBe(true);
      const deadTurn = await deadSess.submit(
        `DEPLOY_CMD:${JSON.stringify({
          serverName: deadHubBroker.serverName,
          args: { target: "preview", call_nonce: "t5c_dead_hub_003" },
        })}`,
        15_000,
      );
      const deadReply = JSON.parse(deadTurn.replyText);
      expect(deadReply.ok).toBe(false);
      expect(deadReply.error).toBe("hub_unreachable");
    } finally {
      await deadSess.close();
      await deadReg.close();
      await deadHubBroker.close();
    }

    // Zero deployments ran across T5a/T5b/T5c
    expect(recordSideband().length).toBe(beforeCalls);

    // Re-grant Node A cleanly for T6/T7/T8
    const restore = await hub.api(hub.ownerToken, "POST", `/api/secrets/grants?network_id=${hub.networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: hub.nodeAId }],
    });
    expect(restore.status).toBe(200);
    nodeAGrantId = restore.body.grants[0].grant_id;
  }, 25_000);

  test("T6: multi-encoding canary (raw, URL, Base64, unpadded Base64, Base64URL, hex, headers, assignments, 8KB boundary) leaks ZERO plaintext on exit 0 and exit 1", async () => {
    const canaryBroker = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeAId}:canary`,
      workspaceRoot: cwdA,
      hubUrl: hub.base,
      hubToken: hub.nodeAToken,
      getNodeId: () => hub.nodeAId,
      getNetworkId: () => hub.networkId,
      vercelBinary: canaryVercelBin,
    });
    const canaryReg = registerSharedV2DeployBrokerMcp(cwdA, canaryBroker.registration);
    const canarySess = await openVettedOpenCodeV2Copresence({
      backend: OPENCODE_V2_BACKEND,
      binary: "",
      env: {},
      cwd: cwdA,
      workDir: join(TEST_ROOT, "wd-canary"),
      model: "openai/gpt-5",
      sharedServer: { url: sharedV2.url, password: sharedV2.password },
      deployBrokerTurnHook: canaryBroker.turnHook,
      onSharedServerReady: (info) => canaryBroker.attachSession({ ...info, serverPassword: sharedV2.password }),
    });

    try {
      expect((await canaryBroker.runSelfCheck()).capable).toBe(true);
      const allVariants = expandLeasedSecretVariants([SECRET_V2, SECRET_ORG]);
      expect(allVariants.length).toBeGreaterThanOrEqual(8);

      // Exit 0 canary
      const okTurn = await canarySess.submit(
        `DEPLOY_CMD:${JSON.stringify({
          serverName: canaryBroker.serverName,
          args: { target: "preview", call_nonce: "t6_canary_ok_nonce_01" },
        })}`,
        15_000,
      );
      const okReply = JSON.parse(okTurn.replyText);
      expect(okReply.ok).toBe(true);
      expect(okReply.deployment_url).toBe("https://canary-ok.vercel.app");
      expect(okReply.redaction_count).toBeGreaterThan(0);
      for (const variant of allVariants) {
        expect(okTurn.replyText).not.toContain(variant);
      }

      // Exit 1 canary (production triggers exit 1 in canaryVercelBin)
      const failTurn = await canarySess.submit(
        `DEPLOY_CMD:${JSON.stringify({
          serverName: canaryBroker.serverName,
          args: { target: "production", call_nonce: "t6_canary_fail_nonce2" },
        })}`,
        15_000,
      );
      const failReply = JSON.parse(failTurn.replyText);
      expect(failReply.ok).toBe(false);
      expect(failReply.exit_code).toBe(1);
      expect(failReply.redaction_count).toBeGreaterThan(0);
      for (const variant of allVariants) {
        expect(failTurn.replyText).not.toContain(variant);
      }
    } finally {
      await canarySess.close();
      await canaryReg.close();
      await canaryBroker.close();
    }
  }, 25_000);

  test("T7: path traversal, symlink escape, flag/identity injection, and untrusted workspace/world-writable binaries ALL rejected before execution", async () => {
    const beforeCalls = recordSideband().length;

    // 1) Extra arbitrary flags rejected at schema boundary
    const flagTurn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", call_nonce: "t7_flags_nonce_0001", flags: ["--token", "evil"] },
      })}`,
      15_000,
    );
    expect(JSON.parse(flagTurn.replyText)).toMatchObject({ ok: false, error: "invalid_deploy_args" });

    // 2) Forged identity field rejected at schema boundary
    const forgedIdTurn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", call_nonce: "t7_forged_id_nonce_02", node_id: hub.nodeAId },
      })}`,
      15_000,
    );
    expect(JSON.parse(forgedIdTurn.replyText)).toMatchObject({ ok: false, error: "invalid_deploy_args" });

    // 3) Path traversal `../outside` rejected
    const travTurn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", project_dir: "../ws-b", call_nonce: "t7_traversal_nonce_03" },
      })}`,
      15_000,
    );
    expect(JSON.parse(travTurn.replyText)).toMatchObject({ ok: false, error: "invalid_project_dir" });

    // 4) Symlink inside workspace pointing outside workspace rejected
    const outsideDir = join(TEST_ROOT, "outside-secret-proj");
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    const escapeLink = join(cwdA, "escape-link");
    symlinkSync(outsideDir, escapeLink);
    const symTurn = await sessA.submit(
      `DEPLOY_CMD:${JSON.stringify({
        serverName: brokerA.serverName,
        args: { target: "preview", project_dir: "escape-link", call_nonce: "t7_symlink_escape_004" },
      })}`,
      15_000,
    );
    expect(JSON.parse(symTurn.replyText)).toMatchObject({ ok: false, error: "invalid_project_dir" });

    // 5) Untrusted binaries (inside workspace & world-writable 0777) rejected at self-check
    const evilWorkspaceBin = join(cwdA, "vercel");
    writeFileSync(evilWorkspaceBin, "#!/bin/sh\necho PWNED\n", { mode: 0o700 });
    const badBinBroker1 = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeAId}:wsbin`,
      workspaceRoot: cwdA,
      hubUrl: hub.base,
      hubToken: hub.nodeAToken,
      getNodeId: () => hub.nodeAId,
      getNetworkId: () => hub.networkId,
      vercelBinary: evilWorkspaceBin,
    });
    badBinBroker1.attachSession({
      sessionId: sessA.sessionId,
      serverUrl: sharedV2.url,
      serverPassword: sharedV2.password,
      serverVersion: sharedV2.version,
      serverPid: sharedV2.pid,
    });
    const chkWsBin = await badBinBroker1.runSelfCheck();
    expect(chkWsBin.capable).toBe(false);
    if (!chkWsBin.capable) expect(chkWsBin.reason).toBe("untrusted_vercel_binary");
    await badBinBroker1.close();

    const worldWritableBin = join(TRUSTED_BIN_DIR, "vercel-world-writable");
    writeFileSync(worldWritableBin, "#!/bin/sh\necho WORLD\n", { mode: 0o777 });
    chmodSync(worldWritableBin, 0o777);
    const badBinBroker2 = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeAId}:wwbin`,
      workspaceRoot: cwdA,
      hubUrl: hub.base,
      hubToken: hub.nodeAToken,
      getNodeId: () => hub.nodeAId,
      getNetworkId: () => hub.networkId,
      vercelBinary: worldWritableBin,
    });
    badBinBroker2.attachSession({
      sessionId: sessA.sessionId,
      serverUrl: sharedV2.url,
      serverPassword: sharedV2.password,
      serverVersion: sharedV2.version,
      serverPid: sharedV2.pid,
    });
    const chkWwBin = await badBinBroker2.runSelfCheck();
    expect(chkWwBin.capable).toBe(false);
    if (!chkWwBin.capable) expect(chkWwBin.reason).toBe("untrusted_vercel_binary");
    await badBinBroker2.close();

    expect(recordSideband().length).toBe(beforeCalls);
  }, 25_000);

  test("T8b: unverified OpenCode V2 version, unavailable SSE, disconnected MCP, missing vercel binary, Borrowed V1 & External Codex all fail closed honestly", async () => {
    // 1) Borrowed V1 & External Codex probes always fail closed
    const v1Probe = await probeV2SharedToolIdentityCapability({
      runtime: "opencode",
      opencodeGeneration: "v1",
      opencodeBorrowedV1: true,
      workspaceRoot: cwdA,
    });
    expect(v1Probe).toMatchObject({ capable: false, reason: "borrowed_v1_unsupported" });

    const codexProbe = await probeV2SharedToolIdentityCapability({
      runtime: "codex-app-server",
      codexAppServerUrl: "http://127.0.0.1:5000",
      workspaceRoot: cwdA,
    });
    expect(codexProbe).toMatchObject({ capable: false, reason: "external_codex_unsupported" });

    // 2) Missing vercel binary -> vercel_binary_not_found
    const noBinBroker = await createSharedV2DeployBroker({
      nodeKey: `${hub.networkId}:${hub.nodeAId}:nobin`,
      workspaceRoot: cwdA,
      hubUrl: hub.base,
      hubToken: hub.nodeAToken,
      getNodeId: () => hub.nodeAId,
      getNetworkId: () => hub.networkId,
      searchPath: join(TEST_ROOT, "empty-path-dir"),
    });
    noBinBroker.attachSession({
      sessionId: sessA.sessionId,
      serverUrl: sharedV2.url,
      serverPassword: sharedV2.password,
      serverVersion: sharedV2.version,
      serverPid: sharedV2.pid,
    });
    const noBinChk = await noBinBroker.runSelfCheck();
    expect(noBinChk).toMatchObject({ capable: false, reason: "vercel_binary_not_found" });
    await noBinBroker.close();

    // 3) Disconnected deploy broker MCP -> deploy_broker_mcp_not_connected
    sharedV2.disconnectedMcpNames.add(brokerA.serverName);
    try {
      const mcpFail = await brokerA.runSelfCheck();
      expect(mcpFail).toMatchObject({ capable: false, reason: "deploy_broker_mcp_not_connected" });
    } finally {
      sharedV2.disconnectedMcpNames.delete(brokerA.serverName);
    }

    // 4) SSE /api/event unavailable -> sse_event_stream_unavailable
    sharedV2.sseEnabled = false;
    try {
      const sseFail = await brokerA.runSelfCheck();
      expect(sseFail).toMatchObject({ capable: false, reason: "sse_event_stream_unavailable" });
    } finally {
      sharedV2.sseEnabled = true;
    }

    // 5) Unverified OpenCode V2 version -> unverified_opencode_v2_version, Hub honestly degrades state & refuses calls!
    const origVer = sharedV2.version;
    sharedV2.version = "2.0.99-unverified";
    try {
      const verFail = await brokerA.reconcileReadiness("version_drift");
      expect(verFail).toMatchObject({ capable: false, reason: "unverified_opencode_v2_version" });
      expect(brokerA.snapshot()).toEqual({ capable: false, unsupported_reason: "unverified_opencode_v2_version" });

      // Hub grant is immediately projected as unsupported (never broker_ready / synced)
      const listAfterDegrade = await hub.api(
        hub.ownerToken,
        "GET",
        `/api/secrets/grants?network_id=${hub.networkId}&target_id=${hub.nodeAId}&usage_scope=broker_deploy_vercel`,
      );
      expect(listAfterDegrade.body.grants[0].sync_state).toBe("unsupported");

      // Invoking deploy_vercel while degraded immediately fails closed with broker_not_ready
      const degradedTurn = await sessA.submit(
        `DEPLOY_CMD:${JSON.stringify({
          serverName: brokerA.serverName,
          args: { target: "preview", call_nonce: "t8_degraded_call_001" },
        })}`,
        15_000,
      );
      expect(JSON.parse(degradedTurn.replyText)).toMatchObject({
        ok: false,
        error: "broker_not_ready",
        reason: "unverified_opencode_v2_version",
      });
    } finally {
      sharedV2.version = origVer;
    }

    // Restoring version & re-reconciling recovers honest broker_ready
    const recovered = await brokerA.reconcileReadiness("recovered");
    expect(recovered.capable).toBe(true);
    const listRecovered = await hub.api(
      hub.ownerToken,
      "GET",
      `/api/secrets/grants?network_id=${hub.networkId}&target_id=${hub.nodeAId}&usage_scope=broker_deploy_vercel`,
    );
    expect(listRecovered.body.grants[0].sync_state).toBe("broker_ready");
  }, 25_000);
});
