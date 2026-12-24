import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOpenCodeCopresenceRuntime } from "./agent-node/src/runtime/opencode-copresence/runtime";
import { startModel } from "./model";

const root = mkdtempSync(join(tmpdir(), "anet-test227-"));
const project = join(root, "project");
const workDir = join(root, "node");
const config = join(workDir, ".config", "opencode");
mkdirSync(project, { mode: 0o700 });
mkdirSync(config, { recursive: true, mode: 0o700 });
const receipt = crypto.randomUUID();
const model = startModel(receipt);
writeFileSync(join(config, "opencode.json"), JSON.stringify(model.config), { mode: 0o600 });

const tmuxName = "opencode-test227-tui";
const socket = join(root, "tmux.sock");
const tmux = (args: string[]) => execFileSync("tmux", ["-S", socket, ...args], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
});
const alive = () => spawnSync("tmux", ["-S", socket, "has-session", "-t", tmuxName]).status === 0;
const pane = () => tmux(["capture-pane", "-p", "-t", tmuxName, "-S", "-200"]);
let runtime: Awaited<ReturnType<typeof openOpenCodeCopresenceRuntime>> | undefined;
const mcpCalls: Array<{ name: string; arguments: unknown }> = [];
let mcpAuthenticated = true;
let listed = false;
const mcpToken = crypto.randomUUID();
const mcpServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== "/mcp") return new Response("not found", { status: 404 });
    if (request.headers.get("authorization") !== `Bearer ${mcpToken}`) {
      mcpAuthenticated = false;
      return new Response("unauthorized", { status: 401 });
    }
    if (request.method === "GET") {
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    }
    const body: any = await request.json();
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const response = (result: unknown) => Response.json(
      { jsonrpc: "2.0", id: body.id, result },
      { headers: { "mcp-session-id": "test227-session" } },
    );
    if (body.method === "initialize") return response({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "test227-commhub", version: "1" },
    });
    if (body.method === "tools/list") {
      listed = true;
      return response({ tools: [{
        name: "send_message",
        description: "Send an informational CommHub message",
        inputSchema: {
          type: "object",
          properties: { alias: { type: "string" }, message: { type: "string" } },
          required: ["alias", "message"],
          additionalProperties: false,
        },
      }] });
    }
    if (body.method === "tools/call") {
      mcpCalls.push({ name: body.params?.name, arguments: body.params?.arguments });
      return response({ content: [{ type: "text", text: JSON.stringify({ ok: true, message_id: receipt }) }] });
    }
    if (body.method === "ping") return response({});
    return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not found" } });
  },
});

async function waitFor(ready: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return true;
    await Bun.sleep(100);
  }
  return false;
}

class Assertion extends Error {}
function check(ok: boolean, name: string) {
  if (!ok) throw new Assertion(name);
  console.log("PASS " + name);
}

let stage = "open";
try {
  const options = {
    cwd: project, tmuxRunner: tmux,
    expectedVersion: process.env.OPENCODE_VERSION_UNDER_TEST || "1.18.34",
    binarySearchPath: process.env.PATH || "",
    commhubMcpUrl: `http://127.0.0.1:${mcpServer.port}/mcp`,
    commhubToken: mcpToken, commhubAlias: "test227-node",
    startupTimeoutMs: 30_000,
  };
  // Exercise the default policy separately: safe V1 must discard the test
  // provider and disable local tools, while keeping authenticated MCP available.
  const safeDir = join(root, "safe");
  mkdirSync(join(safeDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
  const safeModel = "opencode/north-mini-code-free";
  writeFileSync(join(safeDir, ".config", "opencode", "opencode.json"),
    JSON.stringify({ ...model.config, model: safeModel }), { mode: 0o600 });
  runtime = await openOpenCodeCopresenceRuntime({ ...options, workDir: safeDir, model: safeModel });
  const safePath = runtime.attachScriptPath;
  const safe = readFileSync(safePath, "utf8");
  const inline = JSON.parse(safe.match(/^export OPENCODE_CONFIG_CONTENT='([^']+)'$/m)?.[1] ?? "{}");
  check(safe.includes("export OPENCODE_PURE='1'") &&
    safe.includes("export OPENCODE_DISABLE_PROJECT_CONFIG='true'"), "safe discovery");
  const configRoot = safe.match(/^export XDG_CONFIG_HOME='([^']+)'$/m)?.[1];
  const rendered = configRoot && JSON.parse(readFileSync(join(configRoot, "opencode/opencode.json"), "utf8"));
  check(rendered?.model === safeModel && !rendered.provider?.test227 && rendered.tools.bash === false &&
    rendered.permission.bash === "deny", "safe config");
  check((statSync(safePath).mode & 0o777) === 0o700 && !safe.includes("set -x"), "private launcher");
  check(safe.includes(" attach ") && safe.includes(runtime.sessionId), "safe attach");
  tmux(["new-session", "-d", "-s", tmuxName, "-x", "140", "-y", "45", safePath]);
  check(await waitFor(() => pane().includes("ctrl+p"), 30_000), "safe TUI");
  check(await waitFor(() => !mcpAuthenticated || listed, 5000) && mcpAuthenticated && listed,
    "safe MCP authentication");
  const info = "SAFE227_" + Date.now().toString(36);
  await runtime.notify(info);
  check(await waitFor(() => pane().includes(info), 5000) && !mcpCalls.length, "safe notice");
  await runtime.close();
  check(!existsSync(safePath), "safe launcher removed");
  check(!runtime.isRunning && await waitFor(() => !alive()), "safe close");
  // The final permission map can mask a disabled tool declaration. Check both
  // the generated launcher and the actual delivery below.
  check(inline.tools?.["commhub_*"] === true &&
    inline.permission?.["commhub_*"] === "allow", "MCP tool declaration");

  // test894 uses the same explicit opt-in for a loopback provider.
  listed = false;
  stage = "local provider";
  runtime = await openOpenCodeCopresenceRuntime({ ...options, workDir, model: model.config.model, unsafeTools: true });
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(runtime.url), "loopback");
  check(typeof runtime.sessionId === "string" && /^ses_/.test(runtime.sessionId), "session");
  check((await fetch(runtime.url + "/global/health")).status === 401, "unauthenticated health");
  const path = runtime.attachScriptPath;
  check((statSync(path).mode & 0o777) === 0o700, "launcher mode");
  const launcher = readFileSync(path, "utf8");
  check(launcher.includes(" attach ") && launcher.includes(runtime.sessionId), "official attach");
  check(!launcher.includes("set -x"), "launcher tracing");

  stage = "attach";
  tmux(["new-session", "-d", "-s", tmuxName, "-x", "140", "-y", "45", path]);
  check(alive(), "TUI alive");
  check(await waitFor(() => pane().includes("ctrl+p"), 30_000), "TUI ready");

  stage = "notice";
  const noticeMarker = `NOTICE227_${Date.now().toString(36)}`;
  await runtime.notify(`[dashboard] ${noticeMarker}`, 30_000);
  check(await waitFor(() => pane().includes(noticeMarker), 5_000), "notice visible");
  check(alive(), "TUI after notice");

  stage = "outbound";
  const outboundMarker = `OUTBOUND227_${Date.now().toString(36)}`;
  const outbound = await runtime.submit(
    `Call commhub_send_message with alias test227-target and message ${outboundMarker}. You must call the tool.`,
    45_000,
  );
  check(mcpAuthenticated && listed, "MCP authentication");
  const call = mcpCalls[0];
  check(mcpCalls.length === 1 && call.name === "send_message" &&
    (call.arguments as any)?.alias === "test227-target" &&
    (call.arguments as any)?.message === outboundMarker, "outbound delivery");
  check(outbound.replyText === "DELIVERED", "outbound receipt");

  stage = "first turn";
  const marker = `TUI227_${Date.now().toString(36)}`;
  const first = await runtime.submit(`Reply with exactly ${marker}`, 45_000);
  check(first.replyText === "ANSWER_" + marker, "first reply");
  check(!first.replyText.includes(noticeMarker), "notice isolated");
  check(await waitFor(() => pane().includes("ANSWER_" + marker)), "first reply rendered");
  check(alive(), "TUI after first");

  stage = "second turn";
  const second = await runtime.submit("Reply with exactly SECOND_TURN_OK", 45_000);
  check(second.replyText === "ANSWER_SECOND_TURN_OK", "second reply");
  check(await waitFor(() => pane().includes("ANSWER_SECOND_TURN_OK")), "second reply rendered");
  check(alive(), "TUI after second");
  check(runtime.isRunning, "runtime after second");
  check(model.seen.join(",") === `call,result,${marker},SECOND_TURN_OK` &&
    mcpAuthenticated && mcpCalls.length === 1, "turn sequence");

  stage = "close";
  await runtime.close();
  const refused = await fetch(runtime.url + "/global/health", {
    keepalive: false, signal: AbortSignal.timeout(2_000),
  }).then(() => false, (error) => error.code === "ConnectionRefused");
  check(!runtime.isRunning && refused, "runtime stopped");
  check(!existsSync(path), "launcher removed");
  check(await waitFor(() => !alive()), "TUI stopped");
} catch (error) {
  // Never dump the launcher's environment, pane contents or request headers.
  if (error instanceof Assertion) {
    console.error("FAIL: " + error.message);
    process.exitCode = 1;
  } else {
    console.error("ERROR: " + stage);
    process.exitCode = 2;
  }
} finally {
  await runtime?.close();
  if (alive()) tmux(["kill-session", "-t", tmuxName]);
  mcpServer.stop(true);
  model.stop();
  rmSync(root, { recursive: true, force: true });
}
