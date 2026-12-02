// #2056 — `anet node secret` reads names only. Every value below is a sentinel;
// the test fails if any returned string contains it.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NODE_SECRET_KEYS_MAX,
  NODE_SECRETS_MAX_BYTES,
  nodeSecretFileModeWarning,
  readNodeSecretKeys,
  readNodeSecretsEnv,
  removeNodeSecret,
  writeNodeSecret,
} from "./node-secret-file.js";
import { PAIRED_AGENT_NODE_VERSION } from "./opencode-agent-node-pair.js";
import { readScopedNodeEnv } from "./shared/scoped-secret-env.js";

const dirs: string[] = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), "anet-node-secret-")); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch {} } });

const SENTINEL = "sentinel-value-DO-NOT-PRINT-3f8a";

test("missing file → kind=missing (not an error)", () => {
  expect(readNodeSecretKeys(mk())).toEqual({ kind: "missing" });
});

test("names only, sorted, values never returned", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), [`ZULU_KEY=${SENTINEL}`, `ALPHA_KEY=${SENTINEL}`, "# comment", ""].join("\n"));
  const r = readNodeSecretKeys(d);
  expect(r.kind).toBe("ok");
  if (r.kind !== "ok") return;
  expect(r.keys).toEqual(["ALPHA_KEY", "ZULU_KEY"]);
  expect(JSON.stringify(r)).not.toContain(SENTINEL);
});

test("reserved keys and malformed names are skipped", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), ["PATH=/usr/bin", "LD_PRELOAD=/x", "lower=v", "A-B=v", "OK_KEY=v", "NOEQUALS"].join("\n"));
  const r = readNodeSecretKeys(d);
  expect(r.kind === "ok" ? r.keys : []).toEqual(["OK_KEY"]);
});

test("symlinked secrets.env is refused, not followed", () => {
  const d = mk();
  const target = mk();
  writeFileSync(join(target, "secrets.env"), "SECRET_KEY=v");
  symlinkSync(join(target, "secrets.env"), join(d, "secrets.env"));
  const r = readNodeSecretKeys(d);
  expect(r.kind).toBe("unsafe");
  if (r.kind === "unsafe") expect(r.reason).toContain("symlink");
});

test("cap", () => {
  const d = mk();
  const lines: string[] = [];
  for (let i = 0; i < NODE_SECRET_KEYS_MAX + 5; i++) lines.push(`KEY_${String(i).padStart(3, "0")}=v`);
  writeFileSync(join(d, "secrets.env"), lines.join("\n"));
  const r = readNodeSecretKeys(d);
  expect(r.kind === "ok" ? r.keys.length : 0).toBe(NODE_SECRET_KEYS_MAX);
});

test("mode warning only when the loader would refuse it", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), "A_KEY=v", { mode: 0o600 });
  chmodSync(join(d, "secrets.env"), 0o600);
  expect(nodeSecretFileModeWarning(d)).toBeNull();
  chmodSync(join(d, "secrets.env"), 0o644);
  expect(nodeSecretFileModeWarning(d)).toContain("mode 644");
});

// ── 写面（set / unset）─────────────────────────────────────────────────
const readRaw = (d: string) => readFileSync(join(d, "secrets.env"), "utf8");

test("set creates the file with mode 0600 and appends", () => {
  const d = mk();
  expect(writeNodeSecret(d, "ALPHA_KEY", "v1")).toEqual({ kind: "ok", changed: true });
  expect(readRaw(d)).toContain("ALPHA_KEY=v1");
  expect(lstatSync(join(d, "secrets.env")).mode & 0o777).toBe(0o600);
});

test("set replaces in place and keeps comments / other keys", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), "# my keys\nALPHA_KEY=old\nZULU_KEY=z\n", { mode: 0o600 });
  writeNodeSecret(d, "ALPHA_KEY", "new");
  const raw = readRaw(d);
  expect(raw).toContain("# my keys");
  expect(raw).toContain("ALPHA_KEY=new");
  expect(raw).toContain("ZULU_KEY=z");
  expect(raw).not.toContain("ALPHA_KEY=old");
  // 位置不变（第一行注释之后仍是 ALPHA）
  expect(raw.split("\n")[1]).toBe("ALPHA_KEY=new");
});

test("set collapses duplicate keys instead of letting the last one win silently", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), "A_KEY=one\nA_KEY=two\n", { mode: 0o600 });
  writeNodeSecret(d, "A_KEY", "three");
  const lines = readRaw(d).trim().split("\n");
  expect(lines).toEqual(["A_KEY=three"]);
});

test("set quotes values the loader would otherwise mangle", () => {
  const d = mk();
  writeNodeSecret(d, "A_KEY", "has space");
  expect(readRaw(d)).toContain('A_KEY="has space"');
});

test("set rejects reserved keys, bad names and multi-line values (and writes nothing)", () => {
  const d = mk();
  expect(writeNodeSecret(d, "PATH", "x").kind).toBe("rejected");
  expect(writeNodeSecret(d, "lower", "x").kind).toBe("rejected");
  expect(writeNodeSecret(d, "OK_KEY", "a\nb").kind).toBe("rejected");
  expect(existsSync(join(d, "secrets.env"))).toBe(false);
});

test("set refuses to write through a symlink", () => {
  const d = mk();
  const target = mk();
  writeFileSync(join(target, "secrets.env"), "OTHER=v\n", { mode: 0o600 });
  symlinkSync(join(target, "secrets.env"), join(d, "secrets.env"));
  const r = writeNodeSecret(d, "A_KEY", "x");
  expect(r.kind).toBe("rejected");
  expect(readFileSync(join(target, "secrets.env"), "utf8")).toBe("OTHER=v\n");
});

test("unset removes only that key; absent key reports unchanged", () => {
  const d = mk();
  writeFileSync(join(d, "secrets.env"), "A_KEY=1\nB_KEY=2\n", { mode: 0o600 });
  expect(removeNodeSecret(d, "A_KEY")).toEqual({ kind: "ok", changed: true });
  expect(readRaw(d)).toBe("B_KEY=2\n");
  expect(removeNodeSecret(d, "A_KEY")).toEqual({ kind: "ok", changed: false });
});

test("no temp file is left behind", () => {
  const d = mk();
  writeNodeSecret(d, "A_KEY", "v");
  const leftovers = readdirSync(d).filter(n => n.includes(".tmp-"));
  expect(leftovers).toEqual([]);
});

// ── #5944 launcher secrets.env reader + _envRef delegation & precedence ────
describe("#5944 readNodeSecretsEnv security boundary & human-readable errors", () => {
  test("missing file → kind=missing; valid 0600 file parses quoted/unquoted values and skips reserved keys", () => {
    expect(readNodeSecretsEnv(mk())).toEqual({ kind: "missing" });

    const d = mk();
    writeFileSync(
      join(d, "secrets.env"),
      [
        "# comment",
        `DEMO_KEY="${SENTINEL}"`,
        `QUOTED_ESC="line1\\n\\"quoted\\""`,
        `PLAIN_KEY=plain_val_123`,
        `PATH=/tmp/evil`,
        `LD_PRELOAD=/tmp/evil.so`,
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    chmodSync(join(d, "secrets.env"), 0o600);
    const res = readNodeSecretsEnv(d);
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") return;
    expect(res.values).toEqual({
      DEMO_KEY: SENTINEL,
      QUOTED_ESC: 'line1\n"quoted"',
      PLAIN_KEY: "plain_val_123",
    });
    expect(res.values.PATH).toBeUndefined();
    expect(res.values.LD_PRELOAD).toBeUndefined();
  });

  test("negative cases (symlink, non-0600 mode, wrong owner, oversized, non-regular, parse error) refuse with human-readable reason + next step and zero secret leak", () => {
    // 1. Symlink
    {
      const d = mk();
      const target = mk();
      writeFileSync(join(target, "secrets.env"), `DEMO_KEY="${SENTINEL}"\n`, { mode: 0o600 });
      symlinkSync(join(target, "secrets.env"), join(d, "secrets.env"));
      const r = readNodeSecretsEnv(d);
      expect(r.kind).toBe("unsafe");
      if (r.kind === "unsafe") {
        expect(r.code).toBe("symlink");
        expect(r.reason).toContain("symlink");
        expect(r.hint).toContain("rm ");
        expect(JSON.stringify(r)).not.toContain(SENTINEL);
      }
    }

    // 2. Non-0600 permissions (0644)
    {
      const d = mk();
      const p = join(d, "secrets.env");
      writeFileSync(p, `DEMO_KEY="${SENTINEL}"\n`, { mode: 0o600 });
      chmodSync(p, 0o644);
      const r = readNodeSecretsEnv(d);
      expect(r.kind).toBe("unsafe");
      if (r.kind === "unsafe") {
        expect(r.code).toBe("bad_mode");
        expect(r.reason).toContain("0644");
        expect(r.reason).toContain("0600");
        expect(r.hint).toContain(`chmod 600 ${p}`);
        expect(JSON.stringify(r)).not.toContain(SENTINEL);
      }
    }

    // 3. Wrong owner (simulated via expectedUid)
    {
      const d = mk();
      const p = join(d, "secrets.env");
      writeFileSync(p, `DEMO_KEY="${SENTINEL}"\n`, { mode: 0o600 });
      chmodSync(p, 0o600);
      const wrongExpectedUid = (process.getuid?.() ?? 1000) + 1;
      const r = readNodeSecretsEnv(d, { expectedUid: wrongExpectedUid, platform: "linux" });
      expect(r.kind).toBe("unsafe");
      if (r.kind === "unsafe") {
        expect(r.code).toBe("wrong_owner");
        expect(r.reason).toContain(`uid=${wrongExpectedUid}`);
        expect(r.hint).toContain(`chown ${wrongExpectedUid} ${p}`);
        expect(r.hint).toContain("chmod 600");
        expect(JSON.stringify(r)).not.toContain(SENTINEL);
      }
    }

    // 4. Oversized file
    {
      const d = mk();
      const p = join(d, "secrets.env");
      writeFileSync(p, `DEMO_KEY="${SENTINEL}"\n# ${"x".repeat(NODE_SECRETS_MAX_BYTES + 128)}\n`, { mode: 0o600 });
      chmodSync(p, 0o600);
      const r = readNodeSecretsEnv(d);
      expect(r.kind).toBe("unsafe");
      if (r.kind === "unsafe") {
        expect(r.code).toBe("too_large");
        expect(r.reason).toContain(String(NODE_SECRETS_MAX_BYTES));
        expect(r.hint).toContain(p);
        expect(JSON.stringify(r)).not.toContain(SENTINEL);
      }
    }

    // 5. Non-regular file (directory)
    {
      const d = mk();
      mkdirSync(join(d, "secrets.env"), { mode: 0o700 });
      const r = readNodeSecretsEnv(d);
      expect(r.kind).toBe("unsafe");
      if (r.kind === "unsafe") {
        expect(r.code).toBe("not_regular_file");
        expect(r.hint).toContain("secrets.env");
      }
    }

    // 6. Malformed syntax carrying secret value — must NOT echo secret value
    {
      const d = mk();
      const p = join(d, "secrets.env");
      writeFileSync(p, `DEMO_KEY="${SENTINEL}\n`, { mode: 0o600 });
      chmodSync(p, 0o600);
      const r = readNodeSecretsEnv(d);
      expect(r.kind).toBe("unsafe");
      if (r.kind === "unsafe") {
        expect(r.code).toBe("parse_error");
        expect(r.reason).toContain("1");
        expect(r.hint).toContain(p);
        expect(JSON.stringify(r)).not.toContain(SENTINEL);
      }
    }
  });
});

describe("#5944 launcher resolveProfileEnv delegation, precedence & zero-leak", () => {
  const cliPath = join(import.meta.dir, "../bin/cli.ts");
  const cliSrc = readFileSync(cliPath, "utf8");
  const fnStart = cliSrc.indexOf("function resolveProfileEnv(");
  const fnSrc = cliSrc.slice(fnStart, cliSrc.indexOf("\n}\n", fnStart) + 2);
  const resolveProfileEnv = new Function(new Bun.Transpiler({ loader: "ts" }).transformSync(fnSrc) + ";return resolveProfileEnv")();

  test("delegates secrets.env-backed same-name & cross-name _envRef without leaking into childEnv; locks process.env > .env > secrets.env/scoped + plain literal", () => {
    const d = mk();
    const SECRET_KEY = "TEST_5944_SECRET_KEY";
    const CROSS_KEY = "TEST_5944_CROSS_KEY";
    const PLAIN_KEY = "TEST_5944_PLAIN_KEY";
    const DOTENV_VAL = "dotenv-wins-over-secrets-5944";
    const OUTER_VAL = "outer-shell-wins-all-5944";
    const SCOPED_VAL = "scoped-fallback-5944";

    writeFileSync(join(d, "secrets.env"), `${SECRET_KEY}="${SENTINEL}"\n`, { mode: 0o600 });
    chmodSync(join(d, "secrets.env"), 0o600);
    const read = readNodeSecretsEnv(d);
    expect(read.kind).toBe("ok");
    if (read.kind !== "ok") return;

    const cfgEnv = {
      [SECRET_KEY]: { _envRef: SECRET_KEY },
      [CROSS_KEY]: { _envRef: SECRET_KEY },
      [PLAIN_KEY]: "plain-literal-5944",
    };

    // 1. Default agent-node launch (!includeScopedInEnv): secrets.env-backed refs are delegated;
    //    SENTINEL must NEVER appear in launcher childEnv!
    const prevOuter = process.env[SECRET_KEY];
    delete process.env[SECRET_KEY];
    try {
      const mergedSecretsAndScoped = { [SECRET_KEY]: SCOPED_VAL, ...read.values };
      const delegatedChildEnv = resolveProfileEnv(cfgEnv, "/tmp", {}, mergedSecretsAndScoped);
      expect(delegatedChildEnv[SECRET_KEY]).toBeUndefined();
      expect(delegatedChildEnv[CROSS_KEY]).toBeUndefined();
      expect(delegatedChildEnv[PLAIN_KEY]).toBe("plain-literal-5944");
      expect(JSON.stringify(delegatedChildEnv)).not.toContain(SENTINEL);

      // 2. Direct non-agent-node spawn (includeScopedInEnv: true): secrets.env resolves both same-name & cross-name
      //    and beats scoped fallback when both exist.
      const directEnv = resolveProfileEnv(cfgEnv, "/tmp", {}, mergedSecretsAndScoped, { includeScopedInEnv: true });
      expect(directEnv[SECRET_KEY]).toBe(SENTINEL);
      expect(directEnv[CROSS_KEY]).toBe(SENTINEL);
      expect(directEnv[PLAIN_KEY]).toBe("plain-literal-5944");

      // 3. .env beats secrets.env/scoped
      const dotenvWins = resolveProfileEnv(cfgEnv, "/tmp", { [SECRET_KEY]: DOTENV_VAL }, mergedSecretsAndScoped);
      expect(dotenvWins[SECRET_KEY]).toBe(DOTENV_VAL);
      expect(dotenvWins[CROSS_KEY]).toBe(DOTENV_VAL);
      expect(JSON.stringify(dotenvWins)).not.toContain(SENTINEL);

      // 4. process.env beats .env and secrets.env/scoped
      process.env[SECRET_KEY] = OUTER_VAL;
      const outerWins = resolveProfileEnv(cfgEnv, "/tmp", { [SECRET_KEY]: DOTENV_VAL }, mergedSecretsAndScoped);
      expect(outerWins[SECRET_KEY]).toBe(OUTER_VAL);
      expect(outerWins[CROSS_KEY]).toBe(OUTER_VAL);
      expect(JSON.stringify(outerWins)).not.toContain(SENTINEL);
    } finally {
      if (prevOuter === undefined) delete process.env[SECRET_KEY];
      else process.env[SECRET_KEY] = prevOuter;
    }
  });

  test("bin/cli.ts wires loadLauncherScopedAndSecretsEnv ONLY into agent-node launchAgent (initial + exit-75 respawn), never claude-code-cli or copresence", () => {
    expect(cliSrc).toContain("readNodeSecretsEnv");
    expect(cliSrc).toContain("loadLauncherScopedAndSecretsEnv");
    // Definition + launchAgent initial + launchAgent exit-75 respawn = exactly 3 occurrences
    expect(cliSrc.match(/\bloadLauncherScopedAndSecretsEnv\s*\(/g)).toHaveLength(3);
    // claude-code-cli direct launch stays on readScopedNodeEnv
    expect(cliSrc).toContain(
      "Object.assign(env, resolveProfileEnv(profile.env as any, home, _dotenvCC, readScopedNodeEnv(join(nodesDir(), nodeId)), { includeScopedInEnv: true }));",
    );
    // copresence configEnv stays on readScopedNodeEnv(..., { excludeVaultGrants: true })
    expect(cliSrc).toContain(
      "configEnv: resolveProfileEnv(prof.env as any, homedir(), loadRawNodeDotenv(resolvedForCopresence.id), readScopedNodeEnv(join(nodesDir(), resolvedForCopresence.id), { excludeVaultGrants: true }), { includeScopedInEnv: true }),",
    );
  });

  test("loadLauncherScopedAndSecretsEnv locks same-name precedence: secrets.env beats vault-grants while preserving vault-only keys", () => {
    const loaderStart = cliSrc.indexOf("function loadLauncherScopedAndSecretsEnv(");
    const loaderSrc = cliSrc.slice(loaderStart, cliSrc.indexOf("\n}\n", loaderStart) + 2);
    const loadLauncherScopedAndSecretsEnv = new Function(
      "readNodeSecretsEnv",
      "readScopedNodeEnv",
      new Bun.Transpiler({ loader: "ts" }).transformSync(loaderSrc) + ";return loadLauncherScopedAndSecretsEnv",
    )(readNodeSecretsEnv, readScopedNodeEnv) as (nodeDir: string, opts?: { allowUnsafeSecrets?: boolean }) => Record<string, string>;

    const d = mk();
    chmodSync(d, 0o700);
    const SHARED_KEY = "SHARED_5944_PRIORITY_KEY";
    const VAULT_ONLY_KEY = "VAULT_ONLY_5944_KEY";
    const SECRETS_VAL = "secrets-env-wins-over-vault-5944";
    const VAULT_VAL = "vault-grant-should-lose-5944";
    const VAULT_ONLY_VAL = "vault-only-still-loads-5944";

    writeFileSync(
      join(d, "config.json"),
      JSON.stringify({ node_id: "node_5944_prio", network_id: "net_5944_prio" }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(d, "vault-grants.json"),
      JSON.stringify({
        schema: 1,
        node_id: "node_5944_prio",
        network_id: "net_5944_prio",
        grants: {
          [SHARED_KEY]: { grant_id: "g_shared", vault_key: SHARED_KEY, version: 1, value: VAULT_VAL },
          [VAULT_ONLY_KEY]: { grant_id: "g_only", vault_key: VAULT_ONLY_KEY, version: 1, value: VAULT_ONLY_VAL },
        },
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(d, "secrets.env"), `${SHARED_KEY}="${SECRETS_VAL}"\n`, { mode: 0o600 });
    chmodSync(join(d, "config.json"), 0o600);
    chmodSync(join(d, "vault-grants.json"), 0o600);
    chmodSync(join(d, "secrets.env"), 0o600);

    const merged = loadLauncherScopedAndSecretsEnv(d);
    expect(merged[SHARED_KEY]).toBe(SECRETS_VAL);
    expect(merged[VAULT_ONLY_KEY]).toBe(VAULT_ONLY_VAL);
  });

  test("regression (#5944 review ①): claude-code-cli direct launch matches main and never leaks unreferenced secrets.env keys", () => {
    if (process.platform === "win32") return;
    const root = mk();
    const homeDir = join(root, "home");
    const binDir = join(root, "bin");
    const nodeId = "node-5944-cc";
    const nodeDir = join(homeDir, ".anet", "nodes", nodeId);
    mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
    chmodSync(join(homeDir, ".anet"), 0o700);
    chmodSync(join(homeDir, ".anet", "nodes"), 0o700);
    chmodSync(nodeDir, 0o700);
    mkdirSync(binDir, { recursive: true, mode: 0o755 });

    writeFileSync(
      join(nodeDir, "config.json"),
      JSON.stringify({
        id: nodeId,
        node_id: "node_5944_cc",
        network_id: "net_5944_cc",
        alias: nodeId,
        runtime: "claude-code-cli",
        channels: [],
        flags: {},
        hub: "http://127.0.0.1:9",
        token: "ntok_5944_cc_placeholder",
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(nodeDir, "vault-grants.json"),
      JSON.stringify({
        schema: 1,
        node_id: "node_5944_cc",
        network_id: "net_5944_cc",
        grants: {
          VAULT_CC_KEY: { grant_id: "g_cc", vault_key: "VAULT_CC_KEY", version: 1, value: "vault-cc-val-5944" },
        },
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(nodeDir, "node-secrets.json"),
      JSON.stringify({
        schema: 1,
        node_id: "node_5944_cc",
        network_id: "net_5944_cc",
        revision: 1,
        values: { DEMO_NODE_SECRET_CC_KEY: "node-secret-cc-val-5944" },
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(nodeDir, "secrets.env"),
      `UNREFERENCED_SECRETS_ENV_KEY="${SENTINEL}"\n`,
      { mode: 0o600 },
    );
    chmodSync(join(nodeDir, "config.json"), 0o600);
    chmodSync(join(nodeDir, "vault-grants.json"), 0o600);
    chmodSync(join(nodeDir, "node-secrets.json"), 0o600);
    chmodSync(join(nodeDir, "secrets.env"), 0o600);

    const captureFile = join(root, "claude-env.json");
    writeFileSync(
      join(binDir, "claude"),
      `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
if (process.argv.includes("--help") || process.argv.includes("--version")) {
  console.log("claude 2.2.0 --session-id");
  process.exit(0);
}
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  hasUnreferenced: Object.prototype.hasOwnProperty.call(process.env, "UNREFERENCED_SECRETS_ENV_KEY"),
  vaultCcVal: process.env.VAULT_CC_KEY ?? null,
  nodeSecretCcVal: process.env.DEMO_NODE_SECRET_CC_KEY ?? null,
  envStr: JSON.stringify(process.env),
}));
process.exit(0);
`,
      { mode: 0o755 },
    );

    // Run `anet node start <nodeId>` under a real PTY so claude-code-cli passes its TTY preflight.
    const ptyRunner = [
      "import errno, os, pty, select, sys",
      "pid, fd = pty.fork()",
      "if pid == 0:",
      "    os.execvp(sys.argv[1], sys.argv[1:])",
      "out = bytearray()",
      "while True:",
      "    r, _, _ = select.select([fd], [], [], 0.2)",
      "    if r:",
      "        try:",
      "            chunk = os.read(fd, 4096)",
      "            if not chunk: break",
      "            out.extend(chunk)",
      "        except OSError as e:",
      "            if e.errno == errno.EIO: break",
      "            raise",
      "    wpid, status = os.waitpid(pid, os.WNOHANG)",
      "    if wpid == pid:",
      "        sys.stdout.buffer.write(out)",
      "        sys.exit(os.waitstatus_to_exitcode(status))",
      "_, status = os.waitpid(pid, 0)",
      "sys.stdout.buffer.write(out)",
      "sys.exit(os.waitstatus_to_exitcode(status))",
    ].join("\n");

    const res = spawnSync("python3", ["-c", ptyRunner, process.execPath, cliPath, "node", "start", nodeId], {
      cwd: homeDir,
      env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: homeDir },
      encoding: "utf8",
      timeout: 20_000,
    });

    expect(res.status).toBe(0);
    expect(existsSync(captureFile)).toBe(true);
    const captured = JSON.parse(readFileSync(captureFile, "utf8"));
    expect(captured.hasUnreferenced).toBe(false);
    expect(captured.envStr).not.toContain(SENTINEL);
    expect(captured.vaultCcVal).toBe("vault-cc-val-5944");
    expect(captured.nodeSecretCcVal).toBe("node-secret-cc-val-5944");
  });

  test("regression (#5944 review ①): codex copresence configEnv staging matches main and never bakes unreferenced secrets.env or vault-grants", async () => {
    if (process.platform !== "linux" || process.getuid === undefined) return;
    const root = mk();
    const homeDir = join(root, "home");
    const binDir = join(root, "bin");
    const nodeId = "node-5944-copres";
    const nodeDir = join(homeDir, ".anet", "nodes", nodeId);
    const codexHome = join(nodeDir, "codex-home");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    chmodSync(join(homeDir, ".anet"), 0o700);
    chmodSync(join(homeDir, ".anet", "nodes"), 0o700);
    chmodSync(nodeDir, 0o700);
    mkdirSync(binDir, { recursive: true, mode: 0o755 });

    // Local stub hub answering /health so ensureLocalHubRunning returns immediately.
    const stubHub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }),
    });

    // Safe non-world-writable paired agent-node stub under /run/user/<uid>.
    const userRoot = `/run/user/${process.getuid()}`;
    mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    chmodSync(userRoot, 0o700);
    const pkgBase = mkdtempSync(join(userRoot, "anet-5944-copres-pkg-"));
    try {
      const pkgDir = join(pkgBase, "node_modules", "@sleep2agi", "agent-node");
      const pkgDist = join(pkgDir, "dist");
      mkdirSync(pkgDist, { recursive: true, mode: 0o755 });
      const pkgEntry = join(pkgDist, "cli.js");
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@sleep2agi/agent-node",
          version: PAIRED_AGENT_NODE_VERSION,
          publishConfig: { tag: "preview" },
          bin: { "agent-node": "dist/cli.js" },
        }),
        { mode: 0o644 },
      );
      writeFileSync(
        pkgEntry,
        `#!/usr/bin/env node\nconsole.log("--runtime claude-agent-sdk | codex-sdk | codex-app-server");\n`,
        { mode: 0o755 },
      );

      writeFileSync(
        join(nodeDir, "config.json"),
        JSON.stringify({
          id: nodeId,
          node_id: "node_5944_copres",
          network_id: "net_5944_copres",
          alias: nodeId,
          runtime: "codex-app-server",
          channels: [],
          flags: {},
          hub: `http://127.0.0.1:${stubHub.port}`,
          token: "ntok_5944_copres_placeholder",
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(codexHome, "auth.json"),
        JSON.stringify({ OPENAI_API_KEY: "sk-dummy-login-5944" }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(nodeDir, "vault-grants.json"),
        JSON.stringify({
          schema: 1,
          node_id: "node_5944_copres",
          network_id: "net_5944_copres",
          grants: {
            VAULT_COPRES_KEY: { grant_id: "g_cp", vault_key: "VAULT_COPRES_KEY", version: 1, value: "vault-copres-val-5944" },
          },
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(nodeDir, "node-secrets.json"),
        JSON.stringify({
          schema: 1,
          node_id: "node_5944_copres",
          network_id: "net_5944_copres",
          revision: 1,
          values: { DEMO_NODE_SECRET_COPRES_KEY: "node-secret-copres-val-5944" },
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(nodeDir, "secrets.env"),
        `UNREFERENCED_SECRETS_ENV_KEY="${SENTINEL}"\n`,
        { mode: 0o600 },
      );
      chmodSync(join(nodeDir, "config.json"), 0o600);
      chmodSync(join(nodeDir, "vault-grants.json"), 0o600);
      chmodSync(join(nodeDir, "node-secrets.json"), 0o600);
      chmodSync(join(nodeDir, "secrets.env"), 0o600);

      writeFileSync(
        join(binDir, "codex"),
        `#!/bin/sh\necho "codex-cli 0.200.0"\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(binDir, "bunx"),
        `#!/bin/sh\nexit 0\n`,
        { mode: 0o755 },
      );
      const stagedCapture = join(root, "copresence-staged.env");
      writeFileSync(
        join(binDir, "tmux"),
        `#!/usr/bin/env bun
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args.includes("-V")) {
  console.log("tmux 3.4");
  process.exit(0);
}
if (args.includes("has-session")) {
  process.exit(1);
}
if (args.includes("new-session")) {
  const staged = join(${JSON.stringify(codexHome)}, ".anet-copresence.env");
  if (existsSync(staged)) copyFileSync(staged, ${JSON.stringify(stagedCapture)});
  process.exit(1);
}
process.exit(0);
`,
        { mode: 0o755 },
      );

      const proc = Bun.spawn(
        [process.execPath, cliPath, "node", "start", nodeId, "--copresence", "--no-inherit-codex-home"],
        {
          cwd: homeDir,
          env: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOME: homeDir,
            ANET_AGENT_NODE_BIN: pkgEntry,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await proc.exited;

      expect(existsSync(stagedCapture)).toBe(true);
      const stagedEnvText = readFileSync(stagedCapture, "utf8");
      expect(stagedEnvText).toContain("export DEMO_NODE_SECRET_COPRES_KEY='node-secret-copres-val-5944'");
      expect(stagedEnvText).not.toContain("VAULT_COPRES_KEY");
      expect(stagedEnvText).not.toContain("vault-copres-val-5944");
      expect(stagedEnvText).not.toContain("UNREFERENCED_SECRETS_ENV_KEY");
      expect(stagedEnvText).not.toContain(SENTINEL);
    } finally {
      stubHub.stop(true);
      rmSync(pkgBase, { recursive: true, force: true });
    }
  });

  test("real `anet node start` process: delegates 0600 secrets.env with zero secret leak in childEnv/argv/logs, and refuses 0644/symlink with human-readable next step", () => {
    const runRealStart = (mode: "valid_0600" | "bad_0644" | "symlink") => {
      const root = mk();
      const homeDir = join(root, "home");
      const binDir = join(root, "bin");
      const nodeId = "node-5944-real";
      const nodeDir = join(homeDir, ".anet", "nodes", nodeId);
      mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
      mkdirSync(binDir, { recursive: true, mode: 0o755 });

      writeFileSync(
        join(nodeDir, "config.json"),
        JSON.stringify({
          node_id: "node_5944_real",
          node_name: nodeId,
          alias: nodeId,
          runtime: "claude-agent-sdk",
          hub: "http://127.0.0.1:9",
          token: "ntok_5944_placeholder",
          env: {
            DEMO_5944_KEY: { _envRef: "DEMO_5944_KEY" },
            DEMO_5944_ALIAS: { _envRef: "DEMO_5944_KEY" },
          },
        }),
        { mode: 0o600 },
      );

      const secretsPath = join(nodeDir, "secrets.env");
      if (mode === "symlink") {
        const target = join(root, "outside.env");
        writeFileSync(target, `DEMO_5944_KEY="${SENTINEL}"\n`, { mode: 0o600 });
        symlinkSync(target, secretsPath);
      } else {
        writeFileSync(secretsPath, `DEMO_5944_KEY="${SENTINEL}"\n`, { mode: 0o600 });
        if (mode === "bad_0644") chmodSync(secretsPath, 0o644);
      }

      const captureFile = join(root, "child-capture.json");
      const fakeAgentNode = join(binDir, "agent-node");
      writeFileSync(
        fakeAgentNode,
        `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
if (process.argv.includes("--version") || process.argv.includes("--help")) {
  console.log("9.9.9");
  process.exit(0);
}
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv: process.argv,
  envStr: JSON.stringify(process.env),
  hasKey: Object.prototype.hasOwnProperty.call(process.env, "DEMO_5944_KEY"),
  hasAlias: Object.prototype.hasOwnProperty.call(process.env, "DEMO_5944_ALIAS"),
}));
process.exit(0);
`,
        { mode: 0o755 },
      );

      const res = spawnSync(process.execPath, [cliPath, "node", "start", nodeId], {
        cwd: homeDir,
        env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: homeDir },
        encoding: "utf8",
        timeout: 15_000,
      });
      const captured = existsSync(captureFile) ? JSON.parse(readFileSync(captureFile, "utf8")) : null;
      return {
        status: res.status,
        out: `${res.stdout || ""}\n${res.stderr || ""}`,
        captured,
        secretsPath,
      };
    };

    // Valid 0600 secrets.env → exit 0, delegated (not injected into childEnv), zero secret leak
    const ok = runRealStart("valid_0600");
    expect(ok.status).toBe(0);
    expect(ok.captured).not.toBeNull();
    expect(ok.captured.hasKey).toBe(false);
    expect(ok.captured.hasAlias).toBe(false);
    expect(ok.captured.envStr).not.toContain(SENTINEL);
    expect(ok.captured.argv.join(" ")).not.toContain(SENTINEL);
    expect(ok.out).not.toContain(SENTINEL);

    // Unsafe 0644 secrets.env → refused before spawning child, human-readable chmod 600 hint, zero leak
    const badMode = runRealStart("bad_0644");
    expect(badMode.status).not.toBe(0);
    expect(badMode.captured).toBeNull();
    expect(badMode.out).toContain("0644");
    expect(badMode.out).toContain(`chmod 600 ${badMode.secretsPath}`);
    expect(badMode.out).not.toContain(SENTINEL);

    // Symlink secrets.env → refused before spawning child, human-readable hint, zero leak
    const badLink = runRealStart("symlink");
    expect(badLink.status).not.toBe(0);
    expect(badLink.captured).toBeNull();
    expect(badLink.out).toContain("symlink");
    expect(badLink.out).toContain(`rm ${badLink.secretsPath}`);
    expect(badLink.out).not.toContain(SENTINEL);
  });
});
