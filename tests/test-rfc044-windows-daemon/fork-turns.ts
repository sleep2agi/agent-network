import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const forkKey = `sk-ci-${randomUUID()}`;
const seen = new Map<string, { marker: boolean; at: number }[]>();
type BusyStream = { openedAt: number; release: () => void };
type BusyTurn = {
  pending: Set<BusyStream>; first?: BusyStream; opened: number; released: number;
  closed: number; timedOut: number; requests: number; aux: number; releaseAt?: number; lastByteAt?: number;
  holdMs?: number; mainRequests: number; idle10?: boolean;
};
const turns = new Map<string, { marker: string; busy?: BusyTurn }>();
let codexHits = 0;
type AuthCounts = Record<"NONE" | "MATCH" | "MISMATCH", number>;
let codexAuthCounts: AuthCounts | undefined;
export function releaseBusy() {
  for (const { busy } of turns.values()) {
    if (!busy) continue;
    busy.releaseAt ??= performance.now();
    for (const stream of busy.pending) stream.release();
  }
}

export async function forkModel(req: Request, idle10 = false): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (path === "/fixture-health") return new Response("OK");
  const keys = [req.headers.get("x-api-key"), req.headers.get("authorization")?.replace(/^Bearer /i, "")].filter(Boolean);
  const auth = !keys.length ? "NONE" : keys.some(key => key !== forkKey) ? "MISMATCH" : "MATCH";
  if (path === "/v1/responses" && codexAuthCounts) codexAuthCounts[auth]++;
  if (auth !== "MATCH") return new Response(null, { status: 401 });
  if (path === "/v1/responses") codexHits++;
  if (path.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
  if (req.method !== "POST") return Response.json({ object: "list", data: [] });
  if (path !== "/v1/messages" && path !== "/v1/responses") return new Response(null, { status: 404 });
  const body = await req.json() as { model: string; stream?: boolean; messages?: { role: string; content: unknown }[] };
  const text = JSON.stringify(body);
  const turn = [...turns.keys()].reverse().find(id => text.includes(id));
  if (turn) {
    const item = turns.get(turn)!;
    seen.set(turn, [...(seen.get(turn) ?? []), { marker: text.includes(item.marker), at: Date.now() }]);
  }
  // History, title and summary calls may quote the marker. Only a standalone
  // dispatched task line in the final user message can open a busy stream.
  const lastUser = Array.isArray(body.messages) ? body.messages.findLast(message => message.role === "user")?.content : undefined;
  const userText = typeof lastUser === "string" ? [lastUser] : Array.isArray(lastUser)
    ? lastUser.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text as string) : [];
  const busy = path === "/v1/messages" && turn ? turns.get(turn)?.busy : undefined;
  if (busy) busy.requests++;
  const mainRequest = userText.some(part => part.split(/\r?\n/).some(line => line.trim() === `${turn}. Reply normally, no tools.`));
  if (path === "/v1/messages" && body.stream) {
    // A child turn can be the newest marker while also carrying the busy marker in history.
    for (const [id, item] of turns) {
      if (item.busy && text.includes(id) && !(id === turn && mainRequest)) item.busy.aux++;
    }
  }
  if (busy && mainRequest) busy.mainRequests++;
  const hold = busy && mainRequest && Boolean(busy.idle10) === idle10 ? busy : undefined;
  const reply = `FIXTURE_REPLY_${turn ?? "aux"}`;
  const id = `fixture_${randomUUID()}`;
  const message = { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null,
    stop_sequence: null, usage: { input_tokens: 10, output_tokens: 4 } };
  const part = { type: "output_text", text: reply, annotations: [] };
  const output = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed", content: [part] };
  const response = { id: `resp_${id}`, object: "response", status: "completed", model: body.model, output: [output],
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } };
  if (!body.stream) return Response.json(path === "/v1/messages"
    ? { ...message, stop_reason: "end_turn", content: [{ type: "text", text: reply }] } : response);
  let disconnectedEarly = false;
  let finished = false;
  let cancelHold: (() => void) | undefined;
  const disconnected = () => {
    if (finished || disconnectedEarly || !cancelHold || !hold) return;
    disconnectedEarly = true;
    cancelHold();
  };
  return new Response(new ReadableStream({ cancel: disconnected, async start(controller) {
    const send = (type: string, value: object) => controller.enqueue(new TextEncoder().encode(
      `event: ${type}\ndata: ${JSON.stringify({ ...value, type })}\n\n`));
    if (path === "/v1/messages") {
      send("message_start", { message });
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      if (hold) {
        hold.opened++;
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "streaming " } });
        const released = await new Promise<boolean>(resolve => {
          const finish = (ok: boolean) => {
            if (!hold.pending.delete(stream)) return;
            clearTimeout(deadline);
            if (stream === hold.first) hold.holdMs = Math.round(performance.now() - stream.openedAt);
            if (ok) hold.released++;
            else if (disconnectedEarly) hold.closed++;
            resolve(ok);
          };
          const stream = { openedAt: performance.now(), release: () => finish(true) };
          const deadline = setTimeout(() => { hold.timedOut++; finish(false); }, 90000);
          hold.first ??= stream;
          hold.pending.add(stream);
          cancelHold = () => finish(false);
          req.signal.addEventListener("abort", disconnected, { once: true });
          if (req.signal.aborted) disconnected();
          else if (hold.releaseAt !== undefined) stream.release();
        });
        if (!released || disconnectedEarly) {
          finished = true;
          req.signal.removeEventListener("abort", disconnected);
          if (!disconnectedEarly) controller.close();
          return;
        }
      }
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply } });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } });
      send("message_stop", {});
    } else {
      send("response.created", { response: { ...response, status: "in_progress", output: [] } });
      send("response.output_item.added", { output_index: 0, item: { ...output, status: "in_progress", content: [] } });
      send("response.content_part.added", { output_index: 0, content_index: 0, item_id: output.id, part: { ...part, text: "" } });
      send("response.output_text.delta", { output_index: 0, content_index: 0, item_id: output.id, delta: reply });
      send("response.output_text.done", { output_index: 0, content_index: 0, item_id: output.id, text: reply });
      send("response.content_part.done", { output_index: 0, content_index: 0, item_id: output.id, part });
      send("response.output_item.done", { output_index: 0, item: output });
      send("response.completed", { response });
    }
    controller.close();
    finished = true;
    if (hold) hold.lastByteAt = performance.now();
    req.signal.removeEventListener("abort", disconnected);
  } }), { headers: { "Content-Type": "text/event-stream" } });
}

type Mcp = (name: string, args: Record<string, unknown>) => Promise<any>;
type Wait = <T>(read: () => Promise<T | null | false>, label: string, ms?: number) => Promise<T>;
const safeCreateError = (code: unknown) => typeof code === "string" && code.length >= 1 && code.length <= 40 && !/[^a-z0-9_]/.test(code) ? code : "UNKNOWN";
const manifests = ["session", "resume", "sessionId", "codexThreadId"];
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const nodeDir = (cwd: string, name: string) => join(cwd, ".anet", "nodes", name);
const cfg = (cwd: string, name: string) => join(nodeDir(cwd, name), "config.json");
// Independent oracle: the pinned CLI's observed bucket must match this rule.
function expectedClaudeBucket(cwd: string) {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (key.length <= 200) return key;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = (Math.imul(31, hash) + cwd.charCodeAt(i)) | 0;
  return `${key.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}
const hubForkErrors = new Set(["runtime_invalid", "source_node_not_found", "source_not_found", "daemon_not_found",
  "no_host_supervisor_daemon", "runtime_not_supported", "forbidden", "node_name_conflict", "permission_denied"]);
const daemonForkStatuses = new Set(["failed", "rejected", "runtime_capability_check_failed"]);
const daemonForkErrors = new Set(["get_failed", "source_identity_mismatch", "source_path_unsafe", "source_changed_since_registration",
  "source_os_unsupported", "source_volume_probe_failed", "source_permission_denied", "source_config_missing", "source_secret_permissions_unverified",
  "cannot_clone_daemon", "runtime_not_in_local_allowlist", "node_name_conflict", "validate", "session_copy_failed", "prepare",
  "seed_rules", "copy_skills", "write_config", "codex_config", "secrets_source", "copy_secrets", "secrets_env", "bin", "workdir_registry", "fork_start"]);
function daemonForkErrorCode(error: unknown): string {
  if (typeof error !== "string") return "UNKNOWN";
  if (volumeProbeDetail(error)) return "source_volume_probe_failed";
  const prefix = error.split(":", 1)[0]!;
  if (daemonForkErrors.has(prefix)) return prefix;
  if (/^clone child died within [0-9]{1,9}ms$/.test(error)) return "child_exited_during_capability_check";
  if (error === "No available Fork folder. Choose another node name and retry.") return "no_available_fork_folder";
  if (error === "refusing to write the source token") return "source_token_refused";
  return "UNKNOWN";
}
function volumeProbeDetail(error: string | null): string | undefined {
  return /^source_volume_probe_failed \((ENOENT|EACCES|EPERM|ETIMEDOUT|ENOBUFS|OTHER|EXIT_[0-9]{1,10}|PARSE_(?:EMPTY|JSON|SID|FIELDS|ACE)|DRIVE_EMPTY)\): /.exec(error ?? "")?.[1];
}
function session(cwd: string, alias: string, codex: boolean) {
  const config = read(cfg(cwd, alias));
  const key = (codex ? ["codexThreadId", "session"] : manifests.slice(0, 3)).find(k =>
    typeof config[k] === "string" && /^[a-f0-9-]{36}$/i.test(config[k]));
  return key ? { key, id: config[key] as string } : null;
}
function archive(home: string, cwd: string, alias: string, codex: boolean, id: string) {
  const root = codex ? join(nodeDir(cwd, alias), "codex-home", "sessions") : join(home, ".claude", "projects");
  try {
    const found = readdirSync(root, { recursive: true }).map(String).filter(p =>
      codex ? p.endsWith(`-${id}.jsonl`) : basename(p) === `${id}.jsonl`);
    return found.length === 1 ? join(root, found[0]!) : undefined;
  }
  catch { return undefined; }
}

type SpellingFixture = { cwd: string; registered: string; dev: bigint; ino: bigint };
function spellingTrace(log: (event: string) => void) {
  const start = (stage: string) => log(`claude-spelling: stage=${stage}`);
  const fail = (stage: string, error: unknown) => {
    const safe = windowsProbeCode(error);
    log(`claude-spelling: stage=${stage}; failure=${safe}`);
  };
  function step<T>(stage: string, fn: () => T): T {
    start(stage);
    try { return fn(); } catch (error) { fail(stage, error); throw error; }
  }
  return { start, fail, step };
}

function checkSpellingIdentity(trace: ReturnType<typeof spellingTrace>, cwd: string, registered: string, original?: SpellingFixture) {
  const [a, b] = trace.step("STAT", () => [statSync(cwd, { bigint: true }), statSync(registered, { bigint: true })] as const);
  trace.step("IDENTITY", () => {
    assert(a.isDirectory() && b.isDirectory() && a.dev !== 0n && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev);
    if (original) assert(a.dev === original.dev && a.ino === original.ino, "source identity changed during Fork turn");
  });
  return { cwd, registered, dev: a.dev, ino: a.ino };
}

function windowsProbeCode(error: unknown) {
  const { code, killed, signal } = (error ?? {}) as { code?: string; killed?: boolean; signal?: string };
  if (code === "ERR_ASSERTION") return "ASSERT";
  if (killed && signal === "SIGTERM") return "ETIMEDOUT";
  return code && ["ETIMEDOUT", "ENOENT", "EACCES", "EPERM"].includes(code) ? code : "OTHER";
}

export async function prepareWindowsSpelling(work: string, systemRoot: string, log: (event: string) => void): Promise<SpellingFixture | null> {
  const trace = spellingTrace(log);
  const project = join(dirname(work), "LongFixtureProject");
  trace.step("MKDIR", () => mkdirSync(project, { mode: 0o700 }));
  const cwd = trace.step("REALPATH", () => realpathSync.native(project));
  const system32 = join(systemRoot, "System32");
  const cmd = join(system32, "cmd.exe");
  async function step<T>(stage: string, run: () => Promise<T>) {
    trace.start(stage);
    try { return await run(); } catch (error) { trace.fail(stage, error); throw error; }
  }
  const shortName = async () => basename((await exec(cmd,
    ["/d", "/c", "for %I in (LongFixtureProject) do @echo %~sI"], {
      cwd: dirname(cwd), encoding: "utf8", timeout: 5000, windowsHide: true, windowsVerbatimArguments: true,
    })).stdout.trim());
  let short = await step("SHORT_1", shortName);
  if (!/~\d+$/i.test(short)) {
    try {
      await step("SETSHORT", () => exec(join(system32, "fsutil.exe"), ["file", "setshortname", cwd, "LONGFI~1"], { windowsHide: true, timeout: 5000 }));
    } catch (error) {
      // A nonzero exit can mean short-name creation is unavailable; a timeout is a failed probe.
      if (typeof (error as { code?: unknown } | undefined)?.code !== "number" || windowsProbeCode(error) === "ETIMEDOUT") throw error;
    }
    short = await step("SHORT_2", shortName);
  }
  return /~\d+$/i.test(short) ? checkSpellingIdentity(trace, cwd, join(dirname(cwd), short)) : null;
}

export async function forkTurns(input: {
  mcp: Mcp; wait: Wait; daemonId: string; work: string; home: string; codex?: string;
  windowsSpelling?: SpellingFixture | null; log: (event: string) => void;
  modelPort: number;
  prepareBusyIdle10?: () => void;
  observeCodex?: (label: string) => () => { responses: number; dns: boolean };
  createStatus: (id: string) => { status: string; error: string | null } | null;
  stopStatus: (id: string) => string | null;
}) {
  const { mcp, wait, daemonId, work, home, log } = input;
  async function createNode(label: string, node_spec: Record<string, unknown>) {
    let result;
    try { result = await mcp("create_node", { daemon_node_id: daemonId, node_spec }); }
    catch (error) {
      log(`${label}: stage=MCP_CREATE; failure=${windowsProbeCode(error)}; hub_error=UNKNOWN`);
      throw error;
    }
    if (!result?.ok || !result.request_id) log(`${label}: stage=MCP_CREATE; failure=ASSERT; hub_error=${safeCreateError(result?.error)}`);
    return result;
  }
  const windows = process.platform === "win32";
  const passed = new Set<string>();
  let windowsLongMaxPath = false;
  const registry = join(work, ".anet", "child-workdirs.json");
  function seedCodexProvider(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "config.toml");
    const selection = 'model_provider = "fork_local"\n';
    const provider = ['[model_providers.fork_local]', 'name = "fork_local"',
      `base_url = "http://127.0.0.1:${input.modelPort}/v1"`, 'env_key = "OPENAI_API_KEY"', 'wire_api = "responses"', ''].join("\n");
    const prior = existsSync(file) ? readFileSync(file, "utf8") : "";
    assert(!/^\s*(?:openai_base_url|model_provider)\s*=|^\s*\[model_providers\.fork_local\]/m.test(prior),
      "unexpected fixture Codex provider already set");
    writeFileSync(file, `${selection}${prior}\n${provider}`, { mode: 0o600 });
  }
  const send = async (alias: string, marker: string, source: boolean, busy = false, idle10 = false) => {
    const turn = `TURN_${randomUUID()}`;
    turns.set(turn, { marker, busy: busy ? { pending: new Set(), opened: 0, released: 0, closed: 0, timedOut: 0, requests: 0, aux: 0,
      mainRequests: 0, idle10 } : undefined });
    const result = await mcp("send_task", { alias, task: `${turn}. Reply normally, no tools.${source ? ` Remember ${marker}.` : ""}` });
    assert(result.ok && (result.task_id ?? result.message_id), "Hub dispatch rejected");
    return { turn, task: result.task_id ?? result.message_id };
  };
  const status = async (task: string) => { const result = await mcp("get_task", { task_id: task }); return result.task ?? result; };
  const reply = async (sent: { turn: string; task: string }) => wait(async () => {
    const row = await status(sent.task);
    if (["failed", "cancelled", "replied"].includes(row.status)) {
      assert.equal(row.status, "replied", "Hub task did not reply");
      assert(String(row.result).includes(`FIXTURE_REPLY_${sent.turn}`), "Hub reply not from the matching loopback model turn");
      return true;
    }
    return null;
  }, "model turn reply", 45000);
  async function codexTurn(label: string, role: "source" | "child", provider: "GLOBAL_HOME" | "NODE_CODEX_HOME",
    alias: string, marker: string) {
    assert(!codexAuthCounts, "overlapping Codex auth observation");
    const counts: AuthCounts = { NONE: 0, MATCH: 0, MISMATCH: 0 };
    codexAuthCounts = counts;
    try {
      const sent = await send(alias, marker, role === "source");
      await reply(sent);
      assert(counts.MATCH >= 1 && counts.NONE === 0 && counts.MISMATCH === 0, "Codex fixture auth gate failed");
      return sent;
    } finally {
      codexAuthCounts = undefined;
      log(`${label}: role=${role}; provider=${provider}; key_source=DAEMON_DEFAULTS; auth_NONE=${counts.NONE}; auth_MATCH=${counts.MATCH}; auth_MISMATCH=${counts.MISMATCH}`);
    }
  }
  const online = async (alias: string) => wait(async () => {
    const { session } = await mcp("get_session_status", { alias });
    return session?.node_id && session.status === "idle" ? session : null;
  }, "node registration", 35000);
  let busyHoldMax = 0;
  async function busyIdle10() {
    assert(input.prepareBusyIdle10, "missing idle-10 control listener");
    input.prepareBusyIdle10();
    const alias = "src-busy-idle10";
    const created = await createNode("busy-idle10", { name: alias, runtime: "claude-agent-sdk", channels: [], model: "claude-sonnet-4-5" });
    assert(created.ok && created.request_id, "idle-10 control source rejected");
    const source = await online(alias);
    const sent = await send(alias, `CANARY_${randomUUID()}`, false, true, true);
    const state = turns.get(sent.turn)!.busy!;
    await wait(async () => Boolean(state.first), "busy source stream and archive growth", 20000);
    // Deliberately send no more bytes for 15 s on the separate idle-10 listener.
    const started = state.first!.openedAt;
    await Bun.sleep(Math.max(0, 15000 - (performance.now() - started)));
    // Snapshot the first stream: a retry can itself close during the observation window.
    const reproduced = state.closed >= 1 && state.released === 0 && state.timedOut === 0 &&
      !state.pending.has(state.first!) && state.holdMs !== undefined && state.holdMs >= 8000 && state.holdMs < 15000;
    log(`busy-idle10: reproduced=${reproduced ? "YES" : "NO"}; opened=${state.opened}; released=${state.released}; closed_before_release=${state.closed}; busy_hold_ms=${state.holdMs ?? "NONE"}`);
    assert(reproduced, "idle-10 control did not close its first held stream");
    let outcome: "RETRIED" | "FAILED" | "STILL_RUNNING" = "STILL_RUNNING";
    const deadline = started + state.holdMs! + 180000;
    do {
      const row = await status(sent.task);
      if (state.mainRequests > 1) { outcome = "RETRIED"; break; }
      if (["failed", "cancelled", "expired"].includes(row.status) ||
        (row.status === "replied" && !String(row.result).includes(`FIXTURE_REPLY_${sent.turn}`))) { outcome = "FAILED"; break; }
      assert(["created", "delivered", "acked", "running"].includes(row.status), "unexpected idle-10 source task status");
      if (performance.now() < deadline) await Bun.sleep(Math.min(1000, Math.max(0, deadline - performance.now())));
    } while (performance.now() < deadline);
    if (state.mainRequests > 1) outcome = "RETRIED";
    log(`busy-idle10: source_outcome=${outcome}; main_requests=${state.mainRequests}`);
    const stopped = await mcp("stop_node", { node_id: source.node_id });
    assert(stopped.ok && stopped.request_id, "idle-10 control stop rejected");
    await wait(async () => input.stopStatus(stopped.request_id) === "stopped" ? true : null, "stop acknowledgement", 30000);
  }
  async function cell(label: string, policy: "new_empty" | "share_source", copy: boolean, codex = false, spelling = false, busy = false,
    project?: "underscore" | "long") {
    log(`${label}: START`);
    const alias = `src-${label}`, childName = `dst-${label}`;
    let cwd = work;
    let registered: string | undefined;
    const traceSpelling = spelling && process.platform === "win32";
    const trace = traceSpelling ? spellingTrace(log) : undefined;
    const windowsSpelling = traceSpelling ? input.windowsSpelling : undefined;
    if (project) {
      cwd = join(work, project === "long" ? "p".repeat(Math.max(16, 205 - work.length)) : "with_under");
      if (project === "long" && process.platform === "win32") {
        // The bundled provider is not guaranteed to opt into Win32 long paths.
        const longest = Math.max(join(nodeDir(cwd, childName), "config.json").length,
          join(home, ".claude", "projects", expectedClaudeBucket(cwd), `${"a".repeat(36)}.jsonl`).length);
        if (longest >= 260) {
          windowsLongMaxPath = true;
          log(`${label}: NOT_RUN (required config or transcript path exceeds the classic Win32 MAX_PATH limit)`);
          return;
        }
      }
      mkdirSync(cwd, { mode: 0o700 });
      cwd = realpathSync.native(cwd);
      assert(project === "long" ? cwd.length > 200 : basename(cwd).includes("_"), "archive key fixture not exercised");
    }
    if (spelling) {
      if (traceSpelling) {
        assert.notEqual(windowsSpelling, undefined, "Windows spelling preflight did not run");
        if (windowsSpelling === null) { log(`${label}: NOT_RUN (scratch volume did not expose an 8.3 alias)`); return; }
        ({ cwd, registered } = windowsSpelling!);
      } else {
        cwd = join((process.platform === "darwin" ? home : dirname(work)), "LongFixtureProject");
        mkdirSync(cwd, { mode: 0o700 });
        cwd = realpathSync.native(cwd);
        registered = cwd === cwd.normalize("NFD") ? cwd.normalize("NFC") : cwd.normalize("NFD");
        assert.notEqual(registered, cwd, "NFC/NFD fixture did not differ");
        const a = statSync(cwd, { bigint: true }), b = statSync(registered, { bigint: true });
        assert(a.ino !== 0n && a.ino === b.ino && a.dev === b.dev, "alternate spelling did not resolve to source identity");
      }
    }
    // Create resolves an existing node-local CODEX_HOME at launch. A no-copy
    // Fork without one instead uses the fresh HOME's default .codex directory.
    if (codex) seedCodexProvider(join(nodeDir(cwd, alias), "codex-home"));
    trace?.start("MCP_CREATE");
    const created = await createNode(label, { name: alias, runtime: codex ? "codex-sdk" : "claude-agent-sdk", channels: [],
      model: codex ? "gpt-5.4" : "claude-sonnet-4-5", ...(spelling || project ? { workdir: cwd } : {}) });
    assert(created.ok && created.request_id, "source create rejected");
    log(`${label}: source create accepted`);
    const source = await online(alias);
    const marker = `CANARY_${randomUUID()}`;
    const seeded = codex ? await codexTurn(label, "source", "NODE_CODEX_HOME", alias, marker) : await send(alias, marker, true);
    if (!codex) await reply(seeded);
    assert(seen.get(seeded.turn)?.some(x => x.marker), "source request lacks canary");
    const original = await wait(async () => session(cwd, alias, codex), "source session config key", 15000);
    const file = await wait(async () => {
      const path = archive(home, cwd, alias, codex, original.id);
      return path && readFileSync(path, "utf8").includes(marker) ? path : null;
    }, "CLI source archive with canary", 15000);
    const rel = relative(codex ? nodeDir(cwd, alias) : join(home, ".claude", "projects"), file);
    // Log only the structure of the real key: replace the temporary home and session identifier.
    const bucket = dirname(rel);
    const spellingKey = codex ? "node-local-rollout" : bucket === expectedClaudeBucket(cwd) ? "canonical" :
      registered && bucket === expectedClaudeBucket(registered) ? "registered" : "other-native";
    log(`${label}: source config_key=${original.key}; archive_key=${spellingKey}; bucket_sha256=${new Bun.CryptoHasher("sha256").update(bucket).digest("hex")}`);
    assert(spellingKey !== "other-native", "native Claude archive key mismatch");
    if (registered) {
      const entries = read(registry);
      entries[alias] = registered;
      writeFileSync(registry, JSON.stringify(entries) + "\n", { mode: 0o600 });
    }
    const before = statSync(file).size;
    const pidFile = join(nodeDir(cwd, alias), ".pid");
    const readPid = () => {
      try {
        const text = readFileSync(pidFile, "utf8").trim();
        return /^[1-9]\d{0,8}$/.test(text) ? Number(text) : undefined;
      } catch { return undefined; }
    };
    const pid = busy ? readPid() : undefined;
    const sourceAlive = () => {
      if (!pid || pid <= 1 || readPid() !== pid) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const busyTask = busy ? await send(alias, marker, false, true) : undefined;
    const streams = busyTask ? turns.get(busyTask.turn)!.busy! : undefined;
    const mainPending = () => Boolean(streams?.first && streams.pending.has(streams.first));
    let releaseSize: number | undefined;
    const forkAndTurn = async () => {
      if (streams) await wait(async () => mainPending() && sourceAlive() && statSync(file).size > before, "busy source stream and archive growth", 20000);
      const requested = performance.now();
      const fork = await mcp("clone_node", { source_node_id: source.node_id, daemon_node_id: daemonId, name: childName,
        copy_session: copy, copy_secrets: false, copy_skills: false, copy_rules: false, workdir_policy: policy });
      if (!fork.ok || !fork.request_id) {
        const error = fork.error;
        log(`${label}: hub_fork_error=${typeof error === "string" && /^[a-z_]+$/.test(error) && hubForkErrors.has(error) ? error : "UNKNOWN"}`);
      }
      assert(fork.ok && fork.request_id, "Hub Fork rejected");
      await wait(async () => {
        const state = input.createStatus(fork.request_id);
        if (state && daemonForkStatuses.has(state.status)) {
          const code = daemonForkErrorCode(state.error);
          const detail = volumeProbeDetail(state.error);
          log(`${label}: daemon_fork_status=${state.status}; daemon_fork_error=${code}${detail ? `; volume_probe=${detail}` : ""}`);
          throw Error("daemon Fork failed");
        }
        return state?.status === "succeeded" ? true : null;
      }, "Fork Hub registration", 35000);
      const child = await online(childName);
      assert.notEqual(child.node_id, source.node_id, "Fork reused source node ID");
      const target = policy === "share_source" ? cwd : join(work, "clone-work", childName);
      const resumed = session(target, childName, codex);
      if (copy) assert.equal(resumed?.id, original.id, "Fork lost the source session before the first child turn");
      else assert.notEqual(resumed?.id, original.id, "copy_session=false reused the source session ID");
      let childProvider: "GLOBAL_HOME" | "NODE_CODEX_HOME" = "GLOBAL_HOME";
      if (codex) {
        // A copied rollout creates node-local CODEX_HOME, but Fork does not copy
        // config.toml. Seed only the fixture endpoint, after checking the resume ID.
        const childHome = join(nodeDir(target, childName), "codex-home");
        if (copy) assert(existsSync(childHome), "Fork did not create the rollout home");
        if (existsSync(childHome)) {
          seedCodexProvider(childHome);
          childProvider = "NODE_CODEX_HOME";
        }
      }
      if (busyTask) {
        const active = await status(busyTask.task);
        assert(mainPending() && sourceAlive() && streams!.first!.openedAt <= requested && !["replied", "failed", "cancelled"].includes(active.status), "source no longer busy at Fork registration");
      }
      const sent = codex ? await codexTurn(label, "child", childProvider, childName, marker) : await send(childName, marker, false);
      if (!codex) await reply(sent);
      const requests = seen.get(sent.turn) ?? [];
      assert(requests.length && (copy ? requests.some(x => x.marker) : requests.every(x => !x.marker)), "child model input canary expectation failed");
      if (busyTask) {
        assert(mainPending() && sourceAlive(), "main busy stream expired before child reply");
        releaseSize = statSync(file).size;
        releaseBusy();
        await reply(busyTask);
      }
      return child;
    };
    const child = await forkAndTurn().finally(async () => {
      if (!busyTask || !streams) return;
      const [task, session] = await Promise.all([
        status(busyTask.task).then(row => row?.status).catch(() => undefined),
        mcp("get_session_status", { alias }).then(row => row?.session?.node_id === source.node_id ? row.session.status : undefined).catch(() => undefined),
      ]);
      const allow = (value: unknown, permitted: string[]) => typeof value === "string" && permitted.includes(value) ? value : "UNKNOWN";
      let grew = false;
      try { grew = releaseSize !== undefined && statSync(file).size > releaseSize; } catch { /* file missing */ }
      const ms = streams.releaseAt === undefined || streams.lastByteAt === undefined ? "NONE" : Math.round(streams.lastByteAt - streams.releaseAt);
      if (streams.holdMs !== undefined) busyHoldMax = Math.max(busyHoldMax, streams.holdMs);
      log(`${label}: busy_streams_opened=${streams.opened}; busy_streams_released=${streams.released}; closed_before_release=${streams.closed}; busy_streams_timed_out=${streams.timedOut}; busy_turn_requests=${streams.requests}; aux_turn_requests=${streams.aux}; busy_hold_ms=${streams.holdMs ?? "NONE"}; release_to_last_byte_enqueued_ms=${ms}; task_status=${allow(task, ["created", "delivered", "acked", "running", "replied", "failed", "cancelled", "expired"])}; source_session_status=${allow(session, ["idle", "working", "blocked", "error", "waiting_input", "offline"])}; source_alive=${sourceAlive() ? "YES" : "NO"}; transcript_grew_after_release=${grew ? "YES" : "NO"}`);
    });
    if (process.platform === "win32" && label === "claude-negative") {
      const refused = await mcp("clone_node", { source_node_id: source.node_id, daemon_node_id: daemonId,
        name: "dst-secret-refused", copy_session: false, copy_secrets: true, workdir_policy: "share_source" });
      assert(refused.ok && refused.request_id, "secret-refusal request did not reach daemon");
      await wait(async () => {
        const row = input.createStatus(refused.request_id);
        if (row?.status === "succeeded") throw Error("Windows Fork unexpectedly copied secrets");
        return row?.status === "failed" && row.error?.startsWith("source_secret_permissions_unverified:") ? true : null;
      }, "Windows explicit secret copy refusal", 20000);
      log("claude-windows-explicit-secrets: PASS (daemon rejected copy_secrets=true)");
      passed.add("claude-windows-explicit-secrets");
    }
    for (const node_id of [child.node_id, source.node_id]) {
      const stopped = await mcp("stop_node", { node_id });
      assert(stopped.ok && stopped.request_id, "Hub stop rejected");
      await wait(async () => input.stopStatus(stopped.request_id) === "stopped" ? true : null, "stop acknowledgement", 30000);
    }
    if (trace && windowsSpelling) {
      checkSpellingIdentity(trace, windowsSpelling.cwd, windowsSpelling.registered, windowsSpelling);
      log(`${label}: post_turn_identity=PASS`);
    }
    const pass = () => {
      passed.add(label);
      log(`${label}: PASS (${policy}, copy_session=${copy}, source and distinct child registered, child Hub reply, canary=${copy})`);
    };
    if (codex) return pass;
    pass();
  }
  log("grok: NOT_RUN (no approved pinned login-free loopback artifact)");
  if (windows) {
    log("codex: NOT_RUN (product does not support codex-sdk on Windows)");
    const result = await mcp("create_node", { daemon_node_id: daemonId,
      node_spec: { name: "src-codex-unsupported", runtime: "codex-sdk", channels: [], model: "gpt-5.4" } });
    const code = safeCreateError(result.error);
    if (result.ok !== false || result.request_id || code !== "runtime_not_in_local_allowlist") {
      log(`codex-windows-create-refusal: FAIL; hub_error=${code}; accepted=${result.ok === true || Boolean(result.request_id) ? "YES" : "NO"}`);
      throw Error("Windows Hub did not reject codex-sdk with the expected runtime error");
    }
    log(`codex-windows-create-refusal: PASS; hub_error=${code}`);
    passed.add("codex-windows-create-refusal");
  }
  await cell("claude-negative", "new_empty", false);
  await cell("claude-new", "new_empty", true);
  await cell("claude-share", "share_source", true);
  await cell("claude-underscore", "share_source", true, false, false, false, "underscore");
  await cell("claude-long", "share_source", true, false, false, false, "long");
  await cell("claude-spelling", "share_source", true, false, true);
  const busyLabels = Array.from({ length: windows ? 20 : 5 }, (_, i) => `claude-busy-${i + 1}`);
  try {
    for (const label of busyLabels) await cell(label, "new_empty", true, false, false, true);
  } finally {
    log(`claude-busy: busy_hold_max_ms=${busyHoldMax}; passed=${busyLabels.filter(label => passed.has(label)).length}; target=${busyLabels.length}`);
  }
  assert(busyLabels.every(label => passed.has(label)), "native Claude busy Fork requires every sample to pass");
  log(`claude-busy: PASS ${busyLabels.length}/${busyLabels.length}`);
  if (windows) {
    await busyIdle10();
    const required = ["claude-windows-explicit-secrets", "claude-negative", "claude-new", "claude-share", "claude-underscore",
      "claude-spelling", ...busyLabels, "codex-windows-create-refusal"];
    if (!windowsLongMaxPath) required.push("claude-long");
    const missing = required.filter(label => !passed.has(label));
    if (missing.length) log(`windows-fork-required: FAIL; missing=${missing.join(",")}`);
    assert.equal(missing.length, 0, "Windows Fork required cases did not all pass");
    log("windows-fork-required: PASS");
    return;
  }
  if (!input.codex) { log("codex: NOT_RUN (pinned @openai/codex@0.133.0 native npm binary unavailable)"); return; }
  assert(Number.isInteger(input.modelPort) && input.modelPort > 0 && input.modelPort <= 65535 && input.modelPort !== 9200);
  seedCodexProvider(join(home, ".codex"));
  async function codexCell(label: string, policy: "new_empty" | "share_source", copy: boolean) {
    const report = input.observeCodex?.(label);
    const before = codexHits;
    let evidence: ReturnType<NonNullable<typeof report>> | undefined;
    let pass: (() => void) | undefined;
    try { pass = await cell(label, policy, copy, true); }
    finally { evidence = report?.(); }
    assert(codexHits > before && (!evidence || evidence.responses >= 1), "no loopback Codex Responses request");
    assert(!evidence?.dns, "Codex SDK reported DNS failure");
    assert(pass, "Codex case did not complete");
    pass();
  }
  await codexCell("codex-negative", "new_empty", false);
  await codexCell("codex-new", "new_empty", true);
  await codexCell("codex-share", "share_source", true);
}
