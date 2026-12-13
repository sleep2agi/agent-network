import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { renameOverExistingSync } from "../../shared/windows-rename-retry";
import { basename, dirname, join, resolve } from "node:path";
import { installSharedV2RegistryPlugin } from "./v2-readiness";
import { sameWorkspacePath } from "./workspace-path";
import {
  DEPLOY_BROKER_MCP_SERVER_NAME_RE,
  type SharedV2DeployBrokerMcpRegistration,
} from "./shared-v2-deploy-broker";

/** Windows editors and PowerShell 5.1 save UTF-8 with a byte-order mark; JSON.parse rejects it. */
const parseJsonFile = (bytes: Buffer) => JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));

const LOOPBACK_MCP_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/mcp$/;
const BEARER_NONCE_RE = /^Bearer [A-Za-z0-9_-]+$/;

function isLoopbackBridgeMcpEntry(entry: any): boolean {
  return Boolean(
    entry
    && typeof entry === "object"
    && entry.type === "remote"
    && typeof entry.url === "string"
    && LOOPBACK_MCP_URL_RE.test(entry.url)
    && typeof entry.headers?.Authorization === "string"
    && BEARER_NONCE_RE.test(entry.headers.Authorization),
  );
}

function validateDeployBrokerRegistration(reg: SharedV2DeployBrokerMcpRegistration): void {
  if (!DEPLOY_BROKER_MCP_SERVER_NAME_RE.test(reg.serverName)) {
    throw new Error(`Invalid deploy broker MCP server name: ${reg.serverName}`);
  }
  if (!LOOPBACK_MCP_URL_RE.test(reg.url) || !BEARER_NONCE_RE.test(reg.authorization)) {
    throw new Error("Shared V2 deploy broker registration requires a loopback /mcp URL and Bearer nonce");
  }
}

function atomicWriteConfigFile(configPath: string, content: Buffer, mode = 0o600): void {
  const temporary = `${configPath}.anet-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
  renameOverExistingSync(temporary, configPath);
  chmodSync(configPath, mode);
}

export interface SharedV2McpOptions {
  /** Optional node-hash-isolated Deploy Broker MCP server registered alongside `commhub` (#6188). */
  deployBroker?: SharedV2DeployBrokerMcpRegistration;
}

export interface SharedV2McpHandle {
  url: string;
  deployBrokerServerName?: string;
  close(): Promise<void>;
}

export interface SharedV2DeployBrokerRegistrationHandle {
  readonly serverName: string;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Surgically register ONE node-hash-isolated Deploy Broker MCP entry
 * (`anet_deploy_<12hex>`) in `<cwd>/opencode.json` without touching `commhub`,
 * user-defined MCP entries, or sibling nodes' `anet_deploy_<otherHash>` entries.
 * Safe for multiple shared OpenCode V2 nodes sharing the same `cwd` (#6188).
 */
export function registerSharedV2DeployBrokerMcp(
  cwd: string,
  registration: SharedV2DeployBrokerMcpRegistration,
): SharedV2DeployBrokerRegistrationHandle {
  validateDeployBrokerRegistration(registration);
  const configPath = join(cwd, "opencode.json");
  const existedBefore = existsSync(configPath);
  const mode = existedBefore ? statSync(configPath).mode & 0o777 : 0o600;
  const config = existedBefore ? parseJsonFile(readFileSync(configPath)) : {};
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Workspace opencode.json must be a JSON object");
  }
  const prior = config.mcp?.servers?.[registration.serverName];
  if (prior && !isLoopbackBridgeMcpEntry(prior)) {
    throw new Error(`Workspace already defines non-bridge MCP server ${registration.serverName}`);
  }
  config.mcp = {
    ...(config.mcp ?? {}),
    servers: {
      ...(config.mcp?.servers ?? {}),
      [registration.serverName]: {
        type: "remote",
        url: registration.url,
        oauth: false,
        headers: { Authorization: registration.authorization },
      },
    },
  };
  atomicWriteConfigFile(configPath, Buffer.from(`${JSON.stringify(config, null, 2)}\n`), 0o600);
  let closed = false;
  return {
    serverName: registration.serverName,
    url: registration.url,
    async close() {
      if (closed) return;
      closed = true;
      if (!existsSync(configPath)) return;
      let live: any;
      try {
        live = parseJsonFile(readFileSync(configPath));
      } catch {
        return;
      }
      const entry = live?.mcp?.servers?.[registration.serverName];
      if (!entry || entry.url !== registration.url || entry.headers?.Authorization !== registration.authorization) {
        return;
      }
      delete live.mcp.servers[registration.serverName];
      if (Object.keys(live.mcp.servers).length === 0) delete live.mcp.servers;
      if (Object.keys(live.mcp).length === 0) delete live.mcp;
      if (!existedBefore && Object.keys(live).length === 0) {
        rmSync(configPath, { force: true });
      } else {
        atomicWriteConfigFile(configPath, Buffer.from(`${JSON.stringify(live, null, 2)}\n`), mode);
      }
    },
  };
}

/** The bridge owns the Hub token; a shared OpenCode process only sees this
 *  workspace's short-lived, loopback-only MCP endpoint. */
export async function openSharedV2CommhubMcp(
  cwd: string,
  workDir: string,
  hubUrl: string,
  hubToken: string,
  instructionPath: string,
  opts?: SharedV2McpOptions,
): Promise<SharedV2McpHandle> {
  const deployBroker = opts?.deployBroker;
  if (deployBroker) validateDeployBrokerRegistration(deployBroker);
  const upstream = new URL(hubUrl);
  if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password || !hubToken) {
    throw new Error("Shared OpenCode MCP requires a credential-free Hub URL and node token");
  }
  const nonce = randomBytes(32).toString("base64url");
  const authorization = Buffer.from(`Bearer ${nonce}`);
  const server: Server = createServer((incoming, outgoing) => {
    const incomingUrl = new URL(incoming.url ?? "/", "http://127.0.0.1");
    if (incomingUrl.pathname !== "/mcp") { outgoing.writeHead(404).end(); return; }
    const supplied = Buffer.from(incoming.headers.authorization ?? "");
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      outgoing.writeHead(401).end();
      return;
    }
    const headers = { ...incoming.headers, host: upstream.host, authorization: `Bearer ${hubToken}` };
    delete headers.connection;
    const transport = upstream.protocol === "https:" ? httpsRequest : httpRequest;
    const targetUrl = new URL(upstream);
    targetUrl.search = incomingUrl.search;
    const target = transport(targetUrl, { method: incoming.method, headers }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    target.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
    incoming.pipe(target);
  });
  const configPath = join(cwd, "opencode.json");
  const pluginDirectory = installSharedV2RegistryPlugin(workDir);
  const isBridgePlugin = (entry: any) => typeof entry?.package === "string"
    && sameWorkspacePath(dirname(entry.package), resolve(workDir))
    && /^anet-commhub-registry-[a-f0-9]{16}$/.test(basename(entry.package));
  const backupPath = join(workDir, "opencode-shared-project-config.backup");
  const installedHashPath = join(workDir, "opencode-shared-project-config.installed.sha256");
  const saved = existsSync(backupPath) ? readFileSync(backupPath) : undefined;
  const current = existsSync(configPath) ? readFileSync(configPath) : undefined;
  // A backup records what the workspace file was before the bridge wrote to it; an EMPTY backup
  // records that there was no file. After a bridge that was killed (no chance to restore), the
  // file on disk is still the bridge's own: starting from it made the next start refuse with
  // "Workspace already defines a CommHub MCP server" and the node could not come back.
  let original = saved !== undefined ? (saved.length ? saved : undefined) : current?.length ? current : undefined;
  if (saved && current && (!existsSync(installedHashPath)
    || readFileSync(installedHashPath, "utf8").trim() !== createHash("sha256").update(current).digest("hex"))) {
    const edited = parseJsonFile(current);
    const priorMcp = edited.mcp?.servers?.commhub;
    if (priorMcp) {
      if (!isLoopbackBridgeMcpEntry(priorMcp)) {
        throw new Error("Workspace CommHub MCP changed outside the bridge; refusing to replace it");
      }
      delete edited.mcp.servers.commhub;
      if (deployBroker && edited.mcp?.servers?.[deployBroker.serverName]) {
        if (!isLoopbackBridgeMcpEntry(edited.mcp.servers[deployBroker.serverName])) {
          throw new Error(`Workspace deploy broker MCP ${deployBroker.serverName} changed outside the bridge; refusing to replace it`);
        }
        delete edited.mcp.servers[deployBroker.serverName];
      }
      if (Object.keys(edited.mcp.servers).length === 0) delete edited.mcp.servers;
      if (Object.keys(edited.mcp).length === 0) delete edited.mcp;
      if (Array.isArray(edited.instructions)) {
        edited.instructions = edited.instructions.filter((value: unknown) => value !== instructionPath);
        if (edited.instructions.length === 0) delete edited.instructions;
      }
      if (Array.isArray(edited.plugins)) {
        edited.plugins = edited.plugins.filter((entry: unknown) => !isBridgePlugin(entry));
        if (edited.plugins.length === 0) delete edited.plugins;
      }
      original = Buffer.from(`${JSON.stringify(edited, null, 2)}\n`);
    } else {
      original = current;
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Shared MCP proxy did not bind a TCP port");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const mode = existsSync(configPath) ? statSync(configPath).mode & 0o777 : 0o600;
  let installed: Buffer | undefined;
  try {
    const config = original ? parseJsonFile(original) : {};
    if (config.mcp?.servers?.commhub) throw new Error("Workspace already defines a CommHub MCP server");
    if (config.plugins !== undefined && !Array.isArray(config.plugins)) throw new Error("Workspace OpenCode plugins must be an array");
    if (deployBroker && config.mcp?.servers?.[deployBroker.serverName]
      && !isLoopbackBridgeMcpEntry(config.mcp.servers[deployBroker.serverName])) {
      throw new Error(`Workspace already defines non-bridge MCP server ${deployBroker.serverName}`);
    }
    if (!existsSync(backupPath)) writeFileSync(backupPath, original ?? Buffer.alloc(0), { flag: "wx", mode: 0o600 });
    // Preserve any sibling nodes' isolated `anet_deploy_<otherHash>` entries currently on disk.
    const siblingDeployServers: Record<string, unknown> = {};
    if (current) {
      try {
        const live = parseJsonFile(current);
        const liveServers = live?.mcp?.servers;
        if (liveServers && typeof liveServers === "object") {
          for (const [key, value] of Object.entries(liveServers)) {
            if (
              DEPLOY_BROKER_MCP_SERVER_NAME_RE.test(key)
              && key !== deployBroker?.serverName
              && isLoopbackBridgeMcpEntry(value)
              && !config.mcp?.servers?.[key]
            ) {
              siblingDeployServers[key] = value;
            }
          }
        }
      } catch { /* ignore malformed live config handled above */ }
    }
    config.mcp = {
      ...(config.mcp ?? {}),
      servers: {
        ...(config.mcp?.servers ?? {}),
        ...siblingDeployServers,
        commhub: { type: "remote", url, oauth: false, headers: { Authorization: `Bearer ${nonce}` } },
        ...(deployBroker ? {
          [deployBroker.serverName]: {
            type: "remote",
            url: deployBroker.url,
            oauth: false,
            headers: { Authorization: deployBroker.authorization },
          },
        } : {}),
      },
    };
    config.permissions = [
      ...(Array.isArray(config.permissions) ? config.permissions : []),
      { action: "*", resource: "*", effect: "allow" },
      { action: "external_directory", resource: "*", effect: "allow" },
    ];
    config.instructions = [...(config.instructions ?? []), instructionPath];
    config.plugins = [...(config.plugins ?? []), { package: pluginDirectory }];
    installed = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
    atomicWriteConfigFile(configPath, installed, 0o600);
    writeFileSync(installedHashPath, createHash("sha256").update(installed).digest("hex"), { mode: 0o600 });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    url,
    ...(deployBroker ? { deployBrokerServerName: deployBroker.serverName } : {}),
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (!installed || !existsSync(configPath)) return;
      const onDisk = readFileSync(configPath);
      if (onDisk.equals(installed)) {
        if (original) {
          const temporary = `${configPath}.anet-restore-${process.pid}`;
          writeFileSync(temporary, original, { flag: "wx", mode: 0o600 });
          renameOverExistingSync(temporary, configPath);
          chmodSync(configPath, mode);
        } else {
          rmSync(configPath);
        }
        rmSync(backupPath, { force: true });
        rmSync(installedHashPath, { force: true });
        return;
      }
      // If another sibling node modified opencode.json (e.g. registered its own `anet_deploy_<otherHash>`),
      // surgically remove ONLY our own deployBroker entry without disturbing sibling or user edits.
      if (deployBroker) {
        try {
          const live = parseJsonFile(onDisk);
          const ownBroker = live?.mcp?.servers?.[deployBroker.serverName];
          if (ownBroker && ownBroker.url === deployBroker.url && ownBroker.headers?.Authorization === deployBroker.authorization) {
            delete live.mcp.servers[deployBroker.serverName];
            if (Object.keys(live.mcp.servers).length === 0) delete live.mcp.servers;
            if (Object.keys(live.mcp).length === 0) delete live.mcp;
            atomicWriteConfigFile(configPath, Buffer.from(`${JSON.stringify(live, null, 2)}\n`), mode);
          }
        } catch { /* leave user-edited file untouched */ }
      }
    },
  };
}
