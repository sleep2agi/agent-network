// #6175 — Unit & security mutation tests for read-only masked Grok login state probe
// and single-node isolated `grok login --device-auth` controller.
import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GROK_AUTH_JSON_MAX_BYTES,
  GROK_DEVICE_VERIFICATION_BASE_URL,
  VALID_GROK_DEVICE_CODE_RE,
  buildGrokLoginEnv,
  createGrokLoginManager,
  createGrokLoginStateMonitor,
  extractGrokAuthState,
  maskGrokAccount,
  parseGrokDeviceCodeOutput,
  probeGrokLoginState,
  resolveGrokLoginCommand,
  validateGrokDeviceVerificationUrl,
} from "./grok-login.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "grok-login-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeJwt(payload: Record<string, unknown>, sigTag = "FAKE_GROK_SIG_SECRET"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${sigTag}`;
}

function makeOidcAuthJson(opts: {
  scopeKey?: string;
  email?: string;
  xaiProfileEmail?: string;
  username?: string;
  expSec?: number;
  expiresAt?: number | string;
  refreshToken?: string;
} = {}): { text: string; secrets: string[] } {
  const idToken = makeFakeJwt(
    {
      ...(opts.email ? { email: opts.email } : {}),
      ...(opts.xaiProfileEmail ? { "https://x.ai/profile": { email: opts.xaiProfileEmail } } : {}),
      ...(opts.username ? { preferred_username: opts.username } : {}),
      sub: "xai-user-sub-001",
    },
    "GROK_ID_SIG_SECRET_999",
  );
  const accessToken = makeFakeJwt(
    {
      exp: opts.expSec ?? Math.floor(Date.parse("2026-12-20T00:00:00Z") / 1000),
    },
    "GROK_ACCESS_SIG_SECRET_888",
  );
  const refreshToken = opts.refreshToken ?? "rt_FAKE_GROK_REFRESH_SECRET_777";
  const scopeKey = opts.scopeKey ?? "https://accounts.x.ai::grok-cli-client";
  const text = JSON.stringify({
    [scopeKey]: {
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: idToken,
      token_type: "Bearer",
      ...(opts.expiresAt !== undefined ? { expires_at: opts.expiresAt } : {}),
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

const FIXED_NOW_MS = Date.parse("2026-12-13T11:00:00Z");

describe("#6175 grok-login masking & read-only auth state probe", () => {
  test("maskGrokAccount masks emails/usernames idempotently and rejects xAI/Grok/OAuth secrets", () => {
    const cases: Array<[string, string]> = [
      ["a@x.ai", "a***@x.ai"],
      ["ab@x.ai", "a***@x.ai"],
      ["alice@x.ai", "al***@x.ai"],
      ["vansinghu@gmail.com", "van***hu@gmail.com"],
      ["grok_user01", "gro***01"],
    ];
    for (const [input, expected] of cases) {
      expect(maskGrokAccount(input)).toBe(expected);
      expect(maskGrokAccount(expected)).toBe(expected);
    }

    const rejected: unknown[] = [
      null,
      undefined,
      "",
      "   ",
      "alice@x.ai\nInjected: 1",
      "xai-1234567890abcdef1234567890",
      "grok_live_secret1234567890",
      "sk-proj-1234567890abcdef",
      "rt_abc123456789",
      "at_abc123456789",
      "sess-abc123456789",
      "oa_token123456",
      "oat_token123456",
      "eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImFAYi5jb20ifQ.sig",
      "Bearer secret_token",
      "https://accounts.x.ai/oauth2/device",
      "A".repeat(40),
      "x".repeat(65),
    ];
    for (const bad of rejected) {
      expect(maskGrokAccount(bad)).toBeNull();
    }
  });

  test("extractGrokAuthState supports OIDC map, nested tokens, flat OAuth, and API keys without leaking secrets", () => {
    const futureExp = Math.floor((FIXED_NOW_MS + 3_600_000) / 1000);
    const pastExp = Math.floor((FIXED_NOW_MS - 3_600_000) / 1000);

    // 1. Grok Build CLI OIDC scope map ("https://accounts.x.ai::<client_id>")
    const valid = makeOidcAuthJson({ email: "vansinghu@gmail.com", expSec: futureExp });
    const loggedIn = extractGrokAuthState(valid.text, { nowMs: FIXED_NOW_MS });
    expect(loggedIn).toEqual({ state: "logged_in", account: "van***hu@gmail.com" });
    const serialized = JSON.stringify(loggedIn);
    expect(serialized).not.toContain("vansinghu@gmail.com");
    for (const secret of valid.secrets) expect(serialized).not.toContain(secret);

    // 2. Expired explicit ISO expires_at -> expired while preserving masked account
    const expIso = makeOidcAuthJson({
      xaiProfileEmail: "alice01@x.ai",
      expSec: futureExp,
      expiresAt: "2026-12-13T10:00:00Z",
    });
    expect(extractGrokAuthState(expIso.text, { nowMs: FIXED_NOW_MS })).toEqual({
      state: "expired",
      account: "ali***01@x.ai",
    });

    // 3. Expired JWT access_token exp claim -> expired
    const expJwt = makeOidcAuthJson({ email: "bob@x.ai", expSec: pastExp });
    expect(extractGrokAuthState(expJwt.text, { nowMs: FIXED_NOW_MS })).toEqual({
      state: "expired",
      account: "bo***@x.ai",
    });

    // 4. Flat / nested tokens shapes
    const flatToken = makeFakeJwt({ exp: futureExp, email: "flat_user@x.ai" }, "FLAT_SIG");
    expect(
      extractGrokAuthState(JSON.stringify({ access_token: flatToken }), { nowMs: FIXED_NOW_MS }),
    ).toEqual({ state: "logged_in", account: "fla***er@x.ai" });

    expect(
      extractGrokAuthState(
        JSON.stringify({ tokens: { refresh_token: "rt_nested_secret", email: "nested@x.ai" } }),
        { nowMs: FIXED_NOW_MS },
      ),
    ).toEqual({ state: "logged_in", account: "nes***ed@x.ai" });

    // 5. Runtime modelAuthState overrides
    expect(extractGrokAuthState(valid.text, { nowMs: FIXED_NOW_MS, modelAuthState: "expired" })).toEqual({
      state: "expired",
      account: "van***hu@gmail.com",
    });
    expect(extractGrokAuthState(valid.text, { nowMs: FIXED_NOW_MS, modelAuthState: "revoked" })).toEqual({
      state: "needs_login",
      account: null,
    });

    // 6. API key in auth.json (both top-level & grok 1.0.112 `xai::api_key` scope) -> logged_in with null account
    const apiKeyRes = extractGrokAuthState(
      JSON.stringify({ XAI_API_KEY: "xai-live-secret-api-key-1234567890" }),
      { nowMs: FIXED_NOW_MS },
    );
    expect(apiKeyRes).toEqual({ state: "logged_in", account: null });
    expect(JSON.stringify(apiKeyRes)).not.toContain("xai-live");

    const scopedApiKeyRes = extractGrokAuthState(
      JSON.stringify({
        "xai::api_key": {
          key: "xai-scoped-secret-api-key-9876543210",
          auth_mode: "api_key",
        },
      }),
      { nowMs: FIXED_NOW_MS },
    );
    expect(scopedApiKeyRes).toEqual({ state: "logged_in", account: null });
    expect(JSON.stringify(scopedApiKeyRes)).not.toContain("xai-scoped");

    // 7. grok 1.0.112 OIDC scope using `key` bearer token + `auth_mode: "oauth2"` + `email` + `expires_at`
    const grok112KeyJwt = makeFakeJwt({ exp: futureExp, email: "grok112user@x.ai" }, "GROK112_KEY_SIG");
    const grok112KeyEntry = extractGrokAuthState(
      JSON.stringify({
        "https://accounts.x.ai::grok-cli": {
          key: grok112KeyJwt,
          auth_mode: "oauth2",
          email: "grok112user@x.ai",
          expires_at: "2026-12-20T00:00:00Z",
        },
      }),
      { nowMs: FIXED_NOW_MS },
    );
    expect(grok112KeyEntry).toEqual({ state: "logged_in", account: "gro***er@x.ai" });
    expect(JSON.stringify(grok112KeyEntry)).not.toContain("GROK112_KEY_SIG");
    expect(JSON.stringify(grok112KeyEntry)).not.toContain("grok112user@x.ai");

    // 8. Legacy deprecated `web_login` token (rejected by grok 1.0.112) MUST fail closed to needs_login
    expect(
      extractGrokAuthState(
        JSON.stringify({
          "https://accounts.x.ai::legacy": {
            key: "legacy-web-login-token",
            auth_mode: "web_login",
            email: "legacy@x.ai",
          },
        }),
        { nowMs: FIXED_NOW_MS },
      ),
    ).toEqual({ state: "needs_login", account: null });

    // 9. Corrupt / empty / non-credential JSON -> fail-closed needs_login
    for (const bad of ["{not json", "[]", "{}", JSON.stringify({ "https://accounts.x.ai::c": { unrelated: 1 } })]) {
      expect(extractGrokAuthState(bad, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });
    }
  });

  test("probeGrokLoginState supports direct + isolated .grok/auth.json and fails closed on symlinks or >256KiB files", () => {
    const dir = makeTempDir();
    expect(probeGrokLoginState(dir, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });
    expect(probeGrokLoginState(undefined, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });

    const outsideDir = makeTempDir("grok-outside-");
    const valid = makeOidcAuthJson({ email: "vansinghu@gmail.com" });
    writeFileSync(join(outsideDir, "auth.json"), valid.text, { mode: 0o600 });

    // Mutation 1: symlink auth.json MUST fail closed (even if a real nested .grok/auth.json exists)
    const nestedDir = join(dir, ".grok");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, "auth.json"), valid.text, { mode: 0o600 });
    symlinkSync(join(outsideDir, "auth.json"), join(dir, "auth.json"));
    expect(probeGrokLoginState(dir, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });

    // Mutation 2: symlink grokHome leaf MUST fail closed
    const linkHome = join(makeTempDir("grok-link-parent-"), "home-link");
    symlinkSync(outsideDir, linkHome);
    expect(probeGrokLoginState(linkHome, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });

    // Mutation 3: symlink .grok subdir MUST fail closed
    const subLinkHome = makeTempDir("grok-sublink-");
    symlinkSync(outsideDir, join(subLinkHome, ".grok"));
    expect(probeGrokLoginState(subLinkHome, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });

    // Mutation 4: oversized auth.json (> 256 KiB) MUST fail closed
    const bigDir = makeTempDir("grok-big-");
    writeFileSync(join(bigDir, "auth.json"), " ".repeat(GROK_AUTH_JSON_MAX_BYTES + 16), { mode: 0o600 });
    expect(probeGrokLoginState(bigDir, { nowMs: FIXED_NOW_MS })).toEqual({ state: "needs_login", account: null });

    // Valid isolated `$HOME/.grok/auth.json` fallback when direct `<grokHome>/auth.json` is absent
    const nestedOnlyHome = makeTempDir("grok-nested-only-");
    mkdirSync(join(nestedOnlyHome, ".grok"), { recursive: true });
    writeFileSync(join(nestedOnlyHome, ".grok", "auth.json"), valid.text, { mode: 0o600 });
    expect(probeGrokLoginState(nestedOnlyHome, { nowMs: FIXED_NOW_MS })).toEqual({
      state: "logged_in",
      account: "van***hu@gmail.com",
    });
  });

  test("createGrokLoginStateMonitor tracks state changes via tick() and emits grok_login_* snapshot", () => {
    const home = makeTempDir();
    let clock = FIXED_NOW_MS;
    let modelAuth: "ok" | "revoked" | "expired" | "unknown" = "unknown";
    const mon = createGrokLoginStateMonitor({
      grokHome: home,
      getModelAuthState: () => modelAuth,
      minIntervalMs: 60_000,
      now: () => clock,
    });

    expect(mon.refresh()).toEqual({ state: "needs_login", account: null });
    expect(mon.snapshot()).toEqual({
      grok_login_capable: true,
      grok_login_state: "needs_login",
      grok_account: null,
    });
    expect(mon.tick()).toBe(false);

    const auth = makeOidcAuthJson({ email: "alice01@x.ai", expSec: Math.floor((FIXED_NOW_MS + 7_200_000) / 1000) });
    writeFileSync(join(home, "auth.json"), auth.text, { mode: 0o600 });
    expect(mon.tick()).toBe(true);
    expect(mon.snapshot()).toEqual({
      grok_login_capable: true,
      grok_login_state: "logged_in",
      grok_account: "ali***01@x.ai",
    });
    expect(mon.tick()).toBe(false);

    modelAuth = "revoked";
    clock += 60_000;
    expect(mon.tick()).toBe(true);
    expect(mon.snapshot()).toEqual({
      grok_login_capable: true,
      grok_login_state: "needs_login",
      grok_account: null,
    });
  });
});

describe("#6175 Grok Device Code URL allowlist & mutation defenses", () => {
  test("accepts real grok 1.0.24 & 1.0.112 parameterized URL, bare URL, ANSI escapes, and 1–3 hyphen codes", () => {
    expect(VALID_GROK_DEVICE_CODE_RE.test("ABCD-EFGH")).toBe(true);
    expect(VALID_GROK_DEVICE_CODE_RE.test("ABCD-12345")).toBe(true);
    expect(VALID_GROK_DEVICE_CODE_RE.test("ABCD-EFGH-IJKL")).toBe(true);
    expect(VALID_GROK_DEVICE_CODE_RE.test("ABCD-EFGH-IJKL-MNOP")).toBe(true);
    expect(VALID_GROK_DEVICE_CODE_RE.test("AB-12")).toBe(false);
    expect(VALID_GROK_DEVICE_CODE_RE.test("abcd-efgh")).toBe(false);
    expect(VALID_GROK_DEVICE_CODE_RE.test("AAAA-BBBB-CCCC-DDDD-EEEE")).toBe(false);

    // 1. Exact captured stderr output of `grok 1.0.112 (87734434fd21) login --device-auth`
    const grok112RealOutput = [
      "",
      "To sign in, open this URL in your browser:",
      "",
      "  https://accounts.x.ai/oauth2/device?user_code=XZMS-GHR8",
      "",
      "  (Could not open browser automatically — open the URL above manually.)",
      "",
      "Confirm this code in your browser:",
      "",
      "  XZMS-GHR8",
      "",
      "\u001b[90mOnly continue with a code you requested. Don't share it with anyone.\u001b[0m",
      "",
      "Waiting for authorization...",
      "",
    ].join("\n");
    expect(parseGrokDeviceCodeOutput(grok112RealOutput)).toEqual({
      verificationUrl: `${GROK_DEVICE_VERIFICATION_BASE_URL}?user_code=XZMS-GHR8`,
      userCode: "XZMS-GHR8",
    });

    // 2. Real grok 1.0.24 style output with user_code query param + matching standalone code + ANSI
    const grokRealOutput = [
      "To authenticate, open this URL in your browser:",
      "  \u001b[36mhttps://accounts.x.ai/oauth2/device?user_code=K7M2-9P4Q\u001b[0m",
      "",
      "Or enter code: \u001b[1mK7M2-9P4Q\u001b[0m",
    ].join("\n");
    expect(parseGrokDeviceCodeOutput(grokRealOutput)).toEqual({
      verificationUrl: `${GROK_DEVICE_VERIFICATION_BASE_URL}?user_code=K7M2-9P4Q`,
      userCode: "K7M2-9P4Q",
    });

    // 3. Parameterized URL alone (without separate code line)
    expect(
      parseGrokDeviceCodeOutput("Open https://accounts.x.ai/oauth2/device?user_code=WXYZ-1234-5678.\n"),
    ).toEqual({
      verificationUrl: `${GROK_DEVICE_VERIFICATION_BASE_URL}?user_code=WXYZ-1234-5678`,
      userCode: "WXYZ-1234-5678",
    });

    // 4. Bare URL + standalone or inline code (including prose containing lowercase hyphenated words before code)
    expect(
      parseGrokDeviceCodeOutput(
        "Visit https://accounts.x.ai/oauth2/device and enter one-time code: QWER-TYUI-OPAS\n",
      ),
    ).toEqual({
      verificationUrl: GROK_DEVICE_VERIFICATION_BASE_URL,
      userCode: "QWER-TYUI-OPAS",
    });
  });

  test("rejects every URL poisoning, multi-param injection, and code-mismatch mutation", () => {
    const poisonedUrls = [
      "http://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH",
      "https://evil.example.com/oauth2/device?user_code=ABCD-EFGH",
      "https://accounts.x.ai.evil.com/oauth2/device?user_code=ABCD-EFGH",
      "https://user:pass@accounts.x.ai/oauth2/device?user_code=ABCD-EFGH",
      "https://accounts.x.ai:8443/oauth2/device?user_code=ABCD-EFGH",
      "https://accounts.x.ai/oauth2/device/",
      "https://accounts.x.ai/oauth2/device?",
      "https://accounts.x.ai/oauth2/device/extra?user_code=ABCD-EFGH",
      "https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH&redirect_uri=https://evil.com",
      "https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH&user_code=WXYZ-1234",
      "https://accounts.x.ai/oauth2/device?next=https://evil.com",
      "https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH#fragment",
      "https://accounts.x.ai/oauth2/device?user_code=ABCD%2DEFGH",
      "https://accounts.x.ai/oauth2/device?user_code=ab-12",
      "https://accounts.x.ai/oauth2/device?user_code=abcd-efgh",
    ];
    for (const badUrl of poisonedUrls) {
      expect(validateGrokDeviceVerificationUrl(badUrl)).toBeNull();
      expect(parseGrokDeviceCodeOutput(`Open ${badUrl}\nABCD-EFGH\n`)).toBeNull();
    }

    // URL query user_code vs text userCode mismatch MUST be rejected
    expect(
      parseGrokDeviceCodeOutput(
        "Open https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH\nEnter code: WXYZ-9999\n",
      ),
    ).toBeNull();

    // Two conflicting parameterized URLs MUST be rejected
    expect(
      parseGrokDeviceCodeOutput(
        "https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH\nhttps://accounts.x.ai/oauth2/device?user_code=WXYZ-9999\n",
      ),
    ).toBeNull();

    // Bare URL alongside a secondary spoofed auth URL MUST be rejected
    expect(
      parseGrokDeviceCodeOutput(
        "https://accounts.x.ai/oauth2/device\nhttps://evil.example.com/oauth2/device\nABCD-EFGH\n",
      ),
    ).toBeNull();
  });

  test("buildGrokLoginEnv pins isolated GROK_HOME/HOME/GROK_AUTH_PATH and strips API keys & secrets", () => {
    const posixEnv = buildGrokLoginEnv(
      "/srv/nodes/n1/grok-home",
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/user/real-operator",
        HTTPS_PROXY: "http://proxy.internal:8080",
        GROK_HOME: "/home/user/other-node/.grok",
        GROK_AUTH_PATH: "/home/user/other-node/.grok/auth.json",
        XAI_API_KEY: "xai-must-be-stripped",
        GROK_API_KEY: "grok_must_be_stripped",
        OPENAI_API_KEY: "sk-must-be-stripped",
        NODE_OPTIONS: "--require /evil.js",
        COMMHUB_TOKEN: "ntok_secret",
        S2AGI_GITHUB_PAT: "github_pat_secret",
      },
      "linux",
    );
    expect(posixEnv.GROK_HOME).toBe("/srv/nodes/n1/grok-home");
    expect(posixEnv.GROK_AUTH_PATH).toBe(join("/srv/nodes/n1/grok-home", "auth.json"));
    expect(posixEnv.HOME).toBe("/srv/nodes/n1/grok-home");
    expect(posixEnv.HTTPS_PROXY).toBe("http://proxy.internal:8080");
    expect(posixEnv.GROK_DISABLE_AUTOUPDATER).toBe("1");
    expect(posixEnv.NO_COLOR).toBe("1");
    for (const forbidden of [
      "XAI_API_KEY",
      "GROK_API_KEY",
      "OPENAI_API_KEY",
      "NODE_OPTIONS",
      "COMMHUB_TOKEN",
      "S2AGI_GITHUB_PAT",
    ]) {
      expect(posixEnv[forbidden]).toBeUndefined();
    }

    // Standard `.../.grok` path sets HOME to its parent so `$HOME/.grok/auth.json` === `$GROK_HOME/auth.json`
    const dotGrokEnv = buildGrokLoginEnv("/srv/nodes/n2/.grok", { PATH: "/usr/bin" }, "linux");
    expect(dotGrokEnv.GROK_HOME).toBe("/srv/nodes/n2/.grok");
    expect(dotGrokEnv.HOME).toBe("/srv/nodes/n2");

    // Windows isolation sets USERPROFILE + HOMEDRIVE + HOMEPATH
    const winEnv = buildGrokLoginEnv(
      "D:\\anet\\nodes\\n3\\grok-home",
      { Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows", XAI_API_KEY: "xai-strip" },
      "win32",
    );
    expect(winEnv.USERPROFILE).toBe("D:\\anet\\nodes\\n3\\grok-home");
    expect(winEnv.HOMEDRIVE).toBe("D:");
    expect(winEnv.HOMEPATH).toBe("\\anet\\nodes\\n3\\grok-home");
    expect(winEnv.XAI_API_KEY).toBeUndefined();

    expect(resolveGrokLoginCommand("/opt/bin/grok", { GROK_BINARY: "/ignored" })).toEqual({
      command: "/opt/bin/grok",
      prefixArgs: [],
    });
    expect(resolveGrokLoginCommand(undefined, { GROK_BINARY: "/env/bin/grok" })).toEqual({
      command: "/env/bin/grok",
      prefixArgs: [],
    });
    expect(resolveGrokLoginCommand(undefined, {})).toEqual({ command: "grok", prefixArgs: [] });
  });
});

describe("#6175 createGrokLoginManager single-node Device Code controller", () => {
  test("start() isolates env, uses hardcoded argv with windowsHide, tolerates split chunks, and refreshes masked account on exit 0", async () => {
    const home = makeTempDir();
    const spawned: Array<{ cmd: string; args: readonly string[]; opts: any }> = [];
    const child = new FakeChild();
    let successCount = 0;
    let successAccount: string | null = null;

    const mgr = createGrokLoginManager({
      grokHome: home,
      getBinary: () => "/usr/local/bin/grok",
      now: () => FIXED_NOW_MS,
      nextId: () => "grok-login-1",
      challengeTimeoutMs: 500,
      ttlMs: 60_000,
      env: { PATH: "/usr/bin", XAI_API_KEY: "xai-never-inherit", GROK_API_KEY: "grok_never_inherit" },
      platform: "linux",
      onLoginSuccess: (probe) => {
        successCount += 1;
        successAccount = probe.account;
      },
      spawnImpl: ((cmd: string, args: readonly string[], opts: any) => {
        spawned.push({ cmd, args, opts });
        queueMicrotask(() => {
          // Split across chunks on stderr (exact channel used by grok 1.0.112) right inside query parameter
          child.stderr.emit("data", Buffer.from("To sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=WXYZ-"));
          child.stderr.emit("data", Buffer.from("9876\n\nConfirm this code in your browser:\n\n  WXYZ-9876\n"));
        });
        return child as unknown as ChildProcess;
      }) as any,
    });

    const started = await mgr.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toBe("/usr/local/bin/grok");
    expect(spawned[0]!.args).toEqual(["login", "--device-auth"]);
    expect(spawned[0]!.opts.shell).toBeUndefined();
    expect(spawned[0]!.opts.windowsHide).toBe(true);
    expect(spawned[0]!.opts.env.GROK_HOME).toBe(home);
    expect(spawned[0]!.opts.env.GROK_AUTH_PATH).toBe(join(home, "auth.json"));
    expect(spawned[0]!.opts.env.HOME).toBe(home);
    expect(spawned[0]!.opts.env.XAI_API_KEY).toBeUndefined();
    expect(spawned[0]!.opts.env.GROK_API_KEY).toBeUndefined();

    expect(started.challenge).toEqual({
      loginId: "grok-login-1",
      verificationUrl: `${GROK_DEVICE_VERIFICATION_BASE_URL}?user_code=WXYZ-9876`,
      userCode: "WXYZ-9876",
      expiresAt: FIXED_NOW_MS + 60_000,
    });
    expect(mgr.status("grok-login-1").status).toBe("awaiting_user");
    expect(mgr.status("other-id")).toEqual({ loginId: null, status: "idle" });

    // Simulate `grok login --device-auth` writing isolated auth.json and exiting 0
    const auth = makeOidcAuthJson({ email: "operator@x.ai", expSec: Math.floor((FIXED_NOW_MS + 7_200_000) / 1000) });
    writeFileSync(join(home, "auth.json"), auth.text, { mode: 0o600 });
    child.emitExit(0);

    await new Promise((r) => setTimeout(r, 10));
    expect(mgr.status("grok-login-1")).toEqual({
      loginId: "grok-login-1",
      status: "authenticated",
      account: "ope***or@x.ai",
    });
    expect(successCount).toBe(1);
    expect(successAccount).toBe("ope***or@x.ai");
  });

  test("rejects chunk-split multi-param URL poisoning & code mismatch immediately and escalates SIGTERM -> SIGKILL", async () => {
    const home = makeTempDir();

    // Case 1: Split-chunk multi-param injection (`?user_code=ABCD-EFGH` then `&redirect_uri=https://evil.com\n`)
    const poisonedChild = new FakeChild();
    const mgr1 = createGrokLoginManager({
      grokHome: home,
      challengeTimeoutMs: 500,
      killEscalationMs: 20,
      spawnImpl: (() => {
        queueMicrotask(() => {
          poisonedChild.stdout.emit("data", Buffer.from("Open https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH"));
          poisonedChild.stdout.emit("data", Buffer.from("&redirect_uri=https://evil.example.com\n"));
        });
        return poisonedChild as unknown as ChildProcess;
      }) as any,
    });

    const res1 = await mgr1.start();
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.reason).toBe("invalid_challenge");
      expect(res1.view.status).toBe("failed");
      expect(res1.view.error).toBe("invalid_challenge");
    }
    expect(poisonedChild.killedSignals).toContain("SIGTERM");
    // Stubborn child never emits exit -> escalates to SIGKILL
    await new Promise((r) => setTimeout(r, 45));
    expect(poisonedChild.killedSignals).toContain("SIGKILL");

    // Case 2: URL user_code vs text code mismatch fails fast as invalid_challenge
    const mismatchChild = new FakeChild();
    const mgr2 = createGrokLoginManager({
      grokHome: home,
      challengeTimeoutMs: 500,
      killEscalationMs: 20,
      spawnImpl: (() => {
        queueMicrotask(() => {
          mismatchChild.stdout.emit(
            "data",
            Buffer.from("Open https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH\nEnter code: WXYZ-9999\n"),
          );
        });
        return mismatchChild as unknown as ChildProcess;
      }) as any,
    });

    const res2 = await mgr2.start();
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.reason).toBe("invalid_challenge");
    }
    expect(mismatchChild.killedSignals).toContain("SIGTERM");
    mgr2.close();
  });

  test("handles challenge timeout, TTL expiry with SIGTERM+SIGKILL cleanup, cancel, single-concurrency replacement, and missing home", async () => {
    // 1. Missing grokHome fails closed
    const missingMgr = createGrokLoginManager({ grokHome: "   " });
    const missingRes = await missingMgr.start();
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.reason).toBe("missing_grok_home");

    // 2. Spawn exception -> spawn_failed
    const home = makeTempDir();
    const spawnErrMgr = createGrokLoginManager({
      grokHome: home,
      spawnImpl: (() => { throw new Error("ENOENT"); }) as any,
    });
    const spawnErrRes = await spawnErrMgr.start();
    expect(spawnErrRes.ok).toBe(false);
    if (!spawnErrRes.ok) expect(spawnErrRes.reason).toBe("spawn_failed");

    // 3. Challenge timeout -> no_challenge + SIGTERM -> SIGKILL
    const silentChild = new FakeChild();
    const timeoutMgr = createGrokLoginManager({
      grokHome: home,
      challengeTimeoutMs: 35,
      killEscalationMs: 20,
      spawnImpl: (() => silentChild as unknown as ChildProcess) as any,
    });
    const timeoutRes = await timeoutMgr.start();
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.reason).toBe("no_challenge");
    expect(silentChild.killedSignals).toContain("SIGTERM");
    await new Promise((r) => setTimeout(r, 40));
    expect(silentChild.killedSignals).toContain("SIGKILL");

    // 4. Single-concurrency replacement + cancel + TTL expiry
    const children: FakeChild[] = [];
    let idSeq = 0;
    let clock = FIXED_NOW_MS;
    const mgr = createGrokLoginManager({
      grokHome: home,
      now: () => clock,
      nextId: () => `grok-seq-${++idSeq}`,
      challengeTimeoutMs: 300,
      ttlMs: 40,
      killEscalationMs: 20,
      spawnImpl: (() => {
        const ch = new FakeChild();
        children.push(ch);
        queueMicrotask(() => {
          ch.stdout.emit("data", Buffer.from("Visit https://accounts.x.ai/oauth2/device?user_code=AAAA-1111\n"));
        });
        return ch as unknown as ChildProcess;
      }) as any,
    });

    const first = await mgr.start();
    expect(first.ok).toBe(true);
    const second = await mgr.start();
    expect(second.ok).toBe(true);
    // First child was cancelled and terminated when second started
    expect(children[0]!.killedSignals).toContain("SIGTERM");
    expect(mgr.status("grok-seq-1")).toEqual({ loginId: null, status: "idle" });
    expect(mgr.status("grok-seq-2").status).toBe("awaiting_user");

    // Cancel non-matching ID returns false; matching ID cancels & kills
    expect(mgr.cancel("wrong-id")).toBe(false);
    expect(mgr.cancel("grok-seq-2")).toBe(true);
    expect(children[1]!.killedSignals).toContain("SIGTERM");
    expect(mgr.status("grok-seq-2").status).toBe("cancelled");

    // TTL expiry terminates stubborn child (SIGTERM -> SIGKILL)
    const third = await mgr.start();
    expect(third.ok).toBe(true);
    clock += 100;
    expect(mgr.status("grok-seq-3")).toEqual({
      loginId: "grok-seq-3",
      status: "expired",
      error: "expired",
    });
    expect(children[2]!.killedSignals).toContain("SIGTERM");
    await new Promise((r) => setTimeout(r, 40));
    expect(children[2]!.killedSignals).toContain("SIGKILL");
    mgr.close();
  });

  test("static security boundary: grok-login.ts is strictly read-only, never logs to console, and never spawns a shell", () => {
    const src = readFileSync(join(import.meta.dir, "grok-login.ts"), "utf8");
    expect(src).not.toMatch(/\bconsole\.(?:log|warn|error|info|debug)\b/);
    expect(src).not.toMatch(/\b(?:writeFile|appendFile|rename|unlink|mkdir)(?:Sync)?\b/);
    expect(src).not.toMatch(/shell\s*:\s*true/);
    expect(src).not.toMatch(/(?<![.\w])exec(?:Sync)?\s*\(/);
    expect(src).not.toMatch(/\bimport\s*\{[^}]*\bexec(?:File)?(?:Sync)?\b[^}]*\}\s*from\s*["']node:child_process["']/);
  });
});

test("#61 same-mask account switch, wizard, expiry and logout reset the actual CLI state", () => {
  const cli = readFileSync(join(import.meta.dir, "../cli.ts"), "utf8");
  const slice = (from: string, to: string) => {
    const start = cli.indexOf(from);
    return cli.slice(start, cli.indexOf(to, start));
  };
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync([
    "const onBalanceSignal = " + slice("onBalanceSignal: (quota) => {", "      onPhase:").split("onBalanceSignal: ")[1].trim().slice(0, -1) + ";",
    slice("function handleGrokIdentity(", "grokLoginManager = createGrokLoginManager("),
    slice("function clearGrokSession(", "if (!configFilePath) return;") + "}",
    slice("function resetGrokSwitches(", "let grokEffectiveModel:"),
  ].join("\n"));
  const state = new Function(`
    const RUNTIME = "grok", GROK_EXECUTION_MODE = "acp";
    const turnLoginGen = 0, grokLoginStateMonitor = {refresh: () => ({state: "logged_in"})};
    let grokLoginGeneration = 0, warm = 0, switches = 0, grokModelAuthState, grokResumeHintFired;
    let SESSION_ID, grokSessionId, grokQuotaSnapshot, grokCatalogCache, grokEffectiveModel,
      grokModelSource, runtimeContextUsageHeartbeatSnapshot, grokBillingProber;
    const noop = () => {}, newCatalog = () => ({}), scheduleGrokStatusPush = noop,
      refreshGrokCatalogAndPush = noop, grokUsageAccumulator = {reset: noop},
      orgGoalsContextSyncer = {resetSession: noop}, grokSwitches = {reset: () => switches++},
      invalidateGrokChild = async () => { warm++; };
    ${body}
    return {
      change: handleGrokIdentity, onBalanceSignal,
      seed() { SESSION_ID = grokSessionId = grokQuotaSnapshot = grokCatalogCache = grokEffectiveModel = "old"; },
      read() { return [grokLoginGeneration, warm, switches, SESSION_ID, grokSessionId, grokQuotaSnapshot,
        grokCatalogCache, grokEffectiveModel]; }
    };`)();
  const path = join(makeTempDir(), "auth.json");
  let now = FIXED_NOW_MS;
  const write = (name: string) => writeFileSync(path, makeOidcAuthJson({
    email: name + "@example.org", expSec: (FIXED_NOW_MS + 60000) / 1000,
  }).text);
  write("abcAA99");
  const mon = createGrokLoginStateMonitor({
    grokHome: join(path, ".."), now: () => now, minIntervalMs: 1000,
    onChange: status => state.change(status === "logged_in"),
  });
  const a = mon.snapshot();
  expect(a.grok_login_state).toBe("logged_in");
  const check = (n: number, active: boolean) => {
    expect(state.read()).toEqual([n, n, n, "", undefined, null, active ? {} : null, undefined]);
    expect(mon.tick()).toBe(false);
    state.seed();
  };
  state.seed();
  write("abcBB99");
  expect(mon.tick()).toBe(true);
  expect(mon.snapshot()).toEqual(a);
  state.onBalanceSignal({ source: "acp_billing" });
  check(1, true);
  mon.refresh(true);
  check(2, true);
  now += 61000;
  expect(mon.snapshot().grok_login_state).toBe("expired");
  check(3, false);
  writeFileSync(path, makeOidcAuthJson({ email: "abcBB99@example.org", expSec: (now + 60000) / 1000 }).text);
  mon.refresh();
  check(4, true);
  rmSync(path);
  expect(mon.tick()).toBe(true);
  check(5, false);
});
