// #6131 — Unit tests for read-only masked Codex login state probe and
// isolated single-node `codex login --device-auth` controller.
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  CODEX_AUTH_JSON_MAX_BYTES,
  CODEX_DEVICE_VERIFICATION_URL,
  buildCodexLoginEnv,
  createCodexLoginManager,
  createCodexLoginStateMonitor,
  extractCodexAuthState,
  maskCodexAccount,
  parseCodexDeviceCodeOutput,
  probeCodexLoginState,
} from "./codex-login";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "codex-login-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeJwt(payload: Record<string, unknown>, sigTag = "FAKE_SIG_DO_NOT_LEAK"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${sigTag}`;
}

function makeAuthJson(opts: {
  email?: string;
  profileEmail?: string;
  expSec?: number;
  refreshToken?: string;
  accountId?: string;
} = {}): { text: string; secrets: string[] } {
  const idToken = makeFakeJwt(
    {
      ...(opts.email ? { email: opts.email } : {}),
      ...(opts.profileEmail ? { "https://api.openai.com/profile": { email: opts.profileEmail } } : {}),
      sub: "user-sub-123",
    },
    "ID_SIG_SECRET_999",
  );
  const accessToken = makeFakeJwt(
    {
      exp: opts.expSec ?? Math.floor(Date.parse("2026-12-20T00:00:00Z") / 1000),
      ...(opts.profileEmail ? { "https://api.openai.com/profile": { email: opts.profileEmail } } : {}),
    },
    "ACCESS_SIG_SECRET_888",
  );
  const refreshToken = opts.refreshToken ?? "rt_FAKE_REFRESH_SECRET_777";
  const text = JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: refreshToken,
      ...(opts.accountId ? { account_id: opts.accountId } : {}),
    },
  });
  return { text, secrets: [idToken, accessToken, refreshToken] };
}

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  exitCode: number | null = null;
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }
  emitExit(code: number | null) {
    this.exitCode = code;
    this.emit("exit", code);
  }
}

const FIXED_NOW_MS = Date.parse("2026-12-12T04:00:00Z");

describe("#6131 codex-login masking & read-only auth state probe", () => {
  test("maskCodexAccount masks emails/IDs idempotently and rejects JWTs, API keys, and Codex token prefixes", () => {
    const cases: Array<[string, string]> = [
      ["a@gmail.com", "a***@gmail.com"],
      ["ab@gmail.com", "a***@gmail.com"],
      ["alice@gmail.com", "al***@gmail.com"],
      ["vansinghu@gmail.com", "van***hu@gmail.com"],
      ["alice01@gmail.com", "ali***01@gmail.com"],
      ["acct_user01", "acc***01"],
    ];
    for (const [input, expected] of cases) {
      expect(maskCodexAccount(input)).toBe(expected);
      expect(maskCodexAccount(expected)).toBe(expected);
    }

    const rejected: unknown[] = [
      null,
      undefined,
      "",
      "   ",
      "vansinghu@gmail.com\nX-Inject: 1",
      "sk-proj-1234567890abcdef",
      "rt_abc123456789",
      "sess-abc123456789",
      "oa_token123456",
      "oat_token123456",
      "eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImFAYi5jb20ifQ.sig",
      "ya29.a0AfH6SMB_secret",
      "x".repeat(65),
    ];
    for (const bad of rejected) {
      expect(maskCodexAccount(bad)).toBeNull();
    }
  });

  test("extractCodexAuthState classifies logged_in / expired / needs_login and never leaks JWT, refresh_token, API key, or plaintext email", () => {
    const futureExp = Math.floor((FIXED_NOW_MS + 3_600_000) / 1000);
    const pastExp = Math.floor((FIXED_NOW_MS - 3_600_000) / 1000);

    // 1. Valid logged_in OAuth auth.json with email in id_token
    const valid = makeAuthJson({ email: "vansinghu@gmail.com", expSec: futureExp });
    const loggedIn = extractCodexAuthState(valid.text, { nowMs: FIXED_NOW_MS });
    expect(loggedIn).toEqual({ state: "logged_in", account: "van***hu@gmail.com" });
    const loggedInJson = JSON.stringify(loggedIn);
    expect(loggedInJson).not.toContain("vansinghu@gmail.com");
    for (const s of valid.secrets) expect(loggedInJson).not.toContain(s);

    // 2. Expired access_token JWT -> expired (retains masked account for UI display)
    const expAuth = makeAuthJson({ profileEmail: "alice01@gmail.com", expSec: pastExp });
    const expired = extractCodexAuthState(expAuth.text, { nowMs: FIXED_NOW_MS });
    expect(expired).toEqual({ state: "expired", account: "ali***01@gmail.com" });
    expect(JSON.stringify(expired)).not.toContain("alice01@gmail.com");

    // 3. modelAuthState = "expired" overrides unexpired token timestamp
    const runtimeExpired = extractCodexAuthState(valid.text, { nowMs: FIXED_NOW_MS, modelAuthState: "expired" });
    expect(runtimeExpired).toEqual({ state: "expired", account: "van***hu@gmail.com" });

    // 4. modelAuthState = "revoked" fails closed to needs_login with null account
    const revoked = extractCodexAuthState(valid.text, { nowMs: FIXED_NOW_MS, modelAuthState: "revoked" });
    expect(revoked).toEqual({ state: "needs_login", account: null });

    // 5. API key login -> logged_in with null account (never exposes/masks OPENAI_API_KEY)
    const apiKeyText = JSON.stringify({ OPENAI_API_KEY: "sk-live-secret-api-key-1234567890" });
    const apiKeyRes = extractCodexAuthState(apiKeyText, { nowMs: FIXED_NOW_MS });
    expect(apiKeyRes).toEqual({ state: "logged_in", account: null });
    expect(JSON.stringify(apiKeyRes)).not.toContain("sk-live");

    // 6. Corrupt / empty / non-object JSON -> fail-closed needs_login
    expect(extractCodexAuthState("{not json", { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });
    expect(extractCodexAuthState("[]", { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });
    expect(extractCodexAuthState("{}", { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });
  });

  test("probeCodexLoginState fails closed on missing, symlink, or oversized auth.json", () => {
    const dir = makeTempDir();
    // Missing auth.json
    expect(probeCodexLoginState(dir, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });
    expect(probeCodexLoginState(undefined, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });

    // Symlink auth.json is rejected (prevents reading outside node's private CODEX_HOME)
    const outsideDir = makeTempDir("codex-outside-");
    const realAuth = makeAuthJson({ email: "vansinghu@gmail.com" });
    writeFileSync(join(outsideDir, "auth.json"), realAuth.text, { mode: 0o600 });
    symlinkSync(join(outsideDir, "auth.json"), join(dir, "auth.json"));
    expect(probeCodexLoginState(dir, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });

    // Oversized auth.json is rejected
    const bigDir = makeTempDir();
    writeFileSync(join(bigDir, "auth.json"), " ".repeat(CODEX_AUTH_JSON_MAX_BYTES + 16), { mode: 0o600 });
    expect(probeCodexLoginState(bigDir, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });
  });

  test("createCodexLoginStateMonitor tracks changes via tick() and emits codex_login_* snapshot", () => {
    const home = makeTempDir();
    let clock = FIXED_NOW_MS;
    let modelAuth: "ok" | "revoked" | "expired" | "unknown" = "unknown";
    const mon = createCodexLoginStateMonitor({
      codexHome: home,
      getModelAuthState: () => modelAuth,
      minIntervalMs: 60_000,
      now: () => clock,
    });

    expect(mon.refresh()).toEqual({ state: "needs_login", account: null });
    expect(mon.snapshot()).toEqual({
      codex_login_capable: true,
      codex_login_state: "needs_login",
      codex_account: null,
    });
    expect(mon.tick()).toBe(false);

    // Operator completes login in this node's CODEX_HOME
    const auth = makeAuthJson({ email: "alice01@gmail.com", expSec: Math.floor((FIXED_NOW_MS + 7_200_000) / 1000) });
    writeFileSync(join(home, "auth.json"), auth.text, { mode: 0o600 });
    expect(mon.tick()).toBe(true);
    expect(mon.snapshot()).toEqual({
      codex_login_capable: true,
      codex_login_state: "logged_in",
      codex_account: "ali***01@gmail.com",
    });
    expect(mon.tick()).toBe(false);

    // Runtime observes revoked token -> tick reports transition to needs_login
    modelAuth = "revoked";
    clock += 60_000;
    expect(mon.tick()).toBe(true);
    expect(mon.snapshot()).toEqual({
      codex_login_capable: true,
      codex_login_state: "needs_login",
      codex_account: null,
    });
  });
});

describe("#6131 codex-login Device Code parser & isolated single-node controller", () => {
  test("parseCodexDeviceCodeOutput strictly enforces verificationUrl allowlist and valid userCode", () => {
    const validOutput = [
      "Welcome to Codex [v0.133.0]",
      "Follow these steps to sign in with ChatGPT using device code authorization:",
      "",
      "1. Open this link in your browser and sign in to your account",
      "   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
      "",
      "2. Enter this one-time code (expires in 15 minutes)",
      "   \u001b[1mABCD-12345\u001b[0m",
    ].join("\n");
    expect(parseCodexDeviceCodeOutput(validOutput)).toEqual({
      verificationUrl: CODEX_DEVICE_VERIFICATION_URL,
      userCode: "ABCD-12345",
    });

    const inlineOutput = "Visit https://auth.openai.com/codex/device and enter code: K7M2-9P4Q\n";
    expect(parseCodexDeviceCodeOutput(inlineOutput)).toEqual({
      verificationUrl: CODEX_DEVICE_VERIFICATION_URL,
      userCode: "K7M2-9P4Q",
    });

    // Spoofed/tampered URLs must be strictly rejected
    const spoofedCases = [
      "Open http://auth.openai.com/codex/device\nABCD-12345\n",
      "Open https://evil.example.com/codex/device\nABCD-12345\n",
      "Open https://auth.openai.com/codex/device?next=https://evil.example.com\nABCD-12345\n",
      "Open https://auth.openai.com/oauth/device\nABCD-12345\n",
      "Open https://auth.openai.com/codex/device\nnot-a-valid-code\n",
      "Open https://auth.openai.com/codex/device\nAB-12\n",
    ];
    for (const bad of spoofedCases) {
      expect(parseCodexDeviceCodeOutput(bad)).toBeNull();
    }
  });

  test("buildCodexLoginEnv isolates CODEX_HOME and strips API keys / NODE_OPTIONS", () => {
    const env = buildCodexLoginEnv("/srv/nodes/n1/codex-home", {
      PATH: "/usr/bin:/bin",
      HTTPS_PROXY: "http://proxy.internal:8080",
      CODEX_HOME: "/home/user/other-node/.codex",
      OPENAI_API_KEY: "sk-must-be-stripped",
      CODEX_API_KEY: "sk-codex-must-be-stripped",
      NODE_OPTIONS: "--require /evil.js",
    });
    expect(env.CODEX_HOME).toBe("/srv/nodes/n1/codex-home");
    expect(env.HTTPS_PROXY).toBe("http://proxy.internal:8080");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
  });

  test("start() isolates CODEX_HOME, tolerates split pipe chunks, refreshes masked account on exit 0, and invokes onLoginSuccess", async () => {
    const home = makeTempDir();
    const spawned: Array<{ cmd: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const child = new FakeChild();
    let successCount = 0;
    let successAccount: string | null = null;

    const mgr = createCodexLoginManager({
      codexHome: home,
      getBinary: () => "/usr/local/bin/codex",
      now: () => FIXED_NOW_MS,
      nextId: () => "login-uuid-1",
      challengeTimeoutMs: 500,
      ttlMs: 60_000,
      env: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-never-inherit" },
      onLoginSuccess: (probe) => {
        successCount += 1;
        successAccount = probe.account;
      },
      spawnImpl: ((cmd: string, args: readonly string[], opts: any) => {
        spawned.push({ cmd, args, env: opts?.env });
        queueMicrotask(() => {
          // Split the verification URL across two pipe chunks to prove chunk-boundary safety
          child.stdout.emit("data", Buffer.from("Open https://auth.openai.com/codex/"));
          child.stdout.emit("data", Buffer.from("device\n\n  WXYZ-98765\n"));
        });
        return child as unknown as ChildProcess;
      }) as any,
    });

    const started = await mgr.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toBe("/usr/local/bin/codex");
    expect(spawned[0]!.args).toEqual(["login", "--device-auth"]);
    expect(spawned[0]!.env?.CODEX_HOME).toBe(home);
    expect(spawned[0]!.env?.OPENAI_API_KEY).toBeUndefined();

    expect(started.challenge).toEqual({
      loginId: "login-uuid-1",
      verificationUrl: CODEX_DEVICE_VERIFICATION_URL,
      userCode: "WXYZ-98765",
      expiresAt: FIXED_NOW_MS + 60_000,
    });
    expect(mgr.status("login-uuid-1").status).toBe("awaiting_user");

    // Simulate Codex writing fresh auth.json into THIS node's CODEX_HOME and exiting 0
    const auth = makeAuthJson({ email: "alice02@gmail.com", expSec: Math.floor((FIXED_NOW_MS + 86_400_000) / 1000) });
    writeFileSync(join(home, "auth.json"), auth.text, { mode: 0o600 });
    child.emitExit(0);
    await new Promise((r) => setTimeout(r, 10));

    const done = mgr.status("login-uuid-1");
    expect(done).toEqual({
      loginId: "login-uuid-1",
      status: "authenticated",
      account: "ali***02@gmail.com",
    });
    expect(JSON.stringify(done)).not.toContain("alice02@gmail.com");
    for (const s of auth.secrets) expect(JSON.stringify(done)).not.toContain(s);
    expect(successCount).toBe(1);
    expect(successAccount).toBe("ali***02@gmail.com");
    mgr.close();
  });

  test("rejects spoofed verificationUrl immediately and terminates child", async () => {
    const home = makeTempDir();
    const child = new FakeChild();
    const mgr = createCodexLoginManager({
      codexHome: home,
      getBinary: () => "codex",
      challengeTimeoutMs: 500,
      spawnImpl: (() => {
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("Open https://phish.example.com/codex/device\nABCD-12345\n"));
        });
        return child as unknown as ChildProcess;
      }) as any,
    });

    const res = await mgr.start();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("invalid_challenge");
    expect(child.killedSignals).toContain("SIGTERM");
    mgr.close();
  });

  test("handles challenge timeout, cancel, TTL expiry, single-concurrency replacement, and missing codexHome", async () => {
    // 1. Missing codexHome fails closed
    const badMgr = createCodexLoginManager({ codexHome: "   " });
    const missing = await badMgr.start();
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe("missing_codex_home");

    const home = makeTempDir();

    // 2. Challenge timeout kills child cleanly
    const silentChild = new FakeChild();
    const timeoutMgr = createCodexLoginManager({
      codexHome: home,
      getBinary: () => "codex",
      challengeTimeoutMs: 60,
      spawnImpl: (() => silentChild as unknown as ChildProcess) as any,
    });
    const timedOut = await timeoutMgr.start();
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.reason).toBe("no_challenge");
    expect(silentChild.killedSignals).toContain("SIGTERM");
    timeoutMgr.close();

    // 3. Cancel & single-concurrency replacement kill previous child
    const children: FakeChild[] = [];
    let seq = 0;
    const ctrlMgr = createCodexLoginManager({
      codexHome: home,
      getBinary: () => "codex",
      nextId: () => `id-${++seq}`,
      challengeTimeoutMs: 500,
      ttlMs: 120,
      spawnImpl: (() => {
        const ch = new FakeChild();
        children.push(ch);
        queueMicrotask(() => {
          ch.stdout.emit("data", Buffer.from("https://auth.openai.com/codex/device\nQWER-56789\n"));
        });
        return ch as unknown as ChildProcess;
      }) as any,
    });

    const s1 = await ctrlMgr.start();
    expect(s1.ok).toBe(true);
    // Second start cancels first child
    const s2 = await ctrlMgr.start();
    expect(s2.ok).toBe(true);
    expect(children[0]!.killedSignals).toContain("SIGTERM");
    // Explicit cancel kills second child
    expect(ctrlMgr.cancel("id-2")).toBe(true);
    expect(children[1]!.killedSignals).toContain("SIGTERM");
    expect(ctrlMgr.status("id-2").status).toBe("cancelled");

    // 4. TTL expiry automatically terminates child and marks expired
    const s3 = await ctrlMgr.start();
    expect(s3.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 170));
    expect(ctrlMgr.status("id-3").status).toBe("expired");
    expect(children[2]!.killedSignals).toContain("SIGTERM");
    ctrlMgr.close();
  });

  test("#7033 start() creates missing codexHome (0700) before spawning and rejects symlink or file targets", async () => {
    const parent = makeTempDir();
    const missingHome = join(parent, "nested", ".codex");
    let existedAtSpawn = false;
    const child = new FakeChild();

    const mgr = createCodexLoginManager({
      codexHome: missingHome,
      getBinary: () => "codex",
      nextId: () => "id-mkdir",
      challengeTimeoutMs: 500,
      spawnImpl: (() => {
        const st = lstatSync(missingHome);
        existedAtSpawn = !st.isSymbolicLink() && st.isDirectory();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("https://auth.openai.com/codex/device\nABCD-56789\n"));
        });
        return child as unknown as ChildProcess;
      }) as any,
    });

    const started = await mgr.start();
    expect(started.ok).toBe(true);
    expect(existedAtSpawn).toBe(true);
    if (started.ok) expect(started.challenge.userCode).toBe("ABCD-56789");
    if (process.platform !== "win32") {
      expect(lstatSync(missingHome).mode & 0o777).toBe(0o700);
    }
    mgr.close();

    // Symlink (existing target + dangling) and regular file must fail closed without spawning.
    const realDir = join(parent, "real-dir");
    mkdirSync(realDir, { recursive: true });
    const dirLink = join(parent, "dir-link");
    const danglingLink = join(parent, "dangling-link");
    const regularFile = join(parent, "plain-file");
    symlinkSync(realDir, dirLink);
    symlinkSync(join(parent, "does-not-exist"), danglingLink);
    writeFileSync(regularFile, "not a dir", "utf8");

    for (const badHome of [dirLink, danglingLink, regularFile]) {
      let spawned = false;
      const badMgr = createCodexLoginManager({
        codexHome: badHome,
        spawnImpl: (() => { spawned = true; return new FakeChild() as unknown as ChildProcess; }) as any,
      });
      const res = await badMgr.start();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("missing_codex_home");
      expect(spawned).toBe(false);
    }
  });

  test("cli.ts declares codexLoginStateMonitor / codexLoginManager before use, reports codex_login_* in config_snapshot, and closes on shutdown", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    const pos = (re: RegExp, label: string) => {
      const m = re.exec(cli);
      expect(m, `missing ${label}`).not.toBeNull();
      return m!.index;
    };
    const monitorDecl = pos(/\blet codexLoginStateMonitor\b/, "let codexLoginStateMonitor");
    const managerDecl = pos(/\blet codexLoginManager\b/, "let codexLoginManager");
    const snapshotFn = pos(/\bfunction codexLoginSnapshotFields\b/, "function codexLoginSnapshotFields");
    const snapshotSpread = pos(/codexLoginSnapshotFields\(\)/, "codexLoginSnapshotFields() spread");
    const shutdownClose = pos(/codexLoginManager\?\.close\(\)/, "codexLoginManager?.close()");

    expect(monitorDecl).toBeLessThan(snapshotFn);
    expect(managerDecl).toBeLessThan(snapshotFn);
    expect(snapshotFn).toBeLessThan(snapshotSpread);
    expect(cli).toContain("codex_login_capable");
    expect(cli).toContain("codex_login_state");
    expect(cli).toContain("codex_account");
    expect(shutdownClose).toBeGreaterThan(snapshotSpread);
  });
});
