import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildVercelDeployArgv,
  buildVercelDeployChildEnv,
  DEPLOY_VERCEL_PURPOSE,
  DeployBrokerError,
  executeVercelDeploy,
  isAllowedVercelBrokerSecretKey,
  parseVercelDeployRequest,
  resolveSafeDeployProjectDir,
  resolveTrustedVercelBinary,
} from "./deploy-broker-vercel";

const tempDirs: string[] = [];
function makePrivateTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("#6188 PR 1 — deploy-broker-vercel least-privilege command kernel", () => {
  const validNonce = "nonce_deploy_1234567890abcdef";

  test("parseVercelDeployRequest enforces strict schema (additionalProperties: false) and rejects arbitrary flags/identity fields", () => {
    const parsed = parseVercelDeployRequest({
      call_nonce: validNonce,
      target: "production",
      prebuilt: true,
      project_dir: "apps/web",
      archive: "tgz",
    });
    expect(parsed).toEqual({
      call_nonce: validNonce,
      target: "production",
      prebuilt: true,
      project_dir: "apps/web",
      archive: "tgz",
    });
    expect(buildVercelDeployArgv(parsed)).toEqual([
      "deploy",
      "--yes",
      "--no-color",
      "--prod",
      "--prebuilt",
      "--archive=tgz",
    ]);

    const minimal = parseVercelDeployRequest({ call_nonce: validNonce });
    expect(minimal).toEqual({ call_nonce: validNonce, target: "preview", prebuilt: false });
    expect(buildVercelDeployArgv(minimal)).toEqual(["deploy", "--yes", "--no-color"]);

    // Reject unknown/dangerous keys (arbitrary args, flags, --debug, --env, self-reported alias/cwd)
    for (const bad of [
      null,
      [],
      { call_nonce: "short" },
      { call_nonce: "nonce with spaces 123456" },
      { call_nonce: validNonce, target: "staging" },
      { call_nonce: validNonce, args: ["--debug"] },
      { call_nonce: validNonce, flags: ["--token", "x"] },
      { call_nonce: validNonce, env: { FOO: "bar" } },
      { call_nonce: validNonce, build_env: { FOO: "bar" } },
      { call_nonce: validNonce, debug: true },
      { call_nonce: validNonce, command: "build" },
      { call_nonce: validNonce, alias: "nodeA" },
      { call_nonce: validNonce, session_id: "ses_fake" },
      { call_nonce: validNonce, cwd: "/etc" },
      { call_nonce: validNonce, project_dir: "bad\0dir" },
      { call_nonce: validNonce, archive: "zip" },
    ]) {
      expect(() => parseVercelDeployRequest(bad)).toThrow(DeployBrokerError);
    }
  });

  test("T7 workspace containment blocks .., sibling prefix traps, and symlink escapes", () => {
    const root = makePrivateTempDir("anet-vb-ws-");
    const ws = join(root, "ws");
    const sibling = join(root, "ws-2");
    const sub = join(ws, "apps", "site");
    const outside = join(root, "outside");
    for (const d of [ws, sibling, sub, outside]) mkdirSync(d, { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(ws, "escape-link"));

    expect(resolveSafeDeployProjectDir(ws)).toBe(ws);
    expect(resolveSafeDeployProjectDir(ws, "apps/site")).toBe(sub);
    expect(resolveSafeDeployProjectDir(ws, sub)).toBe(sub);

    for (const escaped of ["../ws-2", "../outside", sibling, outside, "escape-link", join(ws, "escape-link")]) {
      expect(() => resolveSafeDeployProjectDir(ws, escaped)).toThrow(DeployBrokerError);
    }
  });

  test("T7 trusted vercel binary verification blocks workspace binaries, symlinks into workspace, world/group-writable bins, and /tmp direct bins", () => {
    const root = makePrivateTempDir("anet-vb-bin-");
    const ws = join(root, "ws");
    const binDir = join(root, "trusted-bin");
    const nodeDir = join(root, "node-private");
    for (const d of [ws, join(ws, "node_modules", ".bin"), binDir, nodeDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }

    const goodBin = join(binDir, "vercel");
    writeFileSync(goodBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    expect(resolveTrustedVercelBinary({ workspaceRoot: ws, configuredBin: goodBin, forbiddenRoots: [nodeDir] })).toBe(goodBin);
    expect(resolveTrustedVercelBinary({ workspaceRoot: ws, searchPath: `${join(ws, "node_modules", ".bin")}:${binDir}`, forbiddenRoots: [nodeDir] })).toBe(goodBin);

    // Binary inside workspace MUST be refused
    const wsBin = join(ws, "node_modules", ".bin", "vercel");
    writeFileSync(wsBin, "#!/bin/sh\necho evil\n", { mode: 0o755 });
    expect(() => resolveTrustedVercelBinary({ workspaceRoot: ws, configuredBin: wsBin })).toThrow(DeployBrokerError);

    // Symlink in trusted bin pointing back into workspace MUST be refused
    const symToWs = join(binDir, "vercel-sym");
    symlinkSync(wsBin, symToWs);
    expect(() => resolveTrustedVercelBinary({ workspaceRoot: ws, configuredBin: symToWs })).toThrow(DeployBrokerError);

    // Relative path MUST be refused
    expect(() => resolveTrustedVercelBinary({ workspaceRoot: ws, configuredBin: "./vercel" })).toThrow(DeployBrokerError);

    if (process.platform !== "win32") {
      // Group/world-writable binary MUST be refused
      const writableBin = join(binDir, "vercel-writable");
      writeFileSync(writableBin, "#!/bin/sh\necho evil\n", { mode: 0o777 });
      chmodSync(writableBin, 0o777);
      expect(() => resolveTrustedVercelBinary({ workspaceRoot: ws, configuredBin: writableBin })).toThrow(DeployBrokerError);

      // Binary sitting directly in a world-writable directory MUST be refused
      const worldDir = join(root, "world-bin");
      mkdirSync(worldDir, { mode: 0o777 });
      chmodSync(worldDir, 0o777);
      const binInWorldDir = join(worldDir, "vercel");
      writeFileSync(binInWorldDir, "#!/bin/sh\necho evil\n", { mode: 0o755 });
      expect(() => resolveTrustedVercelBinary({ workspaceRoot: ws, configuredBin: binInWorldDir })).toThrow(DeployBrokerError);
    }
  });

  test("buildVercelDeployChildEnv constructs clean allowlist env, strips injection/proxy/outer secrets, and enforces broker key allowlist", () => {
    const root = makePrivateTempDir("anet-vb-env-");
    const ws = join(root, "ws");
    mkdirSync(ws, { mode: 0o700 });

    expect(isAllowedVercelBrokerSecretKey("VERCEL_TOKEN")).toBe(true);
    expect(isAllowedVercelBrokerSecretKey("VERCEL_ORG_ID")).toBe(true);
    expect(isAllowedVercelBrokerSecretKey("VERCEL_PROJECT_ID")).toBe(true);
    expect(isAllowedVercelBrokerSecretKey("OPENAI_API_KEY")).toBe(false);
    expect(isAllowedVercelBrokerSecretKey("GITHUB_PAT")).toBe(false);

    const childEnv = buildVercelDeployChildEnv({
      workspaceRoot: ws,
      trustedOuterEnv: {
        PATH: `${ws}/node_modules/.bin:./relative:/usr/local/bin:/usr/bin`,
        HOME: "/home/tester",
        LANG: "C.UTF-8",
        // Dangerous / forbidden vars that MUST NOT pass through
        NODE_OPTIONS: "--require /tmp/steal.js",
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
        LD_PRELOAD: "/tmp/steal.so",
        HTTPS_PROXY: "http://127.0.0.1:9999",
        OPENCODE_SERVER_PASSWORD: "shared-server-password",
        COMMHUB_AUTH_TOKEN: "ntok_should_never_leak",
        ANET_SECRET: "anet_internal",
        VERCEL_TOKEN: "outer_stale_token",
        OPENAI_API_KEY: "sk-outer-should-never-pass",
      },
      leasedSecrets: {
        VERCEL_TOKEN: "mock_vercel_leased_v1",
        VERCEL_PROJECT_ID: "prj_123",
      },
    });

    expect(childEnv.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(childEnv.VERCEL_TOKEN).toBe("mock_vercel_leased_v1");
    expect(childEnv.VERCEL_PROJECT_ID).toBe("prj_123");
    expect(childEnv.CI).toBe("1");
    expect(childEnv.HUSKY).toBe("0");
    expect(childEnv.npm_config_ignore_scripts).toBe("true");

    for (const stripped of [
      "NODE_OPTIONS",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "LD_PRELOAD",
      "HTTPS_PROXY",
      "OPENCODE_SERVER_PASSWORD",
      "COMMHUB_AUTH_TOKEN",
      "ANET_SECRET",
      "OPENAI_API_KEY",
    ]) {
      expect(childEnv[stripped]).toBeUndefined();
    }

    // Reject non-allowlisted leased key or missing VERCEL_TOKEN
    expect(() =>
      buildVercelDeployChildEnv({
        workspaceRoot: ws,
        trustedOuterEnv: {},
        leasedSecrets: { VERCEL_TOKEN: "ok", GITHUB_TOKEN: "forbidden" },
      }),
    ).toThrow(DeployBrokerError);
    expect(() =>
      buildVercelDeployChildEnv({
        workspaceRoot: ws,
        trustedOuterEnv: {},
        leasedSecrets: { VERCEL_ORG_ID: "org_only" },
      }),
    ).toThrow(DeployBrokerError);
  });

  test("executeVercelDeploy injects leased VERCEL_TOKEN into child env only, never argv, never parent process.env, and scrubs multi-encoding canary leaks", async () => {
    const root = makePrivateTempDir("anet-vb-exec-");
    const ws = join(root, "ws");
    const binDir = join(root, "bin");
    const spyFile = join(root, "spy.json");
    mkdirSync(ws, { mode: 0o700 });
    mkdirSync(binDir, { mode: 0o700 });

    const secret = "mock_vrc_exec_canary+1/2=abc987";
    const mockVercel = join(binDir, "vercel");
    writeFileSync(
      mockVercel,
      `#!/usr/bin/env node
const fs = require("node:fs");
const tok = process.env.VERCEL_TOKEN || "";
fs.writeFileSync(${JSON.stringify(spyFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  hasToken: Boolean(tok),
  tokenValue: tok,
  nodeOptions: process.env.NODE_OPTIONS || null,
  commhubToken: process.env.COMMHUB_AUTH_TOKEN || null,
}));
console.log("Production: https://broker-verified-demo.vercel.app");
console.log("CANARY_RAW=" + tok);
console.log("CANARY_URL=" + encodeURIComponent(tok));
console.error("CANARY_B64=" + Buffer.from(tok, "utf8").toString("base64"));
`,
      { mode: 0o755 },
    );

    const beforeParentToken = process.env.VERCEL_TOKEN;
    const summary = await executeVercelDeploy({
      request: { call_nonce: validNonce, target: "production", prebuilt: true },
      workspaceRoot: ws,
      configuredBin: mockVercel,
      trustedOuterEnv: {
        PATH: process.env.PATH,
        NODE_OPTIONS: "--inspect",
        COMMHUB_AUTH_TOKEN: "ntok_parent_secret_12345678",
      },
      leasedSecrets: { VERCEL_TOKEN: secret },
    });

    // Parent process.env was NEVER touched
    expect(process.env.VERCEL_TOKEN).toBe(beforeParentToken);

    // Child received exact hardcoded argv (zero --token!) and clean env
    const spy = JSON.parse(readFileSync(spyFile, "utf8"));
    expect(spy.argv).toEqual(["deploy", "--yes", "--no-color", "--prod", "--prebuilt"]);
    expect(spy.argv.join(" ")).not.toContain("--token");
    expect(spy.argv.join(" ")).not.toContain(secret);
    expect(spy.tokenValue).toBe(secret);
    expect(spy.nodeOptions).toBeNull();
    expect(spy.commhubToken).toBeNull();

    // Returned summary has clean deployment URL and ZERO leaked plaintext/URL/Base64 variants
    expect(summary.ok).toBe(true);
    expect(summary.exit_code).toBe(0);
    expect(summary.deployment_url).toBe("https://broker-verified-demo.vercel.app");
    expect(summary.redaction_count).toBeGreaterThanOrEqual(3);
    expect(summary.sanitized_output_tail).not.toContain(secret);
    expect(summary.sanitized_output_tail).not.toContain(encodeURIComponent(secret));
    expect(summary.sanitized_output_tail).not.toContain(Buffer.from(secret, "utf8").toString("base64"));
    expect(DEPLOY_VERCEL_PURPOSE).toBe("deploy_vercel");
  });

  test("executeVercelDeploy scrubs secrets on non-zero exit and cleanly kills timed-out subprocess", async () => {
    const root = makePrivateTempDir("anet-vb-fail-");
    const ws = join(root, "ws");
    const binDir = join(root, "bin");
    mkdirSync(ws, { mode: 0o700 });
    mkdirSync(binDir, { mode: 0o700 });

    const secret = "mock_vrc_fail_secret_987654321";
    const failingVercel = join(binDir, "vercel-fail");
    writeFileSync(
      failingVercel,
      `#!/usr/bin/env node
const tok = process.env.VERCEL_TOKEN || "";
console.error("ERR_TOKEN=" + tok + " B64=" + Buffer.from(tok, "utf8").toString("base64"));
process.exit(2);
`,
      { mode: 0o755 },
    );

    const failSummary = await executeVercelDeploy({
      request: { call_nonce: validNonce },
      workspaceRoot: ws,
      configuredBin: failingVercel,
      trustedOuterEnv: { PATH: process.env.PATH },
      leasedSecrets: { VERCEL_TOKEN: secret },
    });
    expect(failSummary.ok).toBe(false);
    expect(failSummary.exit_code).toBe(2);
    expect(failSummary.timed_out).toBe(false);
    expect(failSummary.sanitized_output_tail).not.toContain(secret);
    expect(failSummary.sanitized_output_tail).not.toContain(Buffer.from(secret, "utf8").toString("base64"));

    const hangingVercel = join(binDir, "vercel-hang");
    writeFileSync(
      hangingVercel,
      `#!/usr/bin/env node
console.log("starting with " + process.env.VERCEL_TOKEN);
setTimeout(() => {}, 30000);
`,
      { mode: 0o755 },
    );
    const timeoutSummary = await executeVercelDeploy({
      request: { call_nonce: validNonce },
      workspaceRoot: ws,
      configuredBin: hangingVercel,
      trustedOuterEnv: { PATH: process.env.PATH },
      leasedSecrets: { VERCEL_TOKEN: secret },
      timeoutMs: 250,
    });
    expect(timeoutSummary.ok).toBe(false);
    expect(timeoutSummary.timed_out).toBe(true);
    expect(timeoutSummary.sanitized_output_tail).not.toContain(secret);
  });
});
