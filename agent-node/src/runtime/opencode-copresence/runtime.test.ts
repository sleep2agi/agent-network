import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { spawn, spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, setSystemTime, test } from "bun:test";
import { runtimeErrorReplyText } from "../unverified-reply-text";
import { OpenCodeProviderError } from "../opencode-provider-error";
import {
  linuxProcessGroupIsGone,
  readLinuxProcessGroupIdentity,
  sameLinuxProcessGroupIdentity,
  signalExactLinuxProcessGroup,
} from "./process-group";
import {
  OPENCODE_COMMHUB_TOKEN_ENV,
  OpenCodeCopresenceOwnerLeftError,
  OpenCodeCopresenceTimeoutError,
  openVettedOpenCodeCopresence,
  parseMessageReply,
  requireOpenCodeCopresenceModel,
  wireOpenCodeCommhubMcp,
  writeOpenCodeCommhubInstructions,
  removeOwnOpenCodeCommhubInstructions,
  renderOpenCodeCommhubInstructions,
  wireOpenCodeDefaultModel,
} from "./runtime";

const FAKE = `#!/usr/bin/env node
const http = require("http");
const { argv, env } = process;
const args = argv.slice(2);
const command = args[0];
const value = (flag) => args[args.indexOf(flag) + 1];
const expectedAuth = "Basic " + Buffer.from((env.OPENCODE_SERVER_USERNAME || "opencode") + ":" + env.OPENCODE_SERVER_PASSWORD).toString("base64");
if (command === "serve") {
  const port = Number(value("--port"));
  const statuses = {};
  const messages = {};
  let statusPolls = 0;
  let sessionLookupPolls = 0;
  const aborted = {};
  let lastResponse = null;
  const trace = (line) => { if (env.FAKE_LOG) require("fs").appendFileSync(env.FAKE_LOG, line + "\\n"); };
  const server = http.createServer(async (req, res) => {
    trace(req.method + " " + req.url);
    if (req.headers.authorization !== expectedAuth) { res.writeHead(401); return res.end("unauthorized"); }
    const body = await new Promise((resolve) => { let s=""; req.on("data", c => s+=c); req.on("end", () => resolve(s)); });
    const json = body ? JSON.parse(body) : {};
    if (req.url === "/global/health") return send(res, { healthy:true, version:"1.18.34" });
    if (req.url === "/session/status") {
      statusPolls += 1;
      const slowAt = Number(env.FAKE_STATUS_SLOW_POLL || 0);
      const slowMs = Number(env.FAKE_STATUS_SLOW_MS || 0);
      const errorAt = Number(env.FAKE_STATUS_ERROR_POLL || 0);
      const malformedAt = Number(env.FAKE_STATUS_MALFORMED_POLL || 0);
      const slowList = String(env.FAKE_STATUS_SLOW_POLLS || slowAt || "").split(",").filter(Boolean).map(Number);
      if (slowList.includes(statusPolls) && slowMs > 0) await new Promise((r) => setTimeout(r, slowMs));
      if (errorAt && statusPolls === errorAt) { res.writeHead(500); return res.end("status exploded"); }
      if (malformedAt && statusPolls === malformedAt) return send(res, ["not", "a", "map"]);
      const typelessAt = Number(env.FAKE_STATUS_TYPELESS_POLL || 0);
      if (typelessAt && statusPolls === typelessAt) {
        const onlyKey = Object.keys(statuses)[0] || "ses_test123";
        return send(res, { [onlyKey]: {} });
      }
      return send(res, statuses);
    }
    if (req.url === "/session" && req.method === "POST") {
      const id = "ses_test123";
      messages[id] = [];
      const busyMs = Number(env.FAKE_INITIAL_BUSY_MS || 0);
      if (busyMs > 0) { statuses[id] = { type:"busy" }; setTimeout(() => delete statuses[id], busyMs); }
      return send(res, { id, title:json.title });
    }
    const sessionMatch = req.url.match(/^\\/session\\/(ses_[A-Za-z0-9]+)$/);
    if (sessionMatch && req.method === "GET") {
      if (env.FAKE_SESSION_LOOKUP_MISSING === "1" || !messages[sessionMatch[1]]) {
        sessionLookupPolls += 1;
        const slowAt = Number(env.FAKE_SESSION_LOOKUP_SLOW_POLL || 0);
        const slowMs = Number(env.FAKE_SESSION_LOOKUP_SLOW_MS || 0);
        if (slowAt && sessionLookupPolls === slowAt && slowMs > 0) await new Promise((r) => setTimeout(r, slowMs));
        res.writeHead(404); return res.end("session not found");
      }
      return send(res, { id:sessionMatch[1] });
    }
    if (req.url === "/tui/show-toast" && req.method === "POST") {
      const expectedSender = env.FAKE_EXPECT_NOTICE_SENDER || "";
      const expectedTitle = expectedSender
        ? "Agent Network · 来自 " + expectedSender
        : "Agent Network message";
      const expectedPrefix = expectedSender
        ? "[来自 " + expectedSender + "] notice:"
        : "notice:";
      if (json.title !== expectedTitle || json.variant !== "info" || json.duration !== 15000) {
        res.writeHead(400); return res.end("invalid notification toast");
      }
      if (!(json.message || "").startsWith(expectedPrefix)) {
        res.writeHead(400); return res.end("missing notification message");
      }
      return send(res, true);
    }
    const abortMatch = req.url.match(/^\\/session\\/(ses_[A-Za-z0-9]+)\\/abort$/);
    if (abortMatch && req.method === "POST") {
      if (env.FAKE_ABORT_STATUS) {
        res.writeHead(Number(env.FAKE_ABORT_STATUS));
        return res.end("abort refused");
      }
      aborted[abortMatch[1]] = true;
      delete statuses[abortMatch[1]];
      trace("ABORT " + abortMatch[1]);
      return send(res, true);
    }
    const match = req.url.match(/^\\/session\\/(ses_[A-Za-z0-9]+)\\/message$/);
    if (match && req.method === "GET") {
      if (env.FAKE_HISTORY_FAIL === "1") { res.writeHead(500); return res.end("history unavailable"); }
      return send(res, messages[match[1]] || []);
    }
    if (match && req.method === "POST") {
      const id = match[1];
      if ((json.parts?.[0]?.text || "").startsWith("notice:") || json.noReply === true) {
        res.writeHead(400); return res.end("notifications must not enter session history");
      }
      if (env.FAKE_REQUIRE_MODEL === "1" && (json.model?.providerID !== "opencode" || json.model?.modelID !== "fake")) {
        res.writeHead(400); return res.end("missing model identity");
      }
      if (lastResponse && env.FAKE_REQUIRE_ASCENDING_MESSAGE_ID === "1" &&
          !/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(json.messageID || "")) {
        messages[id].push({ info:{role:"user",id:json.messageID}, parts:json.parts || [] });
        return send(res, lastResponse);
      }
      statuses[id] = { type:"busy" };
      // Real OpenCode records the user message before the runner starts; the
      // legacy fake records it at the end. FAKE_USER_FIRST opts into the real
      // order (the timeout path reads history to see whether it landed).
      if (env.FAKE_USER_FIRST === "1") {
        if (env.FAKE_HUMAN_AHEAD === "1") {
          messages[id].push({ info:{role:"user",id:"msg_human_live"}, parts:[{type:"text",text:"human is typing"}] });
        }
        messages[id].push({ info:{role:"user",id:json.messageID}, parts:json.parts || [] });
      }
      // Like OpenCode 1.18.34, a client disconnect does not stop the turn.
      // Only POST /session/:id/abort does. Without it the turn finishes and
      // emits LATE_REPLY, the stand-in for a later commhub_send_message.
      const prompt = json.parts?.[0]?.text || "";
      const turnMs = Number(env.FAKE_TURN_MS || 25);
      const turnStarted = Date.now();
      while (Date.now() - turnStarted < turnMs) {
        if (aborted[id]) {
          trace("TURN_CANCELLED " + prompt);
          try { if (!res.writableEnded) { res.writeHead(499); res.end("aborted"); } } catch (e) {}
          return;
        }
        await new Promise(r => setTimeout(r, 20));
      }
      if (aborted[id]) {
        trace("TURN_CANCELLED " + prompt);
        try { if (!res.writableEnded) { res.writeHead(499); res.end("aborted"); } } catch (e) {}
        return;
      }
      const reply = "FAKE_REPLY:" + prompt;
      let parentID = json.messageID;
      if (env.FAKE_USER_FIRST !== "1") messages[id].push({ info:{role:"user",id:json.messageID}, parts:json.parts || [] });
      if (env.FAKE_RACE_HUMAN === "1") {
        // A human TUI turn won the idle-check -> POST race: it is in history
        // as a real text user message and the runner answered it.
        messages[id].push({ info:{role:"user",id:"msg_human_race"}, parts:[{type:"text",text:"human typed this"}] });
        parentID = "msg_human_race";
      }
      if (env.FAKE_COMPACT_MID_TURN === "1") {
        // Mid-turn compaction: a synthetic summary continuation parented to our
        // submission; the final assistant message is parented to the summary.
        messages[id].push({ info:{role:"user",id:"msg_summary_1",parentID:json.messageID,summary:true}, parts:[{type:"compaction"}] });
        parentID = "msg_summary_1";
      }
      lastResponse = { info:{role:"assistant",parentID}, parts:[{type:"text",text:reply}] };
      if (env.FAKE_PROVIDER_ERROR) {
        // #540: OpenCode 1.18.34 reports a failed model call as an assistant
        // message with info.error set and only step book-end parts.
        lastResponse = {
          info:{role:"assistant",parentID,error:{name:"APIError",data:{message:env.FAKE_PROVIDER_ERROR,statusCode:401,isRetryable:false}}},
          parts:[{type:"step-start"}],
        };
        if (env.FAKE_PROVIDER_TOOL === "1") lastResponse.parts.push({ type: "tool", tool: "bash" });
      } else if (env.FAKE_EMPTY_TURN === "1") {
        lastResponse = { info:{role:"assistant",parentID}, parts:[{type:"step-start"},{type:"step-finish"}] };
      }
      messages[id].push(lastResponse);
      delete statuses[id];
      if (env.FAKE_LATE_REPLY === "1") trace("LATE_REPLY " + prompt);
      trace("TURN_DONE " + prompt);
      return send(res, lastResponse);
    }
    res.writeHead(404); res.end("not found");
  });
  function send(res, value) { res.writeHead(200,{"content-type":"application/json"}); res.end(JSON.stringify(value)); }
  server.listen(port, "127.0.0.1");
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else if (command === "run") {
  const base = value("--attach");
  const session = value("--session");
  const prompt = args.at(-1);
  fetch(base + "/session/" + session + "/message", {
    method:"POST",
    headers:{authorization:expectedAuth,"content-type":"application/json"},
    body:JSON.stringify({parts:[{type:"text",text:prompt}]})
  }).then(async r => {
    if (!r.ok) throw new Error("HTTP " + r.status);
    const value = await r.json();
    for (const part of value.parts || []) console.log(JSON.stringify({type:"text",part}));
  }).catch(e => { console.error(e.message); process.exitCode=1; });
} else if (args.includes("--version") || command === "--version") {
  console.log("1.18.34");
} else {
  console.error("unsupported fake command", args.join(" "));
  process.exit(2);
}
`;

function fixture(extraEnv: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "opencode-copresence-test-"));
  chmodSync(root, 0o700);
  const binary = join(root, "opencode");
  writeFileSync(binary, FAKE, { mode: 0o700 });
  return {
    root,
    binary,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_CACHE_HOME: join(root, "cache"),
      ...extraEnv,
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("OpenCode native serve+attach copresence", () => {
  test("requires an explicit provider/model for production copresence", () => {
    expect(() => requireOpenCodeCopresenceModel(undefined)).toThrow("explicit provider/model");
    expect(() => requireOpenCodeCopresenceModel("  ")).toThrow("explicit provider/model");
    expect(requireOpenCodeCopresenceModel("opencode/north-mini-code-free"))
      .toBe("opencode/north-mini-code-free");
  });

  test("requires an explicit provider/model at the vetted launch seam too", async () => {
    const f = fixture();
    const outcome = await openVettedOpenCodeCopresence({
      binary: f.binary,
      env: f.env,
      cwd: f.root,
      workDir: f.root,
      startupTimeoutMs: 5_000,
    }).then(
      (session) => ({ session, error: undefined }),
      (error: unknown) => ({ session: undefined, error }),
    );
    try {
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toContain("explicit provider/model");
    } finally {
      await outcome.session?.close();
      f.close();
    }
  }, 8_000);

  test("wires one token-bound CommHub MCP without reopening local tools", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-commhub-config-"));
    try {
      const configRoot = join(root, "config");
      const renderedConfigPath = join(configRoot, "opencode", "opencode.json");
      mkdirSync(join(configRoot, "opencode"), { recursive: true });
      writeFileSync(renderedConfigPath, JSON.stringify({
        permission: { "*": "deny", bash: "deny", apply_patch: "deny" },
        tools: { bash: false, apply_patch: false },
      }), { mode: 0o600 });
      const env: NodeJS.ProcessEnv = {
        PWD: root,
        XDG_CONFIG_HOME: configRoot,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          tools: { bash: false, apply_patch: false },
          permission: { "*": "deny", bash: "deny", apply_patch: "deny" },
          mcp: {},
        }),
        OPENCODE_PERMISSION: JSON.stringify({ "*": "deny", bash: "deny", apply_patch: "deny" }),
      };
      wireOpenCodeCommhubMcp(env, {
        url: "http://127.0.0.1:9200/mcp",
        token: "ntok_test_secret",
        alias: "opencode-test",
      });
      wireOpenCodeDefaultModel(env, "opencode/north-mini-code-free");
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
      const permission = JSON.parse(env.OPENCODE_PERMISSION!);
      expect(config.mcp.commhub).toEqual({
        type: "remote",
        url: "http://127.0.0.1:9200/mcp",
        enabled: true,
        oauth: false,
        headers: { Authorization: `Bearer {env:${OPENCODE_COMMHUB_TOKEN_ENV}}` },
      });
      expect(config.tools.bash).toBe(false);
      expect(config.model).toBe("opencode/north-mini-code-free");
      expect(config.tools["commhub_*"]).toBe(true);
      expect(config.permission["*"]).toBeUndefined();
      expect(config.permission.apply_patch).toBe("deny");
      expect(config.tools.apply_patch).toBe(false);
      expect(permission["*"]).toBeUndefined();
      expect(permission.bash).toBe("deny");
      expect(permission["commhub_*"]).toBe("allow");
      expect(env[OPENCODE_COMMHUB_TOKEN_ENV]).toBe("ntok_test_secret");
      expect(env.OPENCODE_CONFIG_CONTENT).not.toContain("ntok_test_secret");
      const instructionsText = readFileSync(config.instructions[0], "utf8");
      expect(instructionsText).toContain("opencode-test");
      expect(instructionsText).toContain("commhub_send_task");
      expect(instructionsText).not.toContain("commhub_upload");
      expect(instructionsText).not.toContain("upload_file");
      const rendered = JSON.parse(readFileSync(renderedConfigPath, "utf8"));
      expect(rendered.permission["*"]).toBeUndefined();
      expect(rendered.permission.bash).toBe("deny");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #1946 — stop/crash/exit-75 restart left the workspace ANET-COMMHUB.md
  // behind and the next start died on `wx` with EEXIST. Own-generation
  // files are overwritten; anything else still refuses.
  test("overwrites its own previous generation's ANET-COMMHUB.md instead of dying with EEXIST (#1946)", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-commhub-1946-own-"));
    try {
      const path = join(root, "ANET-COMMHUB.md");
      writeFileSync(path, "You are Agent Network node opencode-test.\nSTALE BODY FROM A PREVIOUS GENERATION\n", { mode: 0o644 });
      const handle = writeOpenCodeCommhubInstructions(path, "opencode-test");
      expect(handle.path).toBe(path);
      expect(readFileSync(path, "utf8")).toBe(renderOpenCodeCommhubInstructions("opencode-test"));
      expect(readFileSync(path, "utf8")).not.toContain("STALE BODY");
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("still refuses an ANET-COMMHUB.md that names another node or was written by a human (#1946)", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-commhub-1946-foreign-"));
    try {
      const path = join(root, "ANET-COMMHUB.md");
      const foreign = "You are Agent Network node someone-else.\nkeep me\n";
      writeFileSync(path, foreign, { mode: 0o600 });
      let code: string | undefined;
      try {
        writeOpenCodeCommhubInstructions(path, "opencode-test");
      } catch (error) {
        code = (error as NodeJS.ErrnoException).code;
      }
      expect(code).toBe("EEXIST");
      expect(readFileSync(path, "utf8")).toBe(foreign);

      const human = "# my notes\nnot an agent file\n";
      writeFileSync(path, human, { mode: 0o600 });
      code = undefined;
      try {
        writeOpenCodeCommhubInstructions(path, "opencode-test");
      } catch (error) {
        code = (error as NodeJS.ErrnoException).code;
      }
      expect(code).toBe("EEXIST");
      expect(readFileSync(path, "utf8")).toBe(human);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("renders upload_file guidance only when hasUpload is true while preserving #1946 first-line ownership", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-commhub-upload-instructions-"));
    try {
      const withoutUpload = renderOpenCodeCommhubInstructions("opencode-test");
      expect(renderOpenCodeCommhubInstructions("opencode-test", { hasUpload: false })).toBe(withoutUpload);
      expect(withoutUpload).not.toContain("commhub_upload");
      expect(withoutUpload).not.toContain("upload_file");

      const withUpload = renderOpenCodeCommhubInstructions("opencode-test", { hasUpload: true });
      expect(withUpload.split("\n", 1)[0]).toBe("You are Agent Network node opencode-test.");
      expect(withUpload.startsWith(withoutUpload)).toBe(true);
      expect(withUpload).toContain("commhub_upload");
      expect(withUpload).toContain("upload_file");

      // Upgrading an existing generation's ANET-COMMHUB.md (without upload) to hasUpload=true overwrites cleanly (#1946).
      const path = join(root, "ANET-COMMHUB.md");
      writeOpenCodeCommhubInstructions(path, "opencode-test");
      const handle = writeOpenCodeCommhubInstructions(path, "opencode-test", { hasUpload: true });
      expect(readFileSync(path, "utf8")).toBe(withUpload);
      expect(removeOwnOpenCodeCommhubInstructions(handle)).toBe(true);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("close-time removal deletes exactly the bytes this generation wrote and nothing else (#1946)", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-commhub-1946-remove-"));
    try {
      const path = join(root, "ANET-COMMHUB.md");
      const handle = writeOpenCodeCommhubInstructions(path, "opencode-test");
      expect(removeOwnOpenCodeCommhubInstructions(handle)).toBe(true);
      expect(existsSync(path)).toBe(false);
      // already gone → still true (idempotent on the crash+restart path)
      expect(removeOwnOpenCodeCommhubInstructions(handle)).toBe(true);
      // someone rewrote it after us → leave it, report false
      writeFileSync(path, "You are Agent Network node opencode-test.\nedited by a human\n", { mode: 0o600 });
      expect(removeOwnOpenCodeCommhubInstructions(handle)).toBe(false);
      expect(readFileSync(path, "utf8")).toContain("edited by a human");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses one authenticated loopback session for FIFO network turns and emits an owner-only attach launcher", async () => {
    const f = fixture({ FAKE_REQUIRE_MODEL: "1" });
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      expect(runtime.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(runtime.sessionId).toBe("ses_test123");
      expect(runtime.isRunning).toBe(true);
      expect(existsSync(runtime.attachScriptPath)).toBe(true);
      expect(statSync(runtime.attachScriptPath).mode & 0o777).toBe(0o700);
      const launcher = readFileSync(runtime.attachScriptPath, "utf8");
      expect(launcher).toContain("opencode' attach");
      expect(launcher).toContain("--session 'ses_test123'");
      // #1957 — the launcher records itself so close() can stop exactly that TUI
      expect(launcher).toContain("export ANET_OPENCODE_ATTACH_GEN='ses_test123'");
      expect(launcher).toContain("opencode-attach.json");

      await runtime.notify("notice:dashboard-message", 5_000);

      const oneEvidence: string[] = [];
      const twoEvidence: string[] = [];
      const first = runtime.submit("one", 5_000, undefined, {
        onSubmitted: () => oneEvidence.push("submitted"),
        onConsumed: () => oneEvidence.push("consumed"),
      });
      const second = runtime.submit("two", 5_000, undefined, {
        onSubmitted: () => twoEvidence.push("submitted"),
        onConsumed: () => twoEvidence.push("consumed"),
      });
      // FIFO admission and idle checks are not runtime evidence.
      expect(oneEvidence).toEqual([]);
      expect(twoEvidence).toEqual([]);
      const [one, two] = await Promise.all([first, second]);
      expect(one.replyText).toBe("FAKE_REPLY:one");
      expect(two.replyText).toBe("FAKE_REPLY:two");
      expect(oneEvidence).toEqual(["submitted", "consumed"]);
      expect(twoEvidence).toEqual(["submitted", "consumed"]);
      expect(runtime.isRunning).toBe(true);
    } finally {
      await runtime?.close();
      if (runtime) {
        expect(runtime.isRunning).toBe(false);
        expect(existsSync(runtime.attachScriptPath)).toBe(false);
      }
      f.close();
    }
  }, 15_000);

  // #540 — a provider failure must fail the task with the upstream text, not
  // reply "[opencode: assistant returned no reply]" as a success.
  async function submitOnce(env: Record<string, string>) {
    const f = fixture(env);
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      try {
        return { result: await runtime.submit("task:provider", 5_000), error: undefined as any };
      } catch (error) {
        return { result: undefined, error: error as any };
      }
    } finally {
      await runtime?.close();
      f.close();
    }
  }

  test("#540 fails the task with the upstream message when the turn carries info.error", async () => {
    const { result, error } = await submitOnce({ FAKE_PROVIDER_ERROR: "Invalid API key for provider" });
    expect(result).toBeUndefined();
    expect(error).toBeInstanceOf(OpenCodeProviderError);
    expect(error.code).toBe("opencode_provider_error");
    expect(error.freeTierRejected).toBe(false);
    expect(error.message).toContain("APIError: Invalid API key for provider");
    const reply = runtimeErrorReplyText("opencode", error);
    expect(reply).toStartWith("opencode 错误: ");
    expect(reply).toContain("Invalid API key for provider");
    expect(reply).not.toContain("returned no reply");
  }, 15_000);

  test("#540 maps the Zen free-tier rejection to the safe-preset hint", async () => {
    const { error } = await submitOnce({
      FAKE_PROVIDER_ERROR: "OpenCode's free tier can only be used from within OpenCode",
    });
    expect(error).toBeInstanceOf(OpenCodeProviderError);
    expect(error.freeTierRejected).toBe(true);
    expect(error.message).toContain("flags.opencodeUnsafeTools=true");
    expect(error.message).toContain("free tier can only be used from within OpenCode");
  }, 15_000);

  test("#540 a genuinely empty successful turn still replies, distinguishable from a failure", async () => {
    const { result, error } = await submitOnce({ FAKE_EMPTY_TURN: "1" });
    expect(error).toBeUndefined();
    expect(result?.replyText).toBe("[opencode: assistant returned no reply]");
  }, 15_000);

  test("shows the network sender in both the toast title and message body", async () => {
    const f = fixture({ FAKE_EXPECT_NOTICE_SENDER: "通信牛" });
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      await runtime.notify("notice:sender-visible", 5_000, "通信牛");
    } finally {
      await runtime?.close();
      f.close();
    }
  }, 15_000);

  test("shows the normalized network-task sender in the shared TUI turn", async () => {
    const f = fixture();
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      const result = await runtime.submit(
        "task:sender-visible",
        5_000,
        "\u0000  通信\n牛  ",
      );
      expect(result.replyText).toBe("FAKE_REPLY:[来自 通信 牛] task:sender-visible");
    } finally {
      await runtime?.close();
      f.close();
    }
  }, 15_000);

  test("waits for an already-busy human session before injecting a network turn", async () => {
    const f = fixture({ FAKE_INITIAL_BUSY_MS: "350" });
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      const started = Date.now();
      const result = await runtime.submit("after-human", 5_000);
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(result.replyText).toBe("FAKE_REPLY:after-human");
    } finally {
      await runtime?.close();
      f.close();
    }
  }, 15_000);

  test("refuses a reply owned by a human turn that won the idle-to-submit race", async () => {
    const f = fixture({ FAKE_RACE_HUMAN: "1" });
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      let caught: any = null;
      try {
        await runtime.submit("network-must-own-its-reply", 5_000);
      } catch (error) {
        caught = error;
      }
      expect(caught?.message).toContain("not owned by the submitted network message");
      // #1910 floor: the refused answer must travel with the error, never vanish.
      expect(caught?.unverifiedReplyText).toBe("FAKE_REPLY:network-must-own-its-reply");
      expect(caught?.unverifiedParentId).toBe("msg_human_race");
      expect(typeof caught?.submittedMessageId).toBe("string");
      expect(caught?.ownershipReason).toContain("human message msg_human_race");
    } finally {
      await runtime?.close();
      f.close();
    }
  }, 15_000);

  test("accepts a reply re-parented by a mid-turn compaction whose chain reaches the submitted message (#1910)", async () => {
    const f = fixture({ FAKE_COMPACT_MID_TURN: "1" });
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    const logs: string[] = [];
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
        log: (line) => logs.push(line),
      });
      const result = await runtime.submit("long-turn", 5_000);
      expect(result.replyText).toBe("FAKE_REPLY:long-turn");
      expect(logs.some((l) => l.includes("reply parent chain verified through 1 intermediate"))).toBe(true);
    } finally {
      await runtime?.close();
      f.close();
    }
  }, 15_000);

  test("uses OpenCode's ascending message ID shape across sequential network turns", async () => {
    const f = fixture({ FAKE_REQUIRE_ASCENDING_MESSAGE_ID: "1" });
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      const first = await runtime.submit("first-network-turn", 5_000);
      const second = await runtime.submit("second-network-turn", 5_000);
      expect(first.replyText).toBe("FAKE_REPLY:first-network-turn");
      expect(second.replyText).toBe("FAKE_REPLY:second-network-turn");
    } finally {
      await runtime?.close();
      f.close();
    }
  }, 15_000);

  test("does not treat a missing session status and missing session record as idle", async () => {
    const f = fixture({ FAKE_SESSION_LOOKUP_MISSING: "1" });
    let runtime: Awaited<ReturnType<typeof openVettedOpenCodeCopresence>> | undefined;
    try {
      runtime = await openVettedOpenCodeCopresence({
        binary: f.binary,
        env: f.env,
        cwd: f.root,
        workDir: f.root,
        model: "opencode/fake",
        startupTimeoutMs: 5_000,
      });
      await expect(runtime.submit("must-not-run", 250)).rejects.toThrow("remained busy");
    } finally {
      await runtime?.close();
      f.close();
    }
  }, 15_000);

  test("binds teardown authority to a detached pid, pgrp, and process start ticks", async () => {
    if (process.platform !== "linux") return;
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    expect(child.pid).toBeDefined();
    const current = readLinuxProcessGroupIdentity(child.pid!);
    try {
      expect(current).toBeDefined();
      expect(current!.pgrp).toBe(child.pid!);
      expect(sameLinuxProcessGroupIdentity(current!)).toBe(true);
      expect(sameLinuxProcessGroupIdentity({ ...current!, startTicks: `${current!.startTicks}0` })).toBe(false);
      expect(linuxProcessGroupIsGone({ ...current!, pgrp: current!.pgrp + 1 })).toBe(true);
      expect(signalExactLinuxProcessGroup(current!, "SIGTERM")).toBe(true);
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      expect(linuxProcessGroupIsGone(current!)).toBe(true);
    } finally {
      if (current && sameLinuxProcessGroupIdentity(current)) {
        signalExactLinuxProcessGroup(current, "SIGKILL");
      }
    }
  }, 5_000);
});

// #1451: parseMessageReply used to return "" when a completed opencode turn
// contained only non-text parts (a pure tool-call turn). The caller then
// threw "returned no assistant text", reporting a valid outcome to CommHub
// as a failure. The fix synthesizes a marker naming the emitted part types
// so the caller always receives a non-empty reply and the throw was removed.
//
// The part-type universe checked here comes from opencode 1.18.34's own
// OpenAPI /doc schema (probed 2026-08-30 against a real 1.18.34 binary):
// TextPart is one of 13 variants (Tool, Reasoning, File, Patch,
// StepStart, StepFinish, Snapshot, Agent, Retry, Compaction, Subtask,
// FilePartSource[Text]). A completed turn with zero TextPart is a
// canonical shape, not a bug.
describe("OpenCode copresence task deadline", () => {
  async function open(extraEnv: NodeJS.ProcessEnv, logSink?: (line: string) => void) {
    const f = fixture(extraEnv);
    const runtime = await openVettedOpenCodeCopresence({
      binary: f.binary,
      env: f.env,
      cwd: f.root,
      workDir: f.root,
      model: "opencode/fake",
      startupTimeoutMs: 5_000,
      ...(logSink ? { log: logSink } : {}),
    });
    return { f, runtime };
  }

  test("board651 reply deadline aborts the session and does not emit a late reply", async () => {
    const log = join(tmpdir(), `opencode-deadline-${process.pid}-${Date.now()}.log`);
    const warnings: string[] = [];
    const f = fixture({ FAKE_TURN_MS: "2500", FAKE_USER_FIRST: "1", FAKE_LATE_REPLY: "1", FAKE_LOG: log });
    const runtime = await openVettedOpenCodeCopresence({
      binary: f.binary,
      env: f.env,
      cwd: f.root,
      workDir: f.root,
      model: "opencode/fake",
      startupTimeoutMs: 5_000,
      warn: (line) => warnings.push(line),
    });
    const replies: string[] = [];
    try {
      const started = Date.now();
      let thrown: any;
      try {
        const result = await runtime.submit("long build", 400);
        replies.push(result.replyText);
      } catch (error) {
        thrown = error;
        replies.push(runtimeErrorReplyText("opencode", error));
      }
      const elapsed = Date.now() - started;
      const traceAtThrow = readFileSync(log, "utf8");
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("reply");
      expect(thrown.timeoutMs).toBe(400);
      // One budget for the task, not per phase, and not the old 300s.
      expect(elapsed).toBeGreaterThanOrEqual(380);
      // The bridge stopped waiting while the turn was still running. This
      // used to be `elapsed < 2_000` against a 2_500 ms fake turn, a
      // wall-clock margin an overloaded runner can eat (#517); the fake's own
      // trace orders the two events causally instead.
      expect(traceAtThrow).toContain("POST /session/ses_test123/message");
      expect(traceAtThrow).toContain("ABORT ses_test123");
      expect(thrown.aborted).toBe(true);
      expect(traceAtThrow).not.toContain("TURN_DONE");
      expect(traceAtThrow).not.toContain("LATE_REPLY");
      // One failed reply, not "opencode 错误: ...".
      expect(replies).toHaveLength(1);
      expect(replies[0]).toBe(thrown.userReplyText);
      expect(replies[0]).toContain("已中止该会话");
      expect(replies[0]).toContain("不会再作为新消息发回");
      expect(replies[0]).toContain("OPENCODE_TIMEOUT_MS");
      expect(replies[0]).not.toContain("没有被中止");
      expect(replies[0]).not.toContain("错误");
      // The turn's own clock would have emitted LATE_REPLY by now if abort
      // had not cancelled it. That late line is the new message the session
      // must not send after the failed reply.
      await new Promise((r) => setTimeout(r, 2_500));
      const trace = readFileSync(log, "utf8");
      expect(trace).toContain("TURN_CANCELLED long build");
      expect(trace).not.toContain("LATE_REPLY");
      expect(trace).not.toContain("TURN_DONE");
      expect(replies).toHaveLength(1);
      expect(warnings.some((line) => line.includes("session aborted"))).toBe(true);
      expect(warnings.some((line) => line.includes("session abort failed"))).toBe(false);
    } finally {
      await runtime.close();
      f.close();
      rmSync(log, { force: true });
    }
  }, 20_000);

  test("board651 reply deadline logs abort failure and does not claim the turn stopped", async () => {
    const log = join(tmpdir(), `opencode-abort-fail-${process.pid}-${Date.now()}.log`);
    const warnings: string[] = [];
    const f = fixture({
      FAKE_TURN_MS: "900",
      FAKE_USER_FIRST: "1",
      FAKE_LATE_REPLY: "1",
      FAKE_ABORT_STATUS: "500",
      FAKE_LOG: log,
    });
    const runtime = await openVettedOpenCodeCopresence({
      binary: f.binary,
      env: f.env,
      cwd: f.root,
      workDir: f.root,
      model: "opencode/fake",
      startupTimeoutMs: 5_000,
      warn: (line) => warnings.push(line),
    });
    try {
      let thrown: any;
      try { await runtime.submit("still going", 300); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("reply");
      expect(thrown.aborted).toBe(false);
      const reply = runtimeErrorReplyText("opencode", thrown);
      expect(reply).toContain("尝试中止会话失败");
      expect(reply).not.toContain("已中止该会话");
      expect(warnings.some((line) => line.includes("session abort failed"))).toBe(true);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !readFileSync(log, "utf8").includes("LATE_REPLY")) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(readFileSync(log, "utf8")).toContain("LATE_REPLY still going");
    } finally {
      await runtime.close();
      f.close();
      rmSync(log, { force: true });
    }
  }, 20_000);

  test("board651 history read failure does not abort", async () => {
    // HTTP 500 collapses to the same null history as the 5s GET timeout
    // (.catch(() => null)). Unreadable history must not abort.
    const log = join(tmpdir(), `opencode-history-fail-${process.pid}-${Date.now()}.log`);
    const f = fixture({
      FAKE_TURN_MS: "1200",
      FAKE_USER_FIRST: "1",
      FAKE_LATE_REPLY: "1",
      FAKE_HISTORY_FAIL: "1",
      FAKE_LOG: log,
    });
    const runtime = await openVettedOpenCodeCopresence({
      binary: f.binary,
      env: f.env,
      cwd: f.root,
      workDir: f.root,
      model: "opencode/fake",
      startupTimeoutMs: 5_000,
    });
    try {
      let thrown: any;
      try { await runtime.submit("history unread", 300); } catch (error) { thrown = error; }
      const traceAtThrow = readFileSync(log, "utf8");
      expect(traceAtThrow).not.toContain("ABORT ses_test123");
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("reply");
      expect(thrown.aborted).toBe(false);
      expect(thrown.userReplyText).toContain("仍在节点的 TUI 会话里运行");
      expect(thrown.userReplyText).toContain("没有被中止");
      expect(thrown.userReplyText).not.toContain("已中止");
      expect(thrown.userReplyText).not.toContain("本任务没有发出");
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !readFileSync(log, "utf8").includes("LATE_REPLY")) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(readFileSync(log, "utf8")).toContain("LATE_REPLY history unread");
    } finally {
      await runtime.close();
      f.close();
      rmSync(log, { force: true });
    }
  }, 20_000);

  test("board651 human turn ahead of ours does not abort", async () => {
    // Our id is in history, but the human message before it is still the
    // unanswered head, so the runner is on the human turn.
    const log = join(tmpdir(), `opencode-human-ahead-${process.pid}-${Date.now()}.log`);
    const f = fixture({
      FAKE_TURN_MS: "1200",
      FAKE_USER_FIRST: "1",
      FAKE_HUMAN_AHEAD: "1",
      FAKE_LATE_REPLY: "1",
      FAKE_LOG: log,
    });
    const runtime = await openVettedOpenCodeCopresence({
      binary: f.binary,
      env: f.env,
      cwd: f.root,
      workDir: f.root,
      model: "opencode/fake",
      startupTimeoutMs: 5_000,
    });
    try {
      let thrown: any;
      try { await runtime.submit("human is ahead", 300); } catch (error) { thrown = error; }
      const traceAtThrow = readFileSync(log, "utf8");
      expect(traceAtThrow).not.toContain("ABORT ses_test123");
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("reply");
      expect(thrown.aborted).toBe(false);
      expect(thrown.userReplyText).toContain("仍在节点的 TUI 会话里运行");
      expect(thrown.userReplyText).toContain("没有被中止");
      expect(thrown.userReplyText).not.toContain("已中止");
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !readFileSync(log, "utf8").includes("LATE_REPLY")) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const trace = readFileSync(log, "utf8");
      expect(trace).toContain("LATE_REPLY human is ahead");
      expect(trace).not.toContain("ABORT ses_test123");
    } finally {
      await runtime.close();
      f.close();
      rmSync(log, { force: true });
    }
  }, 20_000);

  test("a POST that timed out without landing in history is reported as not submitted", async () => {
    // Legacy fake order: the user message only appears when the turn ends,
    // so at the deadline the submission is not in history.
    const { f, runtime } = await open({ FAKE_TURN_MS: "2000" });
    try {
      let thrown: any;
      try { await runtime.submit("never landed", 300); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("admission");
      expect(runtimeErrorReplyText("opencode", thrown)).toContain("opencode 任务未提交");
    } finally {
      await runtime.close();
      f.close();
    }
  }, 20_000);

  test("its own deadline is recognised by the abort signal, not by the wall clock (#517)", async () => {
    // Bun's AbortSignal.timeout and Date.now() are different clocks: the
    // signal routinely fires up to 1 ms before Date.now() reaches the same
    // deadline. When the POST rejection was classified by
    // `Date.now() >= deadline`, that window let a bare DOMException
    // "TimeoutError: The operation timed out" escape (CI run 37127942901).
    // Freezing Date.now() makes the window as wide as the whole turn, so the
    // misclassification is red on every run rather than a rare flake.
    const { f, runtime } = await open({ FAKE_TURN_MS: "2000" });
    try {
      let thrown: any;
      setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
      try {
        try { await runtime.submit("deadline under a frozen clock", 300); } catch (error) { thrown = error; }
      } finally {
        setSystemTime();
      }
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("admission");
      expect(thrown.timeoutMs).toBe(300);
    } finally {
      await runtime.close();
      f.close();
    }
  }, 20_000);

  test("admission timeout on a busy human session says the task was not submitted", async () => {
    const log = join(tmpdir(), `opencode-admission-${process.pid}-${Date.now()}.log`);
    // 2026-10-31 —— 抓 runtime 自己的日志行（不是 fake engine 的 FAKE_LOG）：
    //   入口那行说「它来过」，admission-expired 那行说「它没排上、等了多久」。
    //   只有前者时，「有进无出」的差值读不出来 —— 而那条正是运维唯一能反查的形状。
    const runtimeLogs: string[] = [];
    const { f, runtime } = await open({ FAKE_INITIAL_BUSY_MS: "5000", FAKE_LOG: log }, (line) => runtimeLogs.push(line));
    try {
      let thrown: any;
      let busyNotes = 0;
      try {
        await runtime.submit("queued", 300, undefined, { onAdmissionBusy: () => { busyNotes += 1; } });
      } catch (error) { thrown = error; }
      expect(busyNotes).toBe(1);
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("admission");
      expect(thrown.aborted).toBe(false);
      expect(thrown.message).toContain("remained busy");
      expect(thrown.userReplyText).toContain("本任务没有发出");
      expect(thrown.userReplyText).not.toContain("仍在节点的 TUI 会话里运行");
      // The busy session is not ours. Aborting it would stop whoever is
      // already using the shared TUI.
      const trace = readFileSync(log, "utf8");
      expect(trace).not.toContain("ABORT");
      expect(trace).not.toMatch(/\/abort/);
      // 2026-10-31 —— 入口行与结局行必须**成对**：只有 entry 时读不出「有进无出」。
      expect(runtimeLogs.some((l) => l.includes("task accepted"))).toBe(true);
      const expired = runtimeLogs.find((l) => l.includes("task admission-expired"));
      expect(expired).toBeTruthy();
      expect(expired).toContain("waited=");
      expect(expired).toContain("cap=");
    } finally {
      await runtime.close();
      f.close();
      rmSync(log, { force: true });
    }
  }, 20_000);

  // #3103 —— 排队（admission）只能吃掉自己的上限，不能吃掉回复预算。
  // 现场：一条 30 分钟的任务若排队 29 分钟才提交，回复只剩 1 分钟，
  // 于是「执行了但回复被撤」。这里把上限压到 400ms，总预算给 60s：
  // 必须在 ~400ms 就明确报「排队没排上」，而不是等满 60s。
  test("admission is capped so a busy TUI cannot eat the reply budget (#3103)", async () => {
    const { f, runtime } = await open({ FAKE_INITIAL_BUSY_MS: "5000" });
    const previous = process.env.OPENCODE_ADMISSION_CAP_MS;
    process.env.OPENCODE_ADMISSION_CAP_MS = "400";
    try {
      const started = Date.now();
      let thrown: any;
      try {
        await runtime.submit("queued behind a long human turn", 60_000);
      } catch (error) { thrown = error; }
      const elapsed = Date.now() - started;
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("admission");
      // The wording must report the cap it actually waited, not the 60s budget.
      expect(thrown.timeoutMs).toBe(400);
      expect(thrown.userReplyText).toContain("400ms");
      expect(elapsed).toBeGreaterThanOrEqual(380);
      // Proves the cap fired: with the whole budget it would have waited 60s.
      expect(elapsed).toBeLessThan(10_000);
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_ADMISSION_CAP_MS;
      else process.env.OPENCODE_ADMISSION_CAP_MS = previous;
      await runtime.close();
      f.close();
    }
  }, 20_000);

  // #1879 ③ —— 归属与终止：共享会话的负责人（TUI）离开后会话也没了时，
  // 排队中的任务必须被**明确终止**（owner_left），而不是沉默地等满预算
  // 再报一个泛泛的「会话忙」。终止理由要能点名是谁的那条任务。
  test("the shared session owner left: the queued task is terminated with owner_left", async () => {
    const { f, runtime } = await open({ FAKE_INITIAL_BUSY_MS: "800", FAKE_SESSION_LOOKUP_MISSING: "1" });
    try {
      let thrown: any;
      try {
        await runtime.submit("queued for the owner", 20_000, "通信龙", undefined, { taskId: "5844f347" });
      } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceOwnerLeftError);
      expect(thrown.phase).toBe("owner_left");
      expect(thrown.code).toBe("opencode_copresence_owner_left");
      // 归属：终止的是谁的那条任务。
      expect(thrown.owner.taskId).toBe("5844f347");
      expect(thrown.owner.sender).toBe("通信龙");
      expect(thrown.userReplyText).toContain("owner_left");
      expect(thrown.userReplyText).toContain("5844f347");
      expect(thrown.userReplyText).toContain("通信龙");
      expect(thrown.userReplyText).not.toContain("共享会话忙");
    } finally {
      await runtime.close();
      f.close();
    }
  }, 40_000);

  // #2011 —— 「连续 404」必须是**连续**：中间夹一次 status 读取失败（500）时，
  // 旧证据必须被清掉。否则 404 → 500 → 404×2 会凑够 3 次 + 2 秒，被误判成
  // owner_left（负责人的会话其实一直只是那一刻查不到）。
  test("#2011 a status 500 between 404s resets the consecutive-owner-left evidence", async () => {
    const { f, runtime } = await open({
      FAKE_SESSION_LOOKUP_MISSING: "1",
      FAKE_STATUS_ERROR_POLL: "3",
      FAKE_STATUS_SLOW_POLLS: "2,5",
      FAKE_STATUS_SLOW_MS: "1300",
    });
    try {
      let thrown: any;
      try {
        await runtime.submit("interrupted by a status 500", 3_200, "通信龙", undefined, { taskId: "2011a" });
      } catch (error) { thrown = error; }
      // 修复后：这次中断重置了计数，剩余预算不够再凑满 3 次连续 404 → 只能是超时。
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("admission");
      expect(thrown.code).not.toBe("opencode_copresence_owner_left");
    } finally {
      await runtime.close();
      f.close();
    }
  }, 30_000);

  // 记录存在但这台会话的值形状畸形（`{}`，没有 type）——既不是 idle 也不是 busy，
  // 同样是「不是 404」的观测，必须重置（codex 4352468402）。
  test("#2011 a typeless per-session state between 404s resets the consecutive-owner-left evidence", async () => {
    const { f, runtime } = await open({
      FAKE_SESSION_LOOKUP_MISSING: "1",
      FAKE_STATUS_TYPELESS_POLL: "3",
      FAKE_STATUS_SLOW_POLLS: "2,5",
      FAKE_STATUS_SLOW_MS: "1300",
    });
    try {
      let thrown: any;
      try {
        await runtime.submit("interrupted by a typeless record", 3_200, "通信龙", undefined, { taskId: "2011c" });
      } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.code).not.toBe("opencode_copresence_owner_left");
    } finally {
      await runtime.close();
      f.close();
    }
  }, 30_000);

  // 畸形 status（数组而不是 map）同样是「不是 404」的观测，必须重置。
  test("#2011 a malformed status map between 404s resets the consecutive-owner-left evidence", async () => {
    const { f, runtime } = await open({
      FAKE_SESSION_LOOKUP_MISSING: "1",
      FAKE_STATUS_MALFORMED_POLL: "3",
      FAKE_STATUS_SLOW_POLLS: "2,5",
      FAKE_STATUS_SLOW_MS: "1300",
    });
    try {
      let thrown: any;
      try {
        await runtime.submit("interrupted by a malformed status map", 3_200, "通信龙", undefined, { taskId: "2011b" });
      } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(OpenCodeCopresenceTimeoutError);
      expect(thrown.phase).toBe("admission");
      expect(thrown.code).not.toBe("opencode_copresence_owner_left");
    } finally {
      await runtime.close();
      f.close();
    }
  }, 30_000);

  test("0 disables the deadline: a turn longer than any fetch budget still returns its reply", async () => {
    const { f, runtime } = await open({ FAKE_TURN_MS: "1200", FAKE_INITIAL_BUSY_MS: "300" });
    try {
      const result = await runtime.submit("no deadline", 0);
      expect(result.replyText).toBe("FAKE_REPLY:no deadline");
    } finally {
      await runtime.close();
      f.close();
    }
  }, 20_000);

  // #656 × #651. The capacity sleep sits outside AbortSignal.timeout. Before
  // sleeping, the reply deadline is pushed forward by the backoff, so a short
  // remaining budget cannot treat the wait as a timeout and abort the shared
  // session. Removing `deadline += decision.waitMs` makes this red: the second
  // POST's signal fires (ABORT) or the loop dies as an admission timeout
  // instead of the exhausted-capacity sentence.
  test("board656 capacity wait extends the reply deadline and does not abort", async () => {
    const log = join(tmpdir(), `opencode-capacity-${process.pid}-${Date.now()}.log`);
    const { f, runtime } = await open({
      FAKE_PROVIDER_ERROR: "Selected model is at capacity. Please try a different model.",
      FAKE_TURN_MS: "80",
      FAKE_USER_FIRST: "1",
      FAKE_LOG: log,
    });
    const progress: number[] = [];
    const sleeps: number[] = [];
    try {
      let thrown: unknown;
      try {
        await runtime.submit("capacity-budget", 500, undefined, {
          onCapacityRetry: (attempt) => { progress.push(attempt); },
          capacityRetrySleep: async (ms) => {
            sleeps.push(ms);
            await new Promise((resolve) => setTimeout(resolve, 400));
          },
        });
      } catch (error) {
        thrown = error;
      }
      const trace = readFileSync(log, "utf8");
      const posts = trace.split("\n").filter((line) => line === "POST /session/ses_test123/message");
      expect(posts).toHaveLength(4);
      expect(trace).not.toContain("ABORT");
      expect(thrown).toBeInstanceOf(OpenCodeProviderError);
      expect((thrown as Error).message).toContain("模型满载，已自动重试 3 次");
      expect(progress).toEqual([1, 2, 3]);
      expect(sleeps).toEqual([30_000, 60_000, 120_000]);
    } finally {
      await runtime.close();
      f.close();
      rmSync(log, { force: true });
    }
  }, 20_000);

  test("board656 a tool part then capacity does not resubmit", async () => {
    const { f, runtime } = await open({
      FAKE_PROVIDER_ERROR: "Selected model is at capacity. Please try a different model.",
      FAKE_PROVIDER_TOOL: "1",
      FAKE_USER_FIRST: "1",
    });
    try {
      let thrown: unknown;
      try {
        await runtime.submit("capacity-after-tool", 5_000, undefined, {
          onCapacityRetry: () => { throw new Error("should not retry"); },
          capacityRetrySleep: async () => { throw new Error("should not sleep"); },
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(OpenCodeProviderError);
      expect((thrown as Error).message).toContain("模型在执行中途出错，未自动重试，以免重复执行");
      expect((thrown as Error).message).not.toContain("已自动重试");
    } finally {
      await runtime.close();
      f.close();
    }
  });
});

// #2008 follow-up: on 2.5.0-preview.89 a 30-minute deadline still died at
// exactly 5:00 with "opencode 错误: fetch failed". Node's built-in fetch
// (undici) gives up on a response whose headers have not arrived after
// `headersTimeout` = 300_000 ms, whatever the AbortSignal says, and OpenCode's
// turn POST sends no headers until the turn ends.
//
// Bun ignores `dispatcher` and has no such timer, so this cannot be observed
// in-process under `bun test`. The production module is bundled for Node (as
// dist/cli.js is) and driven in a real `node` child, with Node's default
// global dispatcher scaled from 300 s down to 1 s. The positive control proves
// the scaled timer is live; the production submit() must then outlive it.
//
// The child must be a REAL Node. `oven/bun` images (test230) put a `node` on
// PATH that is a symlink to bun and reports a Node-like `process.version`
// (e.g. v24.3.0); there `setGlobalDispatcher` is ignored, the positive
// control reads "ok", and nothing here is observable. Skip loudly there;
// test725 (node:22 image) sets ANET_TEST_REQUIRE_REAL_NODE=1 so the skip
// cannot silently spread to the gate that is meant to run this.
const REAL_NODE_PROBE = (() => {
  const probe = spawnSync("node", ["-p", "JSON.stringify({ bun: typeof Bun !== 'undefined', version: process.version })"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return { ok: false, why: `no runnable \`node\` on PATH (${probe.error?.message ?? `exit ${probe.status}`})` };
  try {
    const info = JSON.parse(probe.stdout.trim());
    if (info.bun) return { ok: false, why: `\`node\` on PATH is Bun posing as Node ${info.version}` };
    // 2026-10-31 —— 还要有 undici 本体。它是 package.json 的依赖，但本机 agent-node/node_modules
    // 常常是部分安装（实测这里没有 undici）⇒ 用例会红在 `expect(existsSync(undiciEntry))` 上，
    // 而红的样子和「回归」一模一样。判据取「文件在不在」，与 /opt/x 那条同一处理：跳过并打理由。
    const undiciEntry = join(import.meta.dir, "..", "..", "..", "node_modules", "undici", "index.js");
    if (!existsSync(undiciEntry)) return { ok: false, why: `undici is not installed (${undiciEntry})` };
    return { ok: true, why: `node ${info.version}` };
  } catch {
    return { ok: false, why: `unreadable \`node\` probe output: ${probe.stdout}` };
  }
})();
const REQUIRE_REAL_NODE = process.env.ANET_TEST_REQUIRE_REAL_NODE === "1";
if (!REAL_NODE_PROBE.ok) {
  console.warn(`[SKIP-LOUD] undici headersTimeout regression (#2026) cannot run: ${REAL_NODE_PROBE.why}. `
    + `It runs in test725 (real Node); set ANET_TEST_REQUIRE_REAL_NODE=1 to make this a failure.`);
}
describe("OpenCode copresence turn transport outlives undici's header timeout (Node)", () => {
  test("a real Node child is available where the gate requires one", () => {
    if (REQUIRE_REAL_NODE) expect(REAL_NODE_PROBE.why).toStartWith("node ");
  });

  test.skipIf(!REAL_NODE_PROBE.ok)("a turn longer than the global headersTimeout returns its reply; a plain fetch dies with the named cause", async () => {
    const f = fixture({ FAKE_TURN_MS: "3500", FAKE_USER_FIRST: "1" });
    try {
      const build = await Bun.build({
        entrypoints: [join(import.meta.dir, "runtime.ts")],
        outdir: join(f.root, "bundle"),
        target: "node",
        format: "esm",
      });
      expect(build.success).toBe(true);
      const bundle = join(f.root, "bundle", "runtime.js");
      expect(existsSync(bundle)).toBe(true);
      // Not require.resolve("undici"): under Bun that names Bun's built-in shim.
      const undiciEntry = join(import.meta.dir, "..", "..", "..", "node_modules", "undici", "index.js");
      expect(existsSync(undiciEntry)).toBe(true);
      const driver = join(f.root, "driver.mjs");
      writeFileSync(driver, `
import http from "node:http";
import { Agent, setGlobalDispatcher } from ${JSON.stringify(undiciEntry)};
import * as rt from ${JSON.stringify(bundle)};
const out = { bun: typeof Bun !== "undefined" };
// The dispatcher's timers must follow the deadline: a default Agent() would
// pass the 1 s check below yet still die at 300 s in production.
out.turnOptions = [0, 1_800_000].map((ms) => {
  const agent = rt.openCodeTurnDispatcher(ms);
  const key = Object.getOwnPropertySymbols(agent).find((k) => k.description === "options");
  const o = key ? agent[key] : null;
  agent.destroy();
  return o ? { headersTimeout: o.headersTimeout, bodyTimeout: o.bodyTimeout } : null;
});
// Node's default is headersTimeout = bodyTimeout = 300_000 ms; scale to 1 s.
setGlobalDispatcher(new Agent({ headersTimeout: 1_000, bodyTimeout: 1_000 }));
const srv = http.createServer((req, res) => { req.resume(); setTimeout(() => { try { res.end("{}"); } catch {} }, 3_500); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const t0 = Date.now();
try {
  await rt.fetchOpenCodeJson("http://127.0.0.1:" + srv.address().port, "pw", "/slow", { method: "POST", body: "{}" }, 20_000);
  out.control = "ok";
} catch (e) { out.control = String(e && e.message); }
out.controlMs = Date.now() - t0;
srv.closeAllConnections?.(); srv.close();
const runtime = await rt.openVettedOpenCodeCopresence({
  binary: process.env.FAKE_BIN, env: process.env, cwd: process.env.FAKE_ROOT, workDir: process.env.FAKE_ROOT,
  model: "opencode/fake", startupTimeoutMs: 5_000,
});
try {
  out.reply = (await runtime.submit("long turn", 20_000)).replyText;
} catch (e) { out.error = String(e && e.message); }
finally { await runtime.close(); }
console.log("RESULT " + JSON.stringify(out));
process.exit(0);
`);
      const child = spawn("node", [driver], {
        env: { ...f.env, FAKE_BIN: f.binary, FAKE_ROOT: f.root },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      const code = await new Promise<number | null>((r) => child.once("exit", r));
      const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
      if (!line) throw new Error(`node driver produced no RESULT (exit ${code}):\n${stdout}\n${stderr}`);
      const result = JSON.parse(line.slice("RESULT ".length));
      // Belt and braces for the PATH probe above: the driver itself ran on Node.
      expect(result.bun).toBe(false);
      expect(result.turnOptions).toEqual([
        { headersTimeout: 0, bodyTimeout: 0 },
        { headersTimeout: 1_860_000, bodyTimeout: 1_860_000 },
      ]);
      // Positive control: the scaled timer fires well before the 20 s signal,
      // and the error names the undici cause instead of a bare "fetch failed".
      expect(result.control).toContain("UND_ERR_HEADERS_TIMEOUT");
      expect(result.control).toContain("OpenCode POST /slow");
      expect(result.controlMs).toBeLessThan(3_400);
      // Production path: the turn POST carries its own long-timeout dispatcher.
      expect(result.error).toBeUndefined();
      expect(result.reply).toBe("FAKE_REPLY:long turn");
    } finally {
      f.close();
    }
  }, 30_000);
});

describe("parseMessageReply (#1451)", () => {
  test("joins and trims text when TextPart present (existing behavior preserved)", () => {
    const msg = { parts: [
      { type: "step-start" },
      { type: "text", text: "hello " },
      { type: "text", text: "world  " },
      { type: "step-finish" },
    ] };
    expect(parseMessageReply(msg)).toBe("hello world");
  });

  test("tool-only turn returns non-empty marker naming the tool part (would have thrown at caller before #1451)", () => {
    const msg = { parts: [
      { type: "step-start" },
      { type: "tool", tool: "bash", state: { output: "ok" } },
      { type: "step-finish" },
    ] };
    const reply = parseMessageReply(msg);
    // The critical assertion — the whole point of the fix: not "" so caller
    // does not throw and CommHub does not see a false failure.
    expect(reply.length).toBeGreaterThan(0);
    expect(reply).toContain("tool");
    // step-{start,finish} are book-ends and are deliberately omitted from
    // the marker (they say nothing about what the model did on their own).
    expect(reply).not.toContain("step-start");
    expect(reply).not.toContain("step-finish");
    expect(reply).toContain("no text");
  });

  test("multiple non-text part types are deduped, sorted, and named", () => {
    const msg = { parts: [
      { type: "reasoning", text: "thinking" },
      { type: "tool", tool: "read" },
      { type: "tool", tool: "grep" },
      { type: "patch" },
      { type: "reasoning", text: "more thinking" },
    ] };
    const reply = parseMessageReply(msg);
    // Dedup: "reasoning" and "tool" appear twice each; marker names each once.
    expect(reply).toContain("patch");
    expect(reply).toContain("reasoning");
    expect(reply).toContain("tool");
    // Sorted (alphabetical) — stable output across runs regardless of
    // whatever order opencode happens to emit part types in.
    const patchIdx = reply.indexOf("patch");
    const reasoningIdx = reply.indexOf("reasoning");
    const toolIdx = reply.indexOf("tool");
    expect(patchIdx).toBeLessThan(reasoningIdx);
    expect(reasoningIdx).toBeLessThan(toolIdx);
  });

  test("empty parts array or missing parts still returns non-empty marker (never throws)", () => {
    expect(parseMessageReply({ parts: [] })).toBe("[opencode: assistant returned no reply]");
    expect(parseMessageReply({})).toBe("[opencode: assistant returned no reply]");
    expect(parseMessageReply(null)).toBe("[opencode: assistant returned no reply]");
    expect(parseMessageReply(undefined)).toBe("[opencode: assistant returned no reply]");
  });

  test("text falsiness — a TextPart with empty text falls through to the marker path, not empty return", () => {
    const msg = { parts: [
      { type: "text", text: "   " },  // whitespace-only trims to ""
      { type: "tool", tool: "bash" },
    ] };
    // Whitespace-only text is treated as "no text", so we still get the
    // non-text marker rather than an empty reply.
    const reply = parseMessageReply(msg);
    expect(reply).toContain("tool");
  });
});
