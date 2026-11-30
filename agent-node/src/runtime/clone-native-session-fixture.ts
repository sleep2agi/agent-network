import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeTranscriptPath, handleCloneNodeDoorbell } from "./clone-node.js";
import { _resetAnetBinAbsForTest } from "./create-node-daemon.js";

export async function checkNativeForkSession(root: string, canonical: string, registered: string,
  archive: "canonical" | "registered", policy: "share_source" | "new_empty") {
  const home = join(root, "home");
  const daemon = join(root, "daemon");
  const session = "11111111-2222-4333-8444-555555555555";
  const sourceId = "node_native_archive_fixture";
  const transcript = '{"type":"user","marker":"native archive fixture"}\n';
  const seed = (path: string, body: string, mode = 0o600) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { mode });
  };
  seed(join(canonical, ".anet", "nodes", "source", "config.json"), JSON.stringify({
    node_id: sourceId, alias: "source", runtime: "claude-agent-sdk", session,
  }));
  seed(join(daemon, ".anet", "child-workdirs.json"), JSON.stringify({ source: registered }));
  const from = claudeTranscriptPath(home, archive === "canonical" ? canonical : registered, session);
  const canonicalArchive = claudeTranscriptPath(home, canonical, session);
  const legacyArchive = claudeTranscriptPath(home, registered, session);
  assert.notEqual(legacyArchive, canonicalArchive);
  seed(from, transcript);
  assert.equal(existsSync(from === legacyArchive ? canonicalArchive : legacyArchive), false);
  const before = lstatSync(from, { bigint: true });
  const bin = join(home, "bin", "anet.cjs");
  seed(join(home, "package.json"), JSON.stringify({ name: "@sleep2agi/agent-network", bin: { anet: "bin/anet.cjs" } }));
  seed(bin, "#!/usr/bin/env node\n// anet 的 bin 入口垫片\n// PARSE_FLOOR\n", 0o700);
  const pin = join(home, "path.conf");
  seed(pin, `ANET_BIN_ABS=${bin}\n`);
  const overrides = { HOME: home, USERPROFILE: home, ANET_DAEMON_PATH_CONF: pin,
    ANET_BIN_ABS: undefined, ANET_DAEMON_STRICT_ROOT_BIN: undefined };
  const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  const setEnv = (env: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  setEnv(overrides);
  _resetAnetBinAbsForTest();
  const acks: Record<string, unknown>[] = [];
  const launches: { cwd: string; observed: string }[] = [];
  const requestId = "cr_native_archive_fixture";
  try {
    await handleCloneNodeDoorbell({ request_id: requestId }, {
      workDir: daemon, hubUrl: "http://127.0.0.1:9", log: () => {}, warn: () => {},
      serializeEnvLocal: () => "", capabilityCheckMs: 0,
      callCommHub: async (tool, args) => {
        if (tool === "ack_create_request") { acks.push(args); return { ok: true }; }
        assert.equal(tool, "get_create_request");
        return { ok: true, child_token: "ntok_child_fixture", node_spec: { name: "forked" }, clone: {
          source_alias: "source", source_node_id: sourceId, workdir_policy: policy, copy_session: true,
        } };
      },
      // Run only a local Node cwd probe; never execute the pinned CLI or contact a Hub.
      spawnChild: (_bin, _args, opts) => {
        const observed = execFileSync("node", ["-p", "process.cwd()"], { cwd: opts.cwd, encoding: "utf8", timeout: 5000,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home } }).trimEnd();
        launches.push({ cwd: opts.cwd, observed });
        return { pid: process.pid, unref() {} } as ReturnType<NonNullable<Parameters<typeof handleCloneNodeDoorbell>[1]["spawnChild"]>>;
      },
    });
    assert.deepEqual(acks, [{ request_id: requestId, status: "started", child_pid: process.pid }]);
    assert.equal(launches.length, 1);
    const { cwd, observed } = launches[0];
    assert.equal(observed, cwd);
    if (policy === "share_source") assert.equal(cwd, canonical);
    else { assert.notEqual(cwd, canonical); assert.equal(dirname(cwd), dirname(canonical)); }
    const target = claudeTranscriptPath(home, observed, session);
    assert.equal(readFileSync(target, "utf8"), transcript);
    const dest = lstatSync(target, { bigint: true });
    if (from === target) assert.deepEqual([dest.dev, dest.ino], [before.dev, before.ino]);
    else assert.notDeepEqual([dest.dev, dest.ino], [before.dev, before.ino]);
    const after = lstatSync(from, { bigint: true });
    assert.deepEqual([after.dev, after.ino, after.mtimeNs, after.ctimeNs], [before.dev, before.ino, before.mtimeNs, before.ctimeNs]);
    assert.equal(readFileSync(from, "utf8"), transcript);
  } finally {
    setEnv(saved);
    _resetAnetBinAbsForTest();
  }
}
