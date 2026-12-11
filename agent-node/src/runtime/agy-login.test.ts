import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgyLoginManager } from "./agy-login";

// 假 agy：stdout 打一段带 URL 的文字，然后读一行 stdin，按输入返回 0/1。
function fakeAgy(body = "ok"): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-agy-"));
  const file = join(dir, "agy");
  writeFileSync(file, `#!/usr/bin/env node
const mode = ${JSON.stringify(body)};
const args = process.argv.slice(2).join(" ");
if (mode === "only-login-no-browser" && args !== "login --no-browser") {
  process.stderr.write("unknown flag\\n");
  process.exit(2);
}
if (mode === "only-acp-login" && args !== "acp --login") {
  process.stderr.write("unknown command: login\\n");
  process.exit(2);
}
if (mode === "exit-immediately") {
  process.stderr.write("login unsupported\\n");
  process.exit(1);
}
if (mode === "no-url") { process.stdout.write("still starting...\\n"); setTimeout(() => {}, 60_000); return; }
if (mode === "split-url") {
  process.stdout.write("Open this link:\\n  https://accounts.google.com/o/oauth2/auth?client_id=test");
  setTimeout(() => {
    process.stdout.write("&state=split123&code_challenge=xyz\\nThen paste:\\n");
  }, 20);
} else {
  process.stdout.write("Open this URL in a browser to sign in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?state=" + encodeURIComponent(args) + "\\n\\nPaste the authorization code (or full callback URL) and press Enter:\\n");
}
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", d => {
  buf += d;
  const line = buf.split("\\n")[0];
  if (!buf.includes("\\n")) return;
  if (mode === "hang") { setTimeout(() => {}, 60_000); return; }
  if (line.trim() === "good") { process.exit(0); }
  process.stderr.write("invalid authorization code\\n");
  process.exit(1);
});
`, { mode: 0o755 });
  return file;
}

describe("agy login manager", () => {
  it("parses the URL and reports a session with a 5-minute expiry", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy(), nextId: () => "L1" });
    const r = await m.start();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session.loginId).toBe("L1");
    expect(r.session.url.startsWith("https://accounts.google.com/")).toBe(true);
    expect(r.session.expiresAt - Date.now()).toBeGreaterThan(4 * 60_000);
    m.cancel();
  });

  it("submits the code to stdin and treats exit 0 as success", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy() });
    const s = await m.start();
    if (!s.ok) throw new Error("start failed");
    await expect(m.submit(s.session.loginId, "good")).resolves.toEqual({ ok: true });
    expect(m.current()).toBeNull();
  });

  it("maps a rejected code to invalid_code", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy() });
    const s = await m.start();
    if (!s.ok) throw new Error("start failed");
    await expect(m.submit(s.session.loginId, "bad")).resolves.toEqual({ ok: false, reason: "invalid_code" });
  });

  it("returns no_url when agy never prints a link", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy("no-url"), urlTimeoutMs: 80 });
    await expect(m.start()).resolves.toEqual({ ok: false, reason: "no_url" });
  });

  it("times out when agy does not exit after the code", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy("hang"), submitTimeoutMs: 120 });
    const s = await m.start();
    if (!s.ok) throw new Error("start failed");
    await expect(m.submit(s.session.loginId, "good")).resolves.toEqual({ ok: false, reason: "timeout" });
  });

  it("expires a session that was never submitted", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy(), ttlMs: 30 });
    const s = await m.start();
    if (!s.ok) throw new Error("start failed");
    await new Promise(r => setTimeout(r, 60));
    await expect(m.submit(s.session.loginId, "good")).resolves.toEqual({ ok: false, reason: "expired" });
  });

  it("keeps one live login at a time (new start cancels the old)", async () => {
    let n = 0;
    const m = createAgyLoginManager({ binary: fakeAgy(), nextId: () => `L${++n}` });
    const a = await m.start();
    if (!a.ok) throw new Error("first start failed");
    const b = await m.start();
    if (!b.ok) throw new Error("second start failed");
    await expect(m.submit(a.session.loginId, "good")).resolves.toEqual({ ok: false, reason: "expired" });
    await expect(m.submit(b.session.loginId, "good")).resolves.toEqual({ ok: true });
  });

  it("buffers stdout chunks so a split Google OAuth URL is never truncated", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy("split-url"), nextId: () => "Lsplit" });
    const r = await m.start();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session.url).toBe("https://accounts.google.com/o/oauth2/auth?client_id=test&state=split123&code_challenge=xyz");
    await expect(m.submit(r.session.loginId, "good")).resolves.toEqual({ ok: true });
  });

  it("prefers `agy login --no-browser` when supported by newer agy CLI", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy("only-login-no-browser"), nextId: () => "Lnew" });
    const r = await m.start();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session.url).toContain("state=login%20--no-browser");
    await expect(m.submit(r.session.loginId, "good")).resolves.toEqual({ ok: true });
  });

  it("falls back to `agy acp --login` when older agy rejects `login --no-browser`", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy("only-acp-login"), nextId: () => "Lold" });
    const r = await m.start();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session.url).toContain("state=acp%20--login");
    await expect(m.submit(r.session.loginId, "good")).resolves.toEqual({ ok: true });
  });

  it("returns no_url when both `login --no-browser` and `acp --login` exit without printing a URL", async () => {
    const m = createAgyLoginManager({ binary: fakeAgy("exit-immediately"), urlTimeoutMs: 2_000 });
    await expect(m.start()).resolves.toEqual({ ok: false, reason: "no_url" });
    expect(m.current()).toBeNull();
  });

  it("cli.ts post-login callback awaits both catalog forceRefresh and quota refreshAfterLogin before reportStatus", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const cli = readFileSync(join(here, "..", "cli.ts"), "utf8");
    const startIdx = cli.indexOf("onAgyLoginSuccess: async () => {");
    expect(startIdx).toBeGreaterThan(-1);
    const block = cli.slice(startIdx, startIdx + 900);
    const settleIdx = block.indexOf("await Promise.allSettled([");
    const catIdx = block.indexOf("agyCatalogCache?.forceRefresh()");
    const quotaIdx = block.indexOf("agyQuotaMonitor?.refreshAfterLogin()");
    const reportIdx = block.indexOf("await reportStatus(");
    expect(settleIdx).toBeGreaterThan(-1);
    expect(catIdx).toBeGreaterThan(settleIdx);
    expect(quotaIdx).toBeGreaterThan(settleIdx);
    expect(reportIdx).toBeGreaterThan(quotaIdx);
  });
});
