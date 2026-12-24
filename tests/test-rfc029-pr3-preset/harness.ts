import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  findOpencodePreset, prepareOpencodeNodeForProfileWrite, readPresetKeyFromEnv,
  writeOpencodeAuthJson, writeOpencodeConfigJson,
} from "../../agent-network/src/opencode-preset";
import { checkFeishuToolDeny, READ_PATH_DENY } from "../../agent-node/src/feishu-tool-deny";

class AssertionFailure extends Error {}
function check(label: string, ok: boolean): asserts ok {
  if (!ok) throw new AssertionFailure(label);
  console.log("PASS " + label);
}

function privatePath(path: string, directory = false) {
  const st = lstatSync(path);
  return st.uid === process.getuid!() && (directory
    ? st.isDirectory() && (st.mode & 0o7777) === 0o700
    : st.isFile() && st.nlink === 1 && (st.mode & 0o7777) === 0o600);
}

function upgrade(version: string) {
  const cli = join(import.meta.dir, "../../agent-network/bin/cli.ts");
  const result = spawnSync(process.execPath, ["--no-install", cli, "opencode", "upgrade-pin", version], {
    encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PATH: "/opt/mock-bin:" + process.env.PATH },
  });
  if (result.error || result.signal) throw new Error("CLI did not finish");
  return result;
}

function run() {
  const preset = findOpencodePreset("anthropic");
  if (!preset) throw new Error("Missing preset");
  const fixture = randomUUID();
  const key = readPresetKeyFromEnv(preset, { ANTHROPIC_API_KEY: fixture });
  check("S2 synthetic input resolved", key === fixture);
  const node = prepareOpencodeNodeForProfileWrite(join(process.cwd(), ".anet/nodes/preset"));
  const auth = writeOpencodeAuthJson(node, preset, key);
  check("S2 auth.json exists", auth === join(node, ".local/share/opencode/auth.json") && existsSync(auth));
  check("S2 owner-only auth.json 0600", privatePath(auth));
  check("S2 exact auth payload", isDeepStrictEqual(JSON.parse(readFileSync(auth, "utf8")),
    { anthropic: { type: "api", key: fixture } }));

  const config = writeOpencodeConfigJson(node, preset);
  check("S2 owner-only opencode.json 0600", config === join(node, ".config/opencode/opencode.json") && privatePath(config));
  check("S2 private directories 0700", [node, dirname(auth), dirname(config)].every(p => privatePath(p, true)));
  const text = readFileSync(config, "utf8");
  const cfg = JSON.parse(text);
  check("S2 preset identity without credentials", !text.includes(fixture) &&
    isDeepStrictEqual(cfg.provider, { anthropic: { options: {} } }));
  const tools = ["bash", "read", "glob", "grep", "edit", "write", "list", "task", "skill", "webfetch", "websearch", "question"];
  check("S2 tools disabled", tools.every(t => cfg.tools?.[t] === false));
  check("S2 default permissions denied", [...tools, "*", "external_directory", "doom_loop"].every(t => cfg.permission?.[t] === "deny"));
  check("S2 no plugins or MCP servers", isDeepStrictEqual(cfg.plugin, []) && isDeepStrictEqual(cfg.mcp, {}));

  // A comment can satisfy a source grep. Also test the actual exported rules and decisions.
  const source = readFileSync(join(import.meta.dir, "../../agent-node/src/feishu-tool-deny.ts"), "utf8");
  check("S3 auth deny rule present", source.includes("opencode/auth.json") &&
    READ_PATH_DENY.some(r => r.source === /\/\.local\/share\/opencode\/auth\.json$/.source));
  // Glob independently blocks any .anet subtree. Cover the standard HOME path too,
  // so losing auth-specific pattern matching cannot be masked by that broader rule.
  const home = process.env.HOME!;
  const paths = [auth, join(home, ".local/share/opencode/auth.json")];
  check("S3 Read blocks auth.json", paths.every(file_path => checkFeishuToolDeny("Read", { file_path }).deny === true));
  check("S3 Glob blocks auth.json", paths.every(pattern => checkFeishuToolDeny("Glob", { pattern }).deny === true));
  const notes = join(home, "notes.md");
  check("S3 ordinary file allowed", checkFeishuToolDeny("Read", { file_path: notes }).deny === false &&
    checkFeishuToolDeny("Glob", { pattern: notes }).deny === false);

  const marker = join(home, "npm-called");
  const pin = join(home, ".anet/opencode-pin.json");
  mkdirSync(dirname(pin), { recursive: true });
  const refused = upgrade("99.99.99");
  check("S4 no npm for unvetted version", !existsSync(marker));
  check("S4 pin not created", !existsSync(pin));
  check("S4 unvetted exit 1", refused.status === 1);
  check("S4 vetted-only diagnostic", refused.stderr.includes("Refusing opencode-ai@99.99.99: this preview is vetted only for opencode-ai@1.18.34."));

  // Positive control for the sentinel. The approved version must reach the failing shim.
  const saved = JSON.stringify({ version: "1.18.34", smokePassedAt: "2026-01-01T00:00:00.000Z" });
  writeFileSync(pin, saved, { mode: 0o600 });
  const vetted = upgrade("1.18.34");
  check("S4 vetted version reaches npm once", existsSync(marker) &&
    readFileSync(marker, "utf8") === "install\n-g\nopencode-ai@1.18.34\n");
  check("S4 install failure reported", vetted.status === 1 && vetted.stderr.includes("npm install failed. Refusing to update the pin."));
  check("S4 failed install preserves pin", readFileSync(pin, "utf8") === saved);

  check("S5 denylist counts", (source.match(/^  \/[^/]/gm)?.length ?? 0) >= 9 && READ_PATH_DENY.length >= 9);
  // Inputs to the decision function only. Do not open any of these files.
  const protectedPaths = ["/work/.anet/config.json", "/root/.claude/log", "/home/test/.claude/log",
    "/work/.env", "/home/test/.ssh/key", "/root/.ssh/key", "/etc/shadow", "/etc/passwd", "/proc/self/environ"];
  check("S5 existing read denials", protectedPaths.every(file_path => checkFeishuToolDeny("Read", { file_path }).deny === true));
}

try {
  run();
} catch (err) {
  // Only a named assertion can count as a kill. Never dump fixture data.
  const expected = err instanceof AssertionFailure;
  console.error(expected ? "FAIL: " + err.message : "ERROR: unexpected preset harness failure");
  process.exitCode = expected ? 1 : 2;
}
