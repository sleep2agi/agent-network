// DSH plugin: exposes one or more DSH sessions as Agent Network (CommHub) nodes.
// Each node has its own name, hub, token, project directory and dedicated
// session; tasks for a node run in that node's session so context is preserved.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createHubClient } from "./hub-client.mjs";
import { createLedger } from "./ledger.mjs";
import { createCommhubNode } from "./node-loop.mjs";
import { listNodeFiles, readNodeFile } from "./node-files.mjs";
import { applyDshConfigUpdate } from "./config-apply.mjs";
import { commhubToolSpecs } from "./tools.mjs";
import { summarizeTurn, turnFailure } from "./turn.mjs";
import { findNodeBySession, loadNodes, newSessionId, normalizeNode, registryPath, saveNodes, validateNode } from "./nodes.mjs";
import { startConfigServer } from "./ui-server.mjs";

export { summarizeTurn } from "./turn.mjs";
export { attachmentCandidates, collectAttachments };

export const name = "anet";
export const inject = ["agents", "agentDefaultModel", "llm", "sessions", "tools", "attachments"];

const VERSION = "dsh-anet@0.1.0-preview.36";

function agentSetup(ctx, node) {
  const fallback = ctx.agentDefaultModel.currentSelection();
  const selection = {
    provider: node?.provider || fallback.provider,
    model: node?.model || fallback.model,
  };
  return {
    selection,
    agentOptions: { provider: selection.provider, model: selection.model },
    setup: (agentCtx) => { installModelSelection(agentCtx, { current: selection, assembled: void 0 }); },
  };
}

const snapshotHeader = (entry) => entry?.header ?? entry ?? {};

async function ensureAgent(ctx, node) {
  const live = ctx.agents.get(node.sessionId);
  if (live !== undefined) { await live.whenIdle(); return live; }
  const { agentOptions, setup } = agentSetup(ctx, node);
  const persistence = ctx.get("sessionPersistence");
  const storedExists = async () => {
    if (persistence === undefined) return false;
    try {
      const stat = await persistence.stat?.(node.sessionId);
      if (stat !== undefined && stat !== null) return true;
    } catch { /* fall through to list */ }
    try {
      const snapshots = await persistence.list();
      return snapshots.some((entry) => snapshotHeader(entry).id === node.sessionId);
    } catch { return false; }
  };
  let handle;
  try {
    handle = (await storedExists())
      ? await ctx.agents.resume({ resumeSessionId: node.sessionId, agentOptions, setup })
      : await ctx.agents.create({ sessionId: node.sessionId, meta: { cwd: node.projectDir }, agentOptions, setup });
  } catch (error) {
    if (!/already exists/i.test(String(error?.message ?? error))) throw error;
    handle = await ctx.agents.resume({ resumeSessionId: node.sessionId, agentOptions, setup });
  }
  await handle.agent.whenIdle();
  return handle.agent;
}

const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 5;
const MIME_BY_EXT = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

function attachmentCandidates(task) {
  const candidates = [];
  for (const item of task?.meta?.attachments ?? task?.attachments ?? []) {
    if (item && typeof item === "object") candidates.push({ id: item.file_id ?? item.id, url: item.url, name: item.name, mime: item.mime });
  }
  const text = String(task?.content ?? "");
  const re = /附件\s+(\S+?)（([^）]+)）[\s\S]*?API:\s*GET\s+(\/api\/files\/[A-Za-z0-9_-]+)/gu;
  for (const match of text.matchAll(re)) candidates.push({ name: match[1], mime: match[2], url: match[3] });
  return candidates;
}

async function collectAttachments(ctx, node, task) {
  const blocks = []; const notes = [];
  let count = 0;
  for (const candidate of attachmentCandidates(task)) {
    if (count >= MAX_IMAGES) break;
    const mime = String(candidate.mime ?? MIME_BY_EXT[String(candidate.name ?? "").split(".").pop()?.toLowerCase()] ?? "");
    if (!mime.startsWith("image/")) continue;
    const url = candidate.url
      ? (String(candidate.url).startsWith("http") ? String(candidate.url) : `${node.hub}${String(candidate.url).startsWith("/") ? "" : "/"}${candidate.url}`)
      : (candidate.id ? `${node.hub}/api/files/${encodeURIComponent(candidate.id)}` : "");
    if (!url) continue;
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${node.token}` }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = new Uint8Array(await res.arrayBuffer());
      if (data.byteLength === 0) throw new Error("empty file");
      if (data.byteLength > IMAGE_MAX_BYTES) throw new Error("image larger than 10 MB");
      const attachment = await ctx.attachments.saveImage({ data, mediaType: mime, ...(candidate.name ? { name: candidate.name } : {}) });
      blocks.push({ type: "image", attachment });
      notes.push(`[附件 ${candidate.name ?? "image"}]`);
      count++;
    } catch (error) {
      notes.push(`[附件 ${candidate.name ?? candidate.id ?? url} 下载失败: ${error?.message ?? error}]`);
    }
  }
  return { blocks, notes };
}

async function runNodeTurn(ctx, node, prompt, task) {
  const attachments = await collectAttachments(ctx, node, task);
  const agent = await ensureAgent(ctx, node);
  const firstSeq = agent.session.seq;
  const content = [{ type: "text", text: prompt }, ...attachments.blocks];
  if (attachments.notes.length > 0) content.push({ type: "text", text: attachments.notes.join("\n") });
  agent.followup(createUserMessage({ content, source: { kind: "user" } }));
  await agent.whenIdle();
  await ctx.sessions.flush(agent.session);
  const { text, reason, errors } = summarizeTurn(agent.session, firstSeq);
  if (!text && reason && typeof reason === "object" && reason.kind && reason.kind !== "completed") {
    throw new Error(turnFailure(reason, errors));
  }
  return text;
}

export function apply(ctx, config) {
  const log = (m) => console.log(`[anet] ${new Date().toISOString().slice(11, 19)} ${m}`);
  const registry = loadNodes();
  const nodes = registry.nodes;
  const runtimes = new Map();
  let timer = null;

  if (config?.alias && nodes.length === 0) {
    nodes.push(normalizeNode({ ...config, name: config.alias, projectDir: config.projectDir ?? process.cwd() }));
    saveNodes(nodes, { path: registry.path });
  }

  function publicNode(node) {
    return {
      id: node.id, nodeId: node.nodeId || null, name: node.name, hub: node.hub, networkId: node.networkId, token: node.token,
      projectDir: node.projectDir, sessionId: node.sessionId, provider: node.provider || null, model: node.model || null,
      createdAt: node.createdAt,
      status: runtimes.has(node.id) ? runtimes.get(node.id).status : "stopped",
      lastError: runtimes.get(node.id)?.lastError ?? null,
    };
  }

  function stopNode(id) {
    const runtime = runtimes.get(id);
    if (!runtime) return;
    runtimes.delete(id);
    void runtime.loop.stop().catch(() => {});
  }

  function startNode(node) {
    stopNode(node.id);
    const client = createHubClient({ hub: node.hub, token: node.token, networkId: node.networkId || undefined, clientVersion: VERSION });
    const ledgerPath = join(dirname(registry.path), "nodes", node.id, "ledger.json");
    const fallback = ctx.agentDefaultModel.currentSelection();
    const runtime = {
      node,
      client,
      status: "starting",
      lastError: null,
      model: node.model || fallback.model,
      provider: node.provider || fallback.provider,
    };
    const loop = createCommhubNode({
      client,
      alias: node.name,
      nodeId: node.nodeId || undefined,
      projectDir: node.projectDir,
      sessionId: node.sessionId,
      configPath: registry.path,
      model: runtime.model,
      provider: runtime.provider,
      ledger: createLedger(ledgerPath),
      log,
      version: VERSION,
      runTurn: (prompt, task) => runNodeTurn(ctx, node, prompt, task),
      onConfigUpdate: async (update) => {
        const selected = await applyDshConfigUpdate(ctx, node, update, ensureAgent);
        node.provider = selected.provider;
        node.model = selected.model;
        runtime.provider = selected.provider;
        runtime.model = selected.model;
        saveNodes(nodes, { path: registry.path });
        return selected;
      },
      onRulesFileRequest: async (request) => {
        if (request.op === "files_list") return listNodeFiles(node.projectDir, request.content);
        if (request.op === "file_read") return readNodeFile(node.projectDir, request.content);
        throw new Error(`unsupported rules/file op: ${request.op}`);
      },
    });
    runtime.loop = loop;
    runtimes.set(node.id, runtime);
    loop.start().then(() => { runtime.status = "running"; log(`node ${node.name} connected to ${node.hub}`); },
      (error) => { runtime.status = "error"; runtime.lastError = error?.message ?? String(error); log(`node ${node.name} failed: ${runtime.lastError}`); });
    log(`node ${node.name} started → ${node.hub}${node.nodeId ? ` (node_id=${node.nodeId})` : ""}`);
  }

  function restartAll() {
    for (const id of [...runtimes.keys()]) stopNode(id);
    for (const node of nodes) startNode(node);
  }

  function requireNode(id) {
    const node = nodes.find((candidate) => candidate.id === id);
    if (!node) throw new Error(`节点不存在: ${id}`);
    return node;
  }

  function writeNode(next) {
    const existing = nodes.find((candidate) => candidate.id === next.id);
    const failure = validateNode(next, nodes);
    if (failure) throw new Error(failure);
    if (existing) Object.assign(existing, next);
    else nodes.push(next);
    saveNodes(nodes, { path: registry.path });
    startNode(existing ?? next);
    return publicNode(existing ?? next);
  }

  async function mintNodeToken(hub, userToken, networkId, name, nodeId) {
    const res = await fetch(`${hub}/api/auth/node-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ network_id: networkId, node_name: name, ...(nodeId ? { node_id: nodeId } : {}) }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false || !body.token) throw new Error(body.error ?? `创建节点 token 失败 (HTTP ${res.status})`);
    if (!String(body.token).startsWith("ntok_")) throw new Error("hub 返回了非 ntok_ token");
    return { token: String(body.token), nodeId: String(body.node_id ?? nodeId ?? "") };
  }

  async function login(draft) {
    const hub = String(draft.hub ?? "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(hub)) throw new Error("Hub 必须是 http(s) 地址");
    if (!draft.username || !draft.password) throw new Error("用户名和密码不能为空");
    const res = await fetch(`${hub}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: draft.username, password: draft.password, client_label: "dsh-anet" }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false || !body.token) throw new Error(body.error ?? `登录失败 (HTTP ${res.status})`);
    account = { hub, userToken: String(body.token), user: body.user ?? null, networkId: body.network_id ?? "" };
    saveAccount(account);
    return publicAccount();
  }

  const accountPath = (process.env.DSH_ANET_ACCOUNT ?? join(homedir(), ".anet", "dsh", "account.json"));
  function loadAccount() {
    try { return JSON.parse(readFileSync(accountPath, "utf8")); } catch { return null; }
  }
  function saveAccount(value) {
    mkdirSync(dirname(accountPath), { recursive: true, mode: 0o700 });
    writeFileSync(accountPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(accountPath, 0o600);
  }
  let account = loadAccount();
  function publicAccount() {
    return account
      ? { loggedIn: true, hub: account.hub, username: account.user?.username ?? account.username ?? "", networkId: account.networkId ?? "" }
      : { loggedIn: false };
  }

  async function listProjects() {
    const seen = new Map();
    const add = (path, label) => {
      if (!path || typeof path !== "string" || seen.has(path)) return;
      seen.set(path, { path, label: label || basename(path) || path });
    };
    for (const home of [process.env.DSH_HOME, join(homedir(), "Library", "Application Support", "DeepSeek Harness Desktop", "kernel-home")]) {
      if (!home) continue;
      try {
        const stored = JSON.parse(readFileSync(join(home, "storages", "workspace.json"), "utf8"));
        for (const workspace of Object.values(stored?.tables?.workspaces ?? {})) add(workspace.path, workspace.title);
      } catch { /* no workspace storage here */ }
    }
    const persistence = ctx.get("sessionPersistence");
    if (persistence !== undefined) {
      try { for (const entry of await persistence.list()) { const header = snapshotHeader(entry); add(header.cwd ?? header.meta?.cwd); } } catch { /* no sessions yet */ }
    }
    add(process.cwd(), "当前目录");
    const projects = [...seen.values()].slice(0, 50);
    return { projects, defaultProject: projects[0]?.path ?? process.cwd() };
  }

  async function sessionTitle(persistence, id) {
    try {
      const { events } = await persistence.inspect(id);
      const titled = events.find((event) => event.type === "session/title");
      const title = titled?.data?.title ?? titled?.data?.text;
      if (typeof title === "string" && title.trim()) return title.trim();
      const first = events.find((event) => event.type === "user/message");
      const content = first?.data?.message?.content ?? first?.data?.content;
      if (Array.isArray(content)) {
        const text = content.filter((block) => block?.type === "text").map((block) => block.text).join(" ").trim();
        if (text) return text.slice(0, 48);
      }
    } catch { /* unreadable session */ }
    return "";
  }

  async function listSessions() {
    const persistence = ctx.get("sessionPersistence");
    const sessions = [];
    if (persistence !== undefined) {
      try {
        for (const entry of await persistence.list()) {
          const header = snapshotHeader(entry);
          sessions.push({ id: header.id, cwd: header.cwd ?? header.meta?.cwd ?? "", createdAt: header.createdAt ?? null });
        }
      } catch { /* no persisted sessions */ }
    }
    sessions.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const recent = sessions.slice(0, 40);
    for (const session of recent) session.title = await sessionTitle(persistence, session.id);
    return { sessions: [...recent, ...sessions.slice(40, 200)] };
  }

  async function sessionById(id) {
    return (await listSessions()).sessions.find((session) => session.id === id);
  }

  function logout() {
    account = null;
    try { unlinkSync(accountPath); } catch { /* already gone */ }
    return { loggedIn: false };
  }

  function readJson(path) {
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
  }

  function fallbackUserToken(hub) {
    if (process.env.ANET_USER_TOKEN) return process.env.ANET_USER_TOKEN;
    if (account && account.hub === hub && account.userToken) return account.userToken;
    const localConfig = readJson(join(homedir(), ".anet", "config.json"));
    const localHub = String(localConfig?.hub ?? "").replace(/\/+$/, "");
    if (localHub === hub && localConfig?.token) return localConfig.token;
    const admin = readJson(join(homedir(), ".anet", "server", "admin-utok.json"));
    if (admin?.token && (localHub === hub || /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(hub))) return admin.token;
    return "";
  }

  async function migrateNodeIds() {
    let changed = false;
    for (const node of nodes) {
      if (node.nodeId) continue;
      const userToken = fallbackUserToken(node.hub);
      if (!userToken) {
        log(`node ${node.name} has no Hub node_id; log in through ANet or set ANET_USER_TOKEN to migrate it`);
        continue;
      }
      try {
        const minted = await mintNodeToken(node.hub, userToken, node.networkId, node.name, node.id);
        node.nodeId = minted.nodeId || node.id;
        node.token = minted.token;
        changed = true;
        log(`node ${node.name} bound to Hub node_id ${node.nodeId}`);
      } catch (error) {
        log(`node ${node.name} node_id migration failed: ${error?.message ?? error}`);
      }
    }
    if (changed) saveNodes(nodes, { path: registry.path });
  }

  async function createNode(draft) {
    let projectDir = draft.projectDir;
    let sessionId;
    if (draft.forkFrom) {
      const source = nodes.find((node) => node.id === draft.forkFrom);
      if (!source) throw new Error(`源节点不存在: ${draft.forkFrom}`);
      try {
        await ensureAgent(ctx, source);
        const childId = newSessionId(String(draft.name ?? source.name));
        const child = ctx.sessions.fork(source.sessionId, undefined, childId);
        await ctx.sessions.flush(child);
        sessionId = childId;
      } catch (error) {
        throw new Error(`fork 失败: ${error?.message ?? error}`);
      }
      projectDir = source.projectDir;
    }
    if (draft.sessionId) {
      const session = await sessionById(String(draft.sessionId));
      if (!session) throw new Error(`session 不存在: ${draft.sessionId}`);
      if (nodes.some((node) => node.sessionId === session.id)) throw new Error("这个 session 已经是另一个节点了");
      if (session.cwd) projectDir = session.cwd;
    }
    const fallback = ctx.agentDefaultModel.currentSelection();
    const base = normalizeNode({
      ...draft,
      projectDir,
      sessionId,
      token: draft.token ?? "",
      provider: draft.provider || fallback.provider,
      model: draft.model || fallback.model,
    });
    if (!base.token) {
      base.nodeId = base.nodeId || base.id;
      const userToken = draft.userToken || (account && account.hub === base.hub ? account.userToken : undefined);
      if (!userToken) throw new Error("请先登录人类账号，或提供 Node Token");
      const minted = await mintNodeToken(base.hub, userToken, base.networkId, base.name, base.nodeId);
      base.token = minted.token;
      base.nodeId = minted.nodeId || base.nodeId;
    }
    mkdirSync(base.projectDir, { recursive: true });
    return writeNode(base);
  }

  async function updateNode(id, draft) {
    const node = requireNode(id);
    let sessionId = node.sessionId;
    let projectDir = String(draft.projectDir ?? node.projectDir);
    if (draft.projectDir !== undefined && String(draft.projectDir) !== node.projectDir && draft.sessionId === undefined) {
      projectDir = String(draft.projectDir);
      sessionId = newSessionId(node.name);
    }
    if (draft.sessionId !== undefined && String(draft.sessionId) !== node.sessionId) {
      const session = await sessionById(String(draft.sessionId));
      if (!session) throw new Error(`session 不存在: ${draft.sessionId}`);
      if (nodes.some((other) => other.id !== id && other.sessionId === session.id)) throw new Error("这个 session 已经是另一个节点了");
      sessionId = session.id;
      if (session.cwd) projectDir = session.cwd;
    }
    return writeNode({
      ...node, ...draft, id: node.id,
      nodeId: String(draft.nodeId ?? node.nodeId ?? ""),
      name: String(draft.name ?? node.name).trim(),
      hub: String(draft.hub ?? node.hub).trim().replace(/\/+$/, ""),
      networkId: String(draft.networkId ?? node.networkId).trim(),
      token: String(draft.token ?? node.token).trim(),
      provider: String(draft.provider ?? node.provider ?? "").trim(),
      model: String(draft.model ?? node.model ?? "").trim(),
      projectDir,
      sessionId,
    });
  }

  async function deleteNode(id) {
    const node = requireNode(id);
    const runtime = runtimes.get(id);
    runtimes.delete(id);
    if (runtime) await runtime.loop.stop().catch(() => {});
    nodes.splice(nodes.indexOf(node), 1);
    saveNodes(nodes, { path: registry.path });
    return { nodes: nodes.map(publicNode) };
  }

  function callerNode() {
    const initiator = ctx.agents.currentInitiator?.();
    const sessionId = initiator?.session?.id;
    const bound = sessionId === undefined ? undefined : findNodeBySession(nodes, sessionId);
    return bound ?? nodes[0];
  }

  for (const spec of commhubToolSpecs(
    () => { const node = callerNode(); return node ? runtimes.get(node.id)?.client ?? null : null; },
    () => callerNode()?.name ?? "",
  )) {
    ctx.tools.register(defineTool({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: {
        schema: { type: "object", additionalProperties: true, properties: {
          ok: { type: "boolean", required: true }, id: { type: "string", required: true } } },
        render: (_args, value) => [{ type: "text", text: spec.render(value) }],
      },
      async execute(args) {
        const out = await spec.handler(args);
        log(`tool ${spec.name}${args?.alias ? ` → ${args.alias}` : ""}: ${out.id}`);
        return out;
      },
    }));
  }

  const ui = startConfigServer({
    listNodes: () => ({ nodes: nodes.map(publicNode) }),
    createNode,
    updateNode,
    deleteNode,
    login,
    logout,
    account: publicAccount,
    projects: listProjects,
    sessions: listSessions,
    defaults: () => ({ projectDir: process.cwd(), hub: nodes[0]?.hub ?? "http://127.0.0.1:9200" }),
    log,
  });

  ctx.effect(() => {
    let cancelled = false;
    log(`plugin loaded (${nodes.length} node${nodes.length === 1 ? "" : "s"})`);
    timer = setTimeout(() => {
      timer = null;
      void migrateNodeIds()
        .then(() => { if (!cancelled) restartAll(); })
        .catch((error) => log(`node_id migration failed: ${error?.message ?? error}`));
    }, 300);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      for (const id of [...runtimes.keys()]) stopNode(id);
      void ui.close();
    };
  }, "anet.lifecycle");
}
