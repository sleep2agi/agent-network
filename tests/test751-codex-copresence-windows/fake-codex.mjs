import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const rpcLog = process.env.ANET_TEST751_RPC_LOG;
const log = (line) => { if (rpcLog) appendFileSync(rpcLog, `${line}\n`); };
process.on("uncaughtException", (error) => { log(`fatal:${error?.stack || error}`); process.exit(1); });
process.on("unhandledRejection", (error) => { log(`fatal:${error?.stack || error}`); process.exit(1); });
log(`invoke:${JSON.stringify(args)}`);

if (args[0] === "app-server") {
  log(`appsrv-home:${process.env.CODEX_HOME}`);
  const listen = args[args.indexOf("--listen") + 1];
  const url = new URL(listen);
  const sockets = new Set();
  const broadcast = (payload) => {
    const text = JSON.stringify(payload);
    for (const socket of sockets) socket.send(text);
  };
  let humanTurnActive = false;
  const server = Bun.serve({
    hostname: url.hostname,
    port: Number(url.port),
    fetch(req, server) {
      return server.upgrade(req) ? undefined : new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(ws) { sockets.add(ws); },
      close(ws) { sockets.delete(ws); },
      message(ws, data) {
        const msg = JSON.parse(String(data));
        if (!msg.id) return;
        const turnSuffix = msg.params?.expectedTurnId ? `:${msg.params.expectedTurnId}` : "";
        log(`rpc:${msg.method}${msg.params?.threadId ? `:${msg.params.threadId}` : ""}${turnSuffix}`);
        let result = {};
        if (msg.method === "thread/start") result = { thread: { id: "thread_windows_e2e" } };
        if (msg.method === "thread/resume") result = { thread: { id: msg.params.threadId } };
        if (msg.method === "turn/start") {
          result = { turn: { id: "turn_bootstrap" } };
          if (!humanTurnActive && msg.params.threadId === "thread_windows_e2e"
            && msg.params.input?.some(part => part.type === "text" && part.text.includes("anet-6312-first-contact"))) {
            const threadId = msg.params.threadId;
            const turnId = "turn_first_contact";
            const item = { id: "first-reply", type: "agentMessage", phase: "final_answer", text: "anet-6312-connected" };
            result = { turn: { id: turnId, status: "inProgress" } };
            // Acknowledge turn/start before streaming the model's response.
            setTimeout(() => {
              broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
              broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item } });
              broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [item] } } });
            }, 30);
          }
        }
        const turns = humanTurnActive
          ? [{ id: "turn_windows_human", status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: "human long turn" }] }] }]
          : [{ id: "turn_bootstrap", status: "completed", items: [] }];
        if (msg.method === "thread/read") result = {
          thread: {
            id: msg.params.threadId,
            // Match codex 0.155.1: metadata-only reads still identify the
            // persisted rollout and explicitly return an empty turns array.
            path: `${process.env.CODEX_HOME || "/fake-codex"}/sessions/rollout-${msg.params.threadId}.jsonl`,
            status: humanTurnActive ? { type: "active", activeFlags: [] } : { type: "idle" },
            turns: msg.params.includeTurns ? turns : [],
          },
        };
        // codex >=0.151 pages history; the bridge reads the newest turns here.
        if (msg.method === "thread/turns/list") result = { data: [...turns].reverse(), nextCursor: null, backwardsCursor: null };
        if (msg.method === "test/human-turn/start") {
          humanTurnActive = true;
          // Real Codex materializes a fresh deferred thread at its first turn.
          // The bridge intentionally refuses to promote before this exact
          // rollout exists, so the shared fake must model the disk boundary.
          if (process.env.CODEX_HOME) {
            const sessionDir = `${process.env.CODEX_HOME}/sessions/2026/10/07`;
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(`${sessionDir}/rollout-test-thread_windows_e2e.jsonl`, "{}\n");
          }
          result = { turnId: "turn_windows_human" };
          queueMicrotask(() => broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread_windows_e2e", turn: { id: "turn_windows_human", status: "inProgress" } } }));
        }
        if (msg.method === "test/tui-thread/create") {
          if (process.env.ANET_TEST751_MATERIALIZE_ON_CREATE === "1" && process.env.CODEX_HOME) {
            const sessionDir = `${process.env.CODEX_HOME}/sessions/2026/10/07`;
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(`${sessionDir}/rollout-test-thread_windows_e2e.jsonl`, "{}\n");
          }
          result = { threadId: "thread_windows_e2e" };
          queueMicrotask(() => broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_windows_e2e", threadSource: "user" } } }));
        }
        if (msg.method === "turn/steer") result = { turnId: msg.params.expectedTurnId };
        if (msg.method === "test/human-turn/complete") {
          humanTurnActive = false;
          result = { ok: true };
          queueMicrotask(() => {
            broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thread_windows_e2e", turnId: "turn_windows_human", item: { type: "agentMessage", phase: "final_answer", text: "windows steer completed" } } });
            broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thread_windows_e2e", turn: { id: "turn_windows_human", status: "completed" } } });
          });
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      },
    },
  });
  console.log(`listening on: ws://${server.hostname}:${server.port}`);
  // Keep the fake alive even when a detached tmux/ConPTY has no readable
  // stdin. The real app-server owns native handles; the fake must model that
  // lifetime explicitly instead of relying on an unresolved Promise alone.
  setInterval(() => {}, 1_000);
  await new Promise(() => {});
} else if (args[0] === "resume" || args.includes("--remote")) {
  const freshDeferred = args[0] !== "resume";
  const threadId = args.find((arg) => arg.startsWith("thread_")) ?? "thread_windows_e2e";
  log(`tui:${threadId}`);
  log(`tui-remote:${args[args.indexOf("--remote") + 1]}`);
  log(`tui-home:${process.env.CODEX_HOME}`);
  if (process.env.ANET_TEST751_MODEL_MIGRATION_PROMPT === "1") {
    // Upstream runs this picker before it constructs the main TUI, so there is
    // deliberately no OpenAI Codex banner to satisfy generic paint detection.
    console.log("Meet GPT-6 Sol");
    console.log("1. Try new model");
    console.log("2. Use existing model");
    console.log("enter/esc confirm · ctrl+c quit");
    // The real TUI switches its terminal to raw mode, so a numbered picker
    // receives one byte immediately. Model that boundary: requiring a newline
    // here would let a test pass with generic Enter even though production's
    // safe action is the explicit `2` choice.
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    const key = await Promise.race([
      new Promise((resolve) => process.stdin.once("data", (chunk) => resolve(String(chunk)))),
      Bun.sleep(8_000).then(() => { throw new Error("model migration prompt received no key"); }),
    ]);
    log(`tui-migration-key:${JSON.stringify(key)}`);
    if (key !== "2") throw new Error(`expected explicit keep-existing-model key 2, got ${JSON.stringify(key)}`);
    console.log("FAKE_CODEX_TUI_MODEL_KEPT");
  }
  console.log(">_ OpenAI Codex (test co-presence)");
  console.log(`FAKE_CODEX_TUI_RESUMED ${threadId}`);
  // Model the current input surface, not just a historical banner. The real
  // Codex TUI does not accept the first task until this composer is visible;
  // launch/readiness E2Es must exercise that same contract rather than rely
  // on a fake pane that can never become input-ready.
  console.log("› Ask Codex to do anything");
  if (process.env.ANET_TEST751_EXPECT_CODEX_HOME
    && process.env.CODEX_HOME !== process.env.ANET_TEST751_EXPECT_CODEX_HOME) {
    console.log("FAKE_CODEX_TUI_CLOUD_FALLBACK");
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
  }
  // Every TUI fixture must model the production second client, including the
  // short create/start/restart probes. Printing a pane and exiting can never
  // satisfy PID+birth+socket health, and would only test a weaker old launcher.
  const remote = args[args.indexOf("--remote") + 1];
  // #2255: like the real codex TUI (0.155.1 measured: banner at ~170 ms, websocket at ~221 ms) this fake paints before it
  // connects. ANET_TEST_TUI_CONNECT_DELAY_MS widens that gap so a launcher that probes the connection only once is caught.
  const connectDelay = Number(process.env.ANET_TEST_TUI_CONNECT_DELAY_MS || "0");
  if (connectDelay > 0) await Bun.sleep(connectDelay);
  const ws = new WebSocket(remote);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const request = (method) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timeout`)), 10_000);
    const listener = (event) => {
      const response = JSON.parse(String(event.data));
      if (response.id !== id) return;
      ws.removeEventListener("message", listener);
      clearTimeout(timer);
      response.error ? reject(new Error(response.error.message)) : resolve(response.result);
    };
    ws.addEventListener("message", listener);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: { threadId } }));
  });
  if (freshDeferred) await request("test/tui-thread/create");
  if (process.env.ANET_TEST751_LONG_TURN === "1") {
    const sentinel = process.env.ANET_TEST751_COMPLETE_LONG_TURN;
    console.log("FAKE_CODEX_TUI_FIRST_CONTACT_READY");
    for (let i = 0; i < 650 && !existsSync(sentinel + ".first"); i++) await Bun.sleep(100);
    if (!existsSync(sentinel + ".first")) throw new Error("first reply was never verified");
    await request("test/human-turn/start");
    console.log("FAKE_CODEX_TUI_LONG_TURN_READY");
    for (let i = 0; i < 600 && (!sentinel || !existsSync(sentinel)); i++) await Bun.sleep(100);
    if (!sentinel || !existsSync(sentinel)) throw new Error("long turn completion sentinel missing");
    await request("test/human-turn/complete");
    console.log("FAKE_CODEX_TUI_LONG_TURN_COMPLETED");
  }
  // Keep the root process and exact socket observable across the launcher's
  // WMI CreationDate and Get-NetTCPConnection snapshots. This applies after
  // both the short probe and the long-turn fixture: completing the synthetic
  // human turn must not make the second client disappear before attestation.
  // 🔴 #1342 —— 这个窗口必须**盖住检查器的预算**,不是随手取的 5 秒。
  //
  //   检查器(agent-network/bin/cli.ts):
  //     const TUI_HEALTH_MS = 25_000;
  //     while (Date.now() < tuiHealthDeadline && tui.exitCode === null) { …probe… }
  //                                              ↑ TUI 一退出,循环立刻结束
  //   同一段代码里记着一次实测:**单次探测 9963ms**(占 waited 的 96%)。
  //
  //   于是:检查器愿意等 25 秒,而这个夹具原来只多活 5 秒。探测慢的那些跑
  //   (~10s 一次)还没探完,夹具已经**正常退出**了 —— 检查器看到 exitCode 非 null,
  //   报「exited (code=0) before it connected」。那句话是**推论**:它其实连上了,
  //   只是没活到被拍到。快的跑里探测在 5 秒内返回,于是绿 —— 这就是那条 ~8% 的尾巴。
  //
  //   窗口取 25s + 5s 余量。改 TUI_HEALTH_MS 时**这里要跟着改**,两个数是一对。
  const HOLD_MS = 30_000;
  log(`tui-hold:enter ms=${HOLD_MS} ${new Date().toISOString()}`);
  await Bun.sleep(HOLD_MS);
  log(`tui-hold:leave ${new Date().toISOString()}`);
  ws.close();
} else if (args[0] === "--version") {
  console.log("codex-cli 1.0.0");
} else {
  console.error(`unexpected fake codex args: ${args.join(" ")}`);
  process.exit(2);
}
