import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCodexLoginRecovery, resolvePostLoginStatusReport } from "./codex-login-recovery.js";

describe("#7030 codex post-login recovery", () => {
  test("recycles owned codex-app-server before quota refresh and resets error -> idle when idle", async () => {
    const events: string[] = [];
    const reported: Array<{ status: string; task: string | undefined }> = [];
    let lastStatus: { status: string; task?: string } = { status: "error", task: "model login expired: needs login" };
    const recovery = createCodexLoginRecovery({
      isBusy: () => false,
      canRecycleAppServer: () => true,
      recycleAppServer: async (reason) => { events.push(`recycle:${reason}`); },
      reconsiderModelAuth: () => { events.push("reconsider"); return true; },
      refreshLoginMonitors: () => { events.push("monitors"); },
      clearCatalogCache: () => { events.push("clear_catalog"); },
      refreshQuota: async () => { events.push("quota"); },
      getLastReportedStatus: () => lastStatus,
      reportStatus: async (status, task) => { events.push(`report:${status}`); reported.push({ status, task }); lastStatus = { status, task }; },
      syncHealthMonitor: () => { events.push("sync_health"); },
    });

    expect(await recovery.onLoginSuccess()).toEqual({
      recycled: true, deferredRecycle: false, recoveredFromModelAuth: true, reportedStatus: "idle",
    });
    expect(recovery.hasPendingRecycle()).toBe(false);
    expect(reported).toEqual([{ status: "idle", task: "" }]);
    expect(events).toEqual(["reconsider", "monitors", "clear_catalog", "recycle:codex_login_success", "quota", "report:idle", "sync_health"]);
  });

  test("clears Hub error banner when idle + recoveredFromModelAuth and skips shared server recycle", async () => {
    const reported: Array<{ status: string; task: string | undefined }> = [];
    const recovery = createCodexLoginRecovery({
      isBusy: () => false,
      canRecycleAppServer: () => false,
      recycleAppServer: async () => { throw new Error("must not recycle shared server"); },
      reconsiderModelAuth: () => true,
      getLastReportedStatus: () => ({ status: "idle", task: undefined }),
      reportStatus: async (status, task) => { reported.push({ status, task }); },
    });
    expect(await recovery.onLoginSuccess()).toMatchObject({ recycled: false, reportedStatus: "idle" });
    expect(reported).toEqual([{ status: "idle", task: "" }]);
  });

  test("does not interrupt working turn and defers app-server recycle until idle", async () => {
    let busy = true;
    const recycles: string[] = [];
    const reported: Array<{ status: string; task: string | undefined }> = [];
    const recovery = createCodexLoginRecovery({
      isBusy: () => busy,
      canRecycleAppServer: () => true,
      recycleAppServer: async (reason) => { recycles.push(reason); },
      reconsiderModelAuth: () => true,
      getLastReportedStatus: () => ({ status: "working", task: "正在处理用户请求" }),
      reportStatus: async (status, task) => { reported.push({ status, task }); },
    });

    expect(await recovery.onLoginSuccess()).toEqual({
      recycled: false, deferredRecycle: true, recoveredFromModelAuth: true, reportedStatus: "working",
    });
    expect(recycles).toEqual([]);
    expect(reported).toEqual([{ status: "working", task: "正在处理用户请求" }]);
    expect(recovery.hasPendingRecycle()).toBe(true);
    expect(await recovery.flushPendingOnIdle()).toBe(false);

    busy = false;
    expect(await recovery.flushPendingOnIdle()).toBe(true);
    expect(recycles).toEqual(["codex_login_deferred_idle"]);
    expect(recovery.hasPendingRecycle()).toBe(false);
    expect(await recovery.flushPendingOnIdle()).toBe(false);
  });

  test("resolvePostLoginStatusReport preserves normal idle task and cli.ts wires recovery without TDZ", () => {
    expect(resolvePostLoginStatusReport({ lastStatus: { status: "idle", task: "上次任务完成" }, isBusy: false, recoveredFromModelAuth: false }))
      .toEqual({ status: "idle", task: "上次任务完成" });
    expect(resolvePostLoginStatusReport({ lastStatus: { status: "error", task: "err" }, isBusy: true, recoveredFromModelAuth: true }))
      .toEqual({ status: "error", task: "err" });
    const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    const decl = cli.indexOf("let codexLoginRecovery:");
    expect(decl).toBeGreaterThan(-1);
    expect(cli.indexOf("codexLoginRecovery = createCodexLoginRecovery({")).toBeGreaterThan(decl);
    expect(cli.indexOf("if (codexLoginRecovery?.hasPendingRecycle())")).toBeGreaterThan(decl);
    expect(cli).toContain("await codexLoginRecovery?.onLoginSuccess()");
    expect(cli).toContain("async function recycleOwnedCodexAppServer(reason: string)");
  });
});
