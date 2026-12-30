// #7036 — OpenCode V2 owned loopback boots without an initial `model` so fresh
// cloud/local nodes immediately serve provider/catalog requests and config updates,
// deferring `POST /api/session` until a valid `provider/model` is configured.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OPENCODE_V2_BACKEND } from "../opencode-backend";
import { readOpenCodeCatalog } from "../opencode-v2-catalog";
import { readOpenCodeV2CatalogEndpoint } from "../opencode-v2-catalog-endpoint";
import { executeOpenCodeV2ProviderOp } from "../opencode-v2-provider-client";
import { runtimeErrorReplyText } from "../unverified-reply-text";
import {
  OpenCodeModelNotConfiguredError,
  openOpenCodeCopresenceRuntime,
  openVettedOpenCodeCopresence,
  resolveOpenCodeCopresenceModel,
  type OpenCodeCopresenceSession,
} from "./runtime";

const FAKE = join(import.meta.dir, "fixtures", "fake-opencode-v2.ts");
const noTmux = () => { throw new Error("tmux must not be touched by this test"); };

describe("#7036 OpenCode V2 model-optional loopback boot & deferred session", () => {
  const tempDirs: string[] = [];
  let activeSession: OpenCodeCopresenceSession | undefined;

  function makeRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await activeSession?.close().catch(() => {});
    activeSession = undefined;
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("resolveOpenCodeCopresenceModel allows empty only when opt-in and still rejects malformed refs", () => {
    expect(resolveOpenCodeCopresenceModel(undefined, { allowUnconfigured: true })).toBeUndefined();
    expect(resolveOpenCodeCopresenceModel("   ", { allowUnconfigured: true })).toBeUndefined();
    expect(resolveOpenCodeCopresenceModel("stub/model-a", { allowUnconfigured: true })).toBe("stub/model-a");
    expect(() => resolveOpenCodeCopresenceModel("no-slash", { allowUnconfigured: true })).toThrow(/provider\/model/);
    expect(() => resolveOpenCodeCopresenceModel(undefined)).toThrow(/explicit provider\/model/);
  });

  test("boots private V2 loopback without model, serves provider/catalog ops, gives clear error on turn, then lazily creates session on model selection", async () => {
    const root = makeRoot("anet-7036-e2e-");
    const traceFile = join(root, "trace.log");
    const binary = join(root, "fake-opencode-v2.ts");
    copyFileSync(FAKE, binary);
    chmodSync(binary, 0o755);

    const deferredIds: string[] = [];
    const session = await openVettedOpenCodeCopresence({
      backend: OPENCODE_V2_BACKEND,
      binary,
      env: { PATH: process.env.PATH ?? "", HOME: root, TEST832_TRACE: traceFile, TEST7036_CATALOG: "1" },
      cwd: root,
      workDir: root,
      model: undefined,
      startupTimeoutMs: 10_000,
      tmuxRunner: noTmux,
      tmuxRespawn: noTmux,
      onDeferredSession: (id) => { deferredIds.push(id); },
    });
    activeSession = session;

    // 1. Standby loopback is up, catalog endpoint recorded (0600), no session created yet.
    expect(session.isRunning).toBe(true);
    expect(session.sessionId).toBe("");
    expect(session.variantConfigCapable).toBe(false);
    expect(session.backgroundControl).toBeUndefined();
    expect(await session.admissionState!()).toBe("idle");
    expect(await session.selectedModel!()).toBeUndefined();
    expect(existsSync(session.attachScriptPath)).toBe(false);
    expect(readFileSync(traceFile, "utf8")).not.toContain("/api/session");

    const epFile = join(root, "opencode-v2-catalog-endpoint.json");
    expect(existsSync(epFile)).toBe(true);
    if (process.platform !== "win32") expect(statSync(epFile).mode & 0o777).toBe(0o600);
    const endpoint = readOpenCodeV2CatalogEndpoint(root);
    expect(endpoint?.url).toBe(session.url);
    expect(endpoint?.directory).toBe(resolve(root));

    // 2. Provider & model catalog requests succeed immediately against loopback serve.
    const creds = await executeOpenCodeV2ProviderOp(endpoint!, { op: "list_credentials" });
    expect(creds.op).toBe("list_credentials");
    expect(creds.data.credentials).toHaveLength(1);
    const catalog = await readOpenCodeCatalog({
      ...endpoint!,
      scope: { networkId: "net_test", daemonId: "node_test", directory: endpoint!.directory },
    });
    expect(catalog.models.map((m) => `${m.providerId}/${m.id}`)).toContain("stub/stub-model");

    // 3. Submitting a turn before model is configured returns clear actionable error and keeps serve alive.
    let caught: unknown;
    try { await session.submit("hello before model", 5_000, "user"); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(OpenCodeModelNotConfiguredError);
    expect((caught as OpenCodeModelNotConfiguredError).code).toBe("opencode_model_not_configured");
    const reply = runtimeErrorReplyText("opencode", caught);
    expect(reply).toContain("尚未配置默认模型");
    expect(reply).toContain("Provider");
    expect(session.isRunning).toBe(true);
    expect(existsSync(epFile)).toBe(true);

    // 4. Selecting a model lazily creates the V2 session, fires onDeferredSession, and enables turns.
    await session.setSelectedModel!("stub/stub-model");
    expect(session.sessionId).toMatch(/^ses_/);
    expect(deferredIds).toEqual([session.sessionId]);
    expect(session.variantConfigCapable).toBe(true);
    expect(session.backgroundControl).toBeDefined();
    if (process.platform !== "win32") expect(statSync(session.attachScriptPath).mode & 0o777).toBe(0o700);

    const turn = await session.submit("Reply with exactly READY_7036", 10_000, "user");
    expect(turn.replyText).toBe("READY_7036");

    // 5. Close removes endpoint + attach script and reaps the child serve process.
    const pid = Number(readFileSync(traceFile, "utf8").split(" ")[0]);
    await session.close();
    activeSession = undefined;
    expect(existsSync(epFile)).toBe(false);
    expect(existsSync(session.attachScriptPath)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("close() cleans up endpoint and reaps serve even when no session was ever created", async () => {
    const root = makeRoot("anet-7036-close-");
    const traceFile = join(root, "trace.log");
    const binary = join(root, "fake-opencode-v2.ts");
    copyFileSync(FAKE, binary);
    chmodSync(binary, 0o755);

    const session = await openVettedOpenCodeCopresence({
      backend: OPENCODE_V2_BACKEND,
      binary,
      env: { PATH: process.env.PATH ?? "", HOME: root, TEST832_TRACE: traceFile },
      cwd: root,
      workDir: root,
      model: undefined,
      startupTimeoutMs: 10_000,
      tmuxRunner: noTmux,
      tmuxRespawn: noTmux,
    });
    activeSession = session;
    const pid = Number(readFileSync(traceFile, "utf8").split(" ")[0]);
    expect(existsSync(join(root, "opencode-v2-catalog-endpoint.json"))).toBe(true);
    await session.close();
    activeSession = undefined;
    expect(existsSync(join(root, "opencode-v2-catalog-endpoint.json"))).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("preserves V2 unsafeTools gate, invalid model format rejection, and shared-server explicit model requirement", async () => {
    const root = makeRoot("anet-7036-guards-");
    await expect(openOpenCodeCopresenceRuntime({
      backend: OPENCODE_V2_BACKEND,
      cwd: root,
      workDir: root,
      model: undefined,
      unsafeTools: false,
    })).rejects.toThrow(/opencodeUnsafeTools/);

    await expect(openOpenCodeCopresenceRuntime({
      backend: OPENCODE_V2_BACKEND,
      cwd: root,
      workDir: root,
      model: "missing-provider-slash",
      unsafeTools: true,
    })).rejects.toThrow(/provider\/model/);

    await expect(openOpenCodeCopresenceRuntime({
      backend: OPENCODE_V2_BACKEND,
      cwd: root,
      workDir: root,
      model: undefined,
      unsafeTools: true,
      sharedServer: { url: "http://127.0.0.1:49999", password: "secret" },
    })).rejects.toThrow(/explicit provider\/model/);
  });
});
