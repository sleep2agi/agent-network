import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

function errorEvidence(text: string, hash: typeof createHash) {
  const patterns: [string, RegExp][] = [
    ["SEND_REQUEST", /send(?:ing)? (?:the )?request/i], ["BUILDER", /builder/i],
    ["DNS", /dns|name resolution|ENOTFOUND|EAI_AGAIN/i], ["CONNECT_REFUSED", /connection refused|ECONNREFUSED/i],
    ["EPERM", /operation not permitted|\bEPERM\b/i], ["TLS_CERT", /certificate|\bTLS\b|\bSSL\b/i],
    ["KEYCHAIN", /keychain|securityd|SecurityServer/i], ["PROXY", /proxy/i], ["TIMEOUT", /timed? ?out|ETIMEDOUT/i],
    ["AUTH_401", /\b401\b|unauthorized/i], ["MODEL_UNSUPPORTED", /model.{0,40}(?:unsupported|not supported|not found)|unsupported model/i],
    ["SANDBOX", /sandbox/i], ["WEBSOCKET", /websocket/i], ["RETRYING", /retry|reconnecting/i],
  ];
  const codes = patterns.filter(([, pattern]) => pattern.test(text)).map(([code]) => code);
  const os = /\bos error\s*[:=]?\s*(-?\d{1,10})\b/i.exec(text)?.[1] ?? "NONE";
  const http = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|status(?: code)?)\s*[:=]?\s*([1-5]\d\d)\b/i.exec(text)?.[1] ?? "NONE";
  return `codes=${codes.join(",") || "OTHER"}; os_error=${os}; http=${http}; length=${text.length}; sha256_8=${hash("sha256").update(text).digest("hex").slice(0, 8)}`;
}

export function codexEventError(event: { type?: string; message?: unknown; error?: { message?: unknown } }, hash: typeof createHash = createHash) {
  const text = event.type === "error" ? event.message : event.type === "turn.failed" ? event.error?.message : undefined;
  return typeof text === "string" ? errorEvidence(text, hash) : undefined;
}

const modelsProbe = `
const base = process.argv[1], port = process.argv[2];
const report = (host, portMatch, code) => console.log('host=' + host + '; port=' + portMatch + '; models=' + code);
async function main() {
  let url;
  try { url = new URL(base); } catch { report('MISMATCH', 'MISMATCH', 'OTHER'); return; }
  const host = ['127.0.0.1', 'localhost'].includes(url.hostname) ? 'MATCH' : 'MISMATCH';
  const portMatch = url.port === port && port !== '9200' ? 'MATCH' : 'MISMATCH';
  if (host !== 'MATCH' || portMatch !== 'MATCH' || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) {
    report(host, portMatch, 'OTHER'); return;
  }
  try {
    url.pathname = url.pathname.replace(/\\/$/, '') + '/models';
    const response = await fetch(url, {
      headers: {authorization: 'Bearer ' + (process.env.OPENAI_API_KEY || ''), 'x-anet-codex-models-probe': '1'},
      signal: AbortSignal.timeout(4000), redirect: 'error',
    });
    await response.body?.cancel();
    report(host, portMatch, response.ok ? 'OK' : response.status === 401 ? 'AUTH_401' : 'OTHER');
  } catch (e) {
    const codes = {ENOTFOUND:'DNS', EAI_AGAIN:'DNS', ECONNREFUSED:'CONNECT_REFUSED', EPERM:'EPERM', ETIMEDOUT:'TIMEOUT'};
    report(host, portMatch, e.name === 'TimeoutError' ? 'TIMEOUT' : codes[e.cause?.code] || 'OTHER');
  }
}
void main();`;

/** Instrument only the private CI copy of the pinned SDK, not the CLI binary or product. */
export function installCodexEvidence(privateAgentNode: string, evidence: string, modelPort: number) {
  const pkg = join(privateAgentNode, "node_modules", "@openai", "codex-sdk");
  assert.equal(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version, "0.133.0");
  const entry = join(pkg, "dist", "index.js");
  let code = readFileSync(entry, "utf8");
  const before = (anchor: string, insert: string) => {
    assert(code.includes(anchor) && code.indexOf(anchor) === code.lastIndexOf(anchor), "pinned SDK evidence anchor mismatch");
    code = code.replace(anchor, () => insert + "\n" + anchor);
  };
  before("        yield parsed;", `        if (["thread.started", "turn.started", "error", "turn.failed"].includes(parsed?.type)) __anetEvidence(parsed.type);
        const summary = __anetEventError(parsed ?? {}, __anetHash);
        if (summary) __anetEvidence("DIAG " + summary);`);
  before("    const child = spawn(this.executablePath, commandArgs, {", `    if (!__anetModelsProbed && env.COMMHUB_ALIAS === "src-codex-negative") {
      __anetModelsProbed = true;
      try {
        const base = args.baseUrl ?? env.OPENAI_BASE_URL ?? "";
        const line = await new Promise((resolve) => __anetExec(process.execPath,
          ["-e", ${JSON.stringify(modelsProbe)}, base, ${JSON.stringify(String(modelPort))}],
          {env, timeout: 5500, maxBuffer: 1024, killSignal: "SIGKILL"}, (error, stdout) => {
            resolve(error ? "host=MISMATCH; port=MISMATCH; models=OTHER" : stdout.trim());
          }));
        if (/^host=(?:MATCH|MISMATCH); port=(?:MATCH|MISMATCH); models=(?:OK|DNS|CONNECT_REFUSED|EPERM|TIMEOUT|AUTH_401|OTHER)$/.test(line)) __anetEvidence("MODELS " + line);
      } catch { __anetEvidence("MODELS host=MISMATCH; port=MISMATCH; models=OTHER"); }
    }`);
  before('    child.once("error", (err) => spawnError = err);', `    child.once("spawn", () => __anetEvidence("SPAWN " + child.pid));
    child.once("exit", () => __anetEvidence("EXIT " + child.pid));
    child.once("error", () => __anetEvidence("SPAWN_ERROR"));`);
  writeFileSync(evidence, "", { mode: 0o600, flag: "wx" });
  writeFileSync(entry, `import { appendFileSync as __anetAppend } from "node:fs";
import { execFile as __anetExec } from "node:child_process";
import { createHash as __anetHash } from "node:crypto";
let __anetModelsProbed = false;
const errorEvidence = ${errorEvidence.toString()};
const __anetEventError = ${codexEventError.toString()};
function __anetEvidence(line) { try { __anetAppend(${JSON.stringify(evidence)}, line + "\\n"); } catch {} }
${code}`);
}

export function codexSdkEvidence(file: string) {
  const events = new Set<string>();
  const diagnostics = new Set<string>();
  let models = "NOT_OBSERVED";
  const live = new Set<number>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (["thread.started", "turn.started", "error", "turn.failed"].includes(line)) events.add(line);
    if (/^DIAG codes=[A-Z0-9_,]+; os_error=(?:NONE|-?[0-9]{1,10}); http=(?:NONE|[1-5][0-9]{2}); length=[0-9]+; sha256_8=[a-f0-9]{8}$/.test(line)) diagnostics.add(line.slice(5));
    if (/^MODELS host=(?:MATCH|MISMATCH); port=(?:MATCH|MISMATCH); models=(?:OK|DNS|CONNECT_REFUSED|EPERM|TIMEOUT|AUTH_401|OTHER)$/.test(line)) models = line.slice(7);
    const pid = /^(SPAWN|EXIT) ([1-9][0-9]{0,8})$/.exec(line);
    if (pid?.[1] === "SPAWN") live.add(Number(pid[2]));
    if (pid?.[1] === "EXIT") live.delete(Number(pid[2]));
  }
  const alive = [...live].some(pid => {
    try { process.kill(pid, 0); return true; }
    catch { return false; }
  });
  return { summary: `sdk_events=${[...events].join(",") || "NONE"}; child_alive=${alive ? "YES" : "NO"}`, diagnostics, models };
}

export async function runCodexControls(input: {
  root: string; codex: string; key: string;
  sandbox: { file: string; args: string[] };
  model: (request: Request) => Promise<Response>; log: (line: string) => void;
}) {
  assert(process.platform === "darwin" && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted");
  const { file, args } = input.sandbox;
  const [flag, scratch, profileFlag, strictProfile] = args;
  assert(file === "/usr/bin/sandbox-exec" && flag === "-D" && scratch === `FORK_SCRATCH=${input.root}` &&
    profileFlag === "-f" && strictProfile === join(input.root, "fork-client.sb") && args.length === 5);
  const strict = readFileSync(strictProfile, "utf8");
  const machRule = '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))\n';
  assert(strict.split(machRule).length === 2 && strict.endsWith(machRule));
  for (const label of ["mach_lookup", "responses_http"] as const) {
    const home = mkdtempSync(join(input.root, "codex-control-"));
    const tally = { models: 0, responses: 0, other: 0 };
    const diagnostics = new Set<string>();
    let stop: (() => void) | undefined;
    try {
      // Separate ports prevent the still-live formal client from contaminating a control.
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        const path = new URL(request.url).pathname;
        tally[path === "/v1/models" ? "models" : path === "/v1/responses" ? "responses" : "other"]++;
        return input.model(request);
      } });
      stop = () => { void server.stop(true); };
      assert(server.port && server.port !== 9200);
      const base = `http://127.0.0.1:${server.port}/v1`;
      const codexHome = join(home, "codex");
      const tmp = join(home, "tmp");
      mkdirSync(codexHome, { mode: 0o700 });
      mkdirSync(tmp, { mode: 0o700 });
      // Use only the synthetic key; never discover or persist a real login.
      const env = { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
        XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C.UTF-8", OPENAI_BASE_URL: base, OPENAI_API_KEY: input.key };
      const config = ['cli_auth_credentials_store = "file"'];
      let profile = strictProfile;
      if (label === "mach_lookup") {
        profile = join(home, "diagnostic.sb");
        writeFileSync(profile, strict.slice(0, -machRule.length), { mode: 0o600 });
      } else {
        // Pinned rust-v0.133.0 model-provider-info: supports_websockets is a provider field.
        config.push('model_provider = "fixture_http"', '[model_providers.fixture_http]', 'name = "fixture_http"',
          `base_url = ${JSON.stringify(base)}`, 'env_key = "OPENAI_API_KEY"', 'wire_api = "responses"', 'supports_websockets = false');
      }
      writeFileSync(join(codexHome, "config.toml"), config.join("\n") + "\n", { mode: 0o600 });
      let stdout = "";
      try {
        ({ stdout } = await exec(file, [flag, scratch, profileFlag, profile, input.codex, "exec", "--experimental-json",
          "--skip-git-repo-check", "--model", "gpt-5.4", "Reply with one word. Do not use tools."],
        { cwd: home, env, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 }));
      } catch (error) {
        const failure = error as { stdout?: string; killed?: boolean; code?: unknown };
        stdout = typeof failure.stdout === "string" ? failure.stdout : "";
        diagnostics.add(errorEvidence(failure.killed ? "timeout" : "", createHash));
      }
      for (const line of stdout.split("\n")) {
        try {
          const summary = codexEventError(JSON.parse(line) ?? {});
          if (summary) diagnostics.add(summary);
        } catch { /* discard non-event output */ }
      }
    } catch {
      diagnostics.add(errorEvidence("", createHash));
    } finally {
      stop?.();
      input.log(`codex-control ${label}: models=${tally.models}; responses=${tally.responses}; other=${tally.other}`);
      for (const summary of diagnostics) input.log(`codex-control ${label}: ${summary}`);
      rmSync(home, { recursive: true, force: true });
    }
  }
}
