import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openSharedV2CommhubMcp,
  registerSharedV2DeployBrokerMcp,
  type SharedV2McpHandle,
} from "./shared-v2-mcp";
import { deployBrokerMcpServerName } from "./shared-v2-deploy-broker";

let hub: Server | undefined;
let proxy: SharedV2McpHandle | undefined;
let root: string | undefined;
afterEach(async () => {
  await proxy?.close();
  await new Promise<void>((resolve) => hub?.close(() => resolve()) ?? resolve());
  if (root) rmSync(root, { recursive: true, force: true });
  hub = undefined; proxy = undefined; root = undefined;
});

test("shared V2 MCP keeps the Hub token in the bridge and restores project config", async () => {
  root = mkdtempSync(join(tmpdir(), "anet-shared-mcp-"));
  const configPath = join(root, "opencode.json");
  const original = '{"model":"opencode/free"}\n';
  writeFileSync(configPath, original);
  let observedAuth = "";
  hub = createServer((request, response) => {
    observedAuth = request.headers.authorization ?? "";
    response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  await new Promise<void>((resolve) => hub!.listen(0, "127.0.0.1", resolve));
  const address = hub.address();
  if (!address || typeof address === "string") throw new Error("hub port unavailable");
  proxy = await openSharedV2CommhubMcp(root, root, `http://127.0.0.1:${address.port}/mcp`, "node-secret", join(root, "ANET-COMMHUB.md"));
  const installed = readFileSync(configPath, "utf8");
  expect(installed).not.toContain("node-secret");
  expect(JSON.parse(installed).permissions).toEqual([
    { action: "*", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "allow" },
  ]);
  const authorization = JSON.parse(installed).mcp.servers.commhub.headers.Authorization;
  const pluginDirectory = JSON.parse(installed).plugins[0].package;
  expect(readFileSync(join(pluginDirectory, "index.js"), "utf8")).toContain("ctx.tool.list()");
  const response = await fetch(proxy.url, { method: "POST", headers: { Authorization: authorization }, body: "{}" });
  expect(response.status).toBe(200);
  expect(observedAuth).toBe("Bearer node-secret");
  await proxy.close();
  proxy = undefined;
  expect(readFileSync(configPath, "utf8")).toBe(original);
});

test("a bridge restart preserves edits made to the live project config", async () => {
  root = mkdtempSync(join(tmpdir(), "anet-shared-mcp-edit-"));
  const configPath = join(root, "opencode.json");
  writeFileSync(configPath, '{"model":"opencode/free"}\n');
  hub = createServer((_request, response) => response.writeHead(200).end());
  await new Promise<void>((resolve) => hub!.listen(0, "127.0.0.1", resolve));
  const address = hub.address();
  if (!address || typeof address === "string") throw new Error("hub port unavailable");
  const hubUrl = `http://127.0.0.1:${address.port}/mcp`;
  const instructionPath = join(root, "ANET-COMMHUB.md");
  const first = await openSharedV2CommhubMcp(root, root, hubUrl, "node-secret", instructionPath);
  const edited = JSON.parse(readFileSync(configPath, "utf8"));
  edited.model = "opencode/changed";
  writeFileSync(configPath, `${JSON.stringify(edited)}\n`);
  try {
    proxy = await openSharedV2CommhubMcp(root, root, hubUrl, "node-secret", instructionPath);
    await first.close();
    await proxy.close();
    proxy = undefined;
    const restored = JSON.parse(readFileSync(configPath, "utf8"));
    expect(restored.model).toBe("opencode/changed");
    expect(restored.mcp?.servers?.commhub).toBeUndefined();
    expect(restored.instructions).toBeUndefined();
    expect(restored.plugins).toBeUndefined();
  } finally {
    await first.close();
  }
});

// Measured on Windows (#3812): the bridge was killed with its terminal session, and the next start
// refused with "Workspace already defines a CommHub MCP server". The workspace had no opencode.json
// before the bridge, so the backup was empty — and an empty backup was read as "no backup".
test("a bridge that was killed can start again in a workspace that had no OpenCode config", async () => {
  root = mkdtempSync(join(tmpdir(), "anet-shared-mcp-killed-"));
  const configPath = join(root, "opencode.json");
  const leftovers = ["opencode.json", "opencode-shared-project-config.backup", "opencode-shared-project-config.installed.sha256"];
  hub = createServer((_request, response) => response.writeHead(200).end());
  await new Promise<void>((resolve) => hub!.listen(0, "127.0.0.1", resolve));
  const address = hub.address();
  if (!address || typeof address === "string") throw new Error("hub port unavailable");
  const hubUrl = `http://127.0.0.1:${address.port}/mcp`;
  const instructionPath = join(root, "ANET-COMMHUB.md");

  const first = await openSharedV2CommhubMcp(root, root, hubUrl, "node-secret", instructionPath);
  const left = leftovers.map((name) => readFileSync(join(root!, name)));
  expect(left[1].length).toBe(0);
  await first.close();
  // Put back exactly what a killed bridge leaves on disk.
  leftovers.forEach((name, i) => writeFileSync(join(root!, name), left[i]));

  proxy = await openSharedV2CommhubMcp(root, root, hubUrl, "node-secret", instructionPath);
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  expect(config.mcp.servers.commhub.url).toBe(proxy.url);
  expect(config.plugins).toHaveLength(1);
  expect(config.instructions).toEqual([instructionPath]);
  await proxy.close();
  proxy = undefined;
  // There was no file before the bridge: nothing of it may remain.
  for (const name of leftovers) expect(existsSync(join(root, name))).toBe(false);
});

test("#6188 node-hash key isolation: two nodes sharing the same cwd register distinct anet_deploy_<hash> entries without overwriting or clobbering on close", async () => {
  root = mkdtempSync(join(tmpdir(), "anet-shared-mcp-broker-"));
  const workDirA = mkdtempSync(join(tmpdir(), "anet-wd-a-"));
  const configPath = join(root, "opencode.json");
  const original = '{"model":"opencode/free"}\n';
  writeFileSync(configPath, original);

  hub = createServer((_request, response) => response.writeHead(200).end('{"ok":true}'));
  await new Promise<void>((resolve) => hub!.listen(0, "127.0.0.1", resolve));
  const address = hub.address();
  if (!address || typeof address === "string") throw new Error("hub port unavailable");
  const hubUrl = `http://127.0.0.1:${address.port}/mcp`;

  const nameA = deployBrokerMcpServerName("net_1:node_A");
  const nameB = deployBrokerMcpServerName("net_1:node_B");
  expect(nameA).not.toBe(nameB);
  expect(nameA).toMatch(/^anet_deploy_[a-f0-9]{12}$/);
  expect(nameB).toMatch(/^anet_deploy_[a-f0-9]{12}$/);

  const regA = { serverName: nameA, url: "http://127.0.0.1:41001/mcp", authorization: "Bearer nonce_node_A_1111" };
  const regB = { serverName: nameB, url: "http://127.0.0.1:41002/mcp", authorization: "Bearer nonce_node_B_2222" };

  let handleB: Awaited<ReturnType<typeof registerSharedV2DeployBrokerMcp>> | undefined;
  try {
    proxy = await openSharedV2CommhubMcp(root, workDirA, hubUrl, "node-a-secret", join(root, "ANET-COMMHUB.md"), {
      deployBroker: regA,
    });
    handleB = registerSharedV2DeployBrokerMcp(root, regB);

    const both = JSON.parse(readFileSync(configPath, "utf8"));
    expect(both.mcp.servers.commhub.url).toBe(proxy.url);
    expect(both.mcp.servers[nameA]).toEqual({
      type: "remote",
      url: regA.url,
      oauth: false,
      headers: { Authorization: regA.authorization },
    });
    expect(both.mcp.servers[nameB]).toEqual({
      type: "remote",
      url: regB.url,
      oauth: false,
      headers: { Authorization: regB.authorization },
    });

    // Closing Node A surgically removes ONLY Node A's deploy broker key, preserving Node B's entry!
    await proxy.close();
    proxy = undefined;
    const afterAClose = JSON.parse(readFileSync(configPath, "utf8"));
    expect(afterAClose.mcp?.servers?.[nameA]).toBeUndefined();
    expect(afterAClose.mcp?.servers?.[nameB]?.url).toBe(regB.url);

    // Closing Node B removes ONLY Node B's entry without touching user fields!
    await handleB.close();
    handleB = undefined;
    const afterBClose = JSON.parse(readFileSync(configPath, "utf8"));
    expect(afterBClose.mcp?.servers?.[nameB]).toBeUndefined();
    expect(afterBClose.model).toBe("opencode/free");
  } finally {
    await handleB?.close();
    rmSync(workDirA, { recursive: true, force: true });
  }
});
