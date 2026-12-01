import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function executables(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(item => {
    const path = join(root, item.name);
    return item.isDirectory() ? executables(path) : item.isFile() && /\.exe$/i.test(item.name) ? [path] : [];
  });
}

export async function isolateForkClient(input: {
  root: string; node: string; binaries: string[]; env: NodeJS.ProcessEnv; model: number; hub: number;
  log: (event: string) => void;
}) {
  const { root, node, binaries, env, model, hub, log } = input;
  assert(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted", "hosted runner only");
  assert(model !== hub && model !== 9200 && hub !== 9200);
  let profile: string | undefined;
  const command = (args: string[]) => profile
    ? { file: "/usr/bin/sandbox-exec", args: ["-D", `FORK_SCRATCH=${root}`, "-f", profile, node, ...args] }
    : { file: node, args };
  // Yield to the smoke process: its Hub and model handler serve these probes.
  const probe = async (host: string, port: number, http: boolean) => {
    const { file, args } = command(["-e", `
      const [host, port, http] = process.argv.slice(1);
      const ok = () => { console.log('CONNECTED'); process.exit(0); };
      const blocked = () => { console.log('UNREACHABLE'); process.exit(0); };
      if (http === 'true') {
        fetch('http://' + host + ':' + port + '/fixture-health', {signal: AbortSignal.timeout(4000)})
          .then(r => r.status === 200 ? ok() : blocked(), blocked);
      } else {
        const socket = require('node:net').connect({host, port: Number(port)});
        socket.setTimeout(4000, blocked).once('error', blocked).once('connect', ok);
      }`, host, String(port), String(http)]);
    return (await exec(file, args, { env, encoding: "utf8", timeout: 8000, windowsHide: true })).stdout.trim();
  };
  const external = "1.1.1.1";
  assert.equal(await probe(external, 443, false), "CONNECTED", "external positive control");
  log("network: external TCP reachable before isolation");
  if (process.platform === "win32") {
    const netsh = join(env.SystemRoot!, "System32", "netsh.exe");
    // Scope rules to copied test executables so the Actions agent can upload artifacts.
    const id = randomUUID();
    const addressSets = [
      ["IPv4", "0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255"],
      ["IPv6", "::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"],
    ];
    for (const [index, program] of [...new Set([node, ...binaries])].entries()) {
      for (const [family, addresses] of addressSets) {
        try {
          await exec(netsh, ["advfirewall", "firewall", "add", "rule", `name=anet-fork-ci-${id}-${index}-${family}`,
            "dir=out", "action=block", "enable=yes", "profile=any", `program=${program}`, `remoteip=${addresses}`],
          { env, timeout: 10000, windowsHide: true });
        } catch (error) {
          const status = (error as { code?: unknown } | null)?.code;
          log(`network: netsh rule install failed (${family}, executable index ${index}, exit=${typeof status === "number" ? status : "none"})`);
          throw Error("native Fork firewall setup failed");
        }
      }
    }
  } else {
    assert.equal(process.platform, "darwin");
    const seatbelt = join(root, "fork-client.sb");
    // The Loops MCP server binds an ephemeral IPv4 loopback port. Keep
    // socket creation available, but limit TCP networking to loopback.
    writeFileSync(seatbelt, `(version 1)\n(allow default)\n` +
      `(deny network-outbound network-bind network-inbound)\n` +
      `(allow network-outbound (remote ip "localhost:*"))\n` +
      `(allow network-bind network-inbound (local ip "localhost:*"))\n` +
      `(allow network-bind network-inbound (local unix-socket (subpath (param "FORK_SCRATCH"))))\n` +
      `(allow network-outbound (remote unix-socket (subpath (param "FORK_SCRATCH"))))\n` +
      `(deny network-outbound (remote ip "localhost:9200"))\n` +
      `(deny network-bind network-inbound (local ip "localhost:9200"))\n` +
      `(deny process-exec (literal "/usr/bin/security"))\n` +
      `(allow process-exec* (literal "/bin/ps") (with no-sandbox))\n` +
      `(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))\n`);
    await exec("/usr/bin/sandbox-exec", ["-D", `FORK_SCRATCH=${root}`, "-f", seatbelt, "/usr/bin/true"], { env, timeout: 5000 });
    profile = seatbelt;
  }
  assert.equal(await probe(external, 443, false), "UNREACHABLE", "external negative control");
  log("network: external TCP blocked after isolation");
  assert.equal(await probe("127.0.0.1", model, true), "CONNECTED", "loopback model positive control");
  log("network: loopback model HTTP 200 after isolation");
  assert.equal(await probe("127.0.0.1", hub, false), "CONNECTED", "loopback Hub positive control");
  log("network: loopback Hub TCP reachable after isolation");
  if (profile) {
    const outside = mkdtempSync(join(dirname(root), "uds-"));
    try {
      const args = ["-e", `
        const server = require('node:net').createServer();
        server.once('error', e => console.log(['EPERM', 'EACCES'].includes(e.code) ? 'DENIED' : 'OTHER'));
        server.listen(process.argv[1], () => server.close(() => console.log('BOUND')));
      `, join(outside, "s")];
      const opts = { env, encoding: "utf8" as const, timeout: 5000 };
      assert.equal((await exec(node, args, opts)).stdout.trim(), "BOUND", "outside scratch UDS control");
      const sandbox = command(args);
      assert.equal((await exec(sandbox.file, sandbox.args, opts)).stdout.trim(), "DENIED", "outside scratch UDS must be denied");
      log("network: outside scratch UDS bind denied after successful control");
    } finally { rmdirSync(outside); }
    const { file, args } = command(["-e", `
      const server = require('node:http').createServer((_, res) => res.end('loopback'));
      server.once('error', () => process.exit(1));
      server.listen(0, '127.0.0.1', async () => {
        try {
          const port = server.address().port;
          if (port === 9200) process.exit(1);
          const response = await fetch('http://127.0.0.1:' + port, {signal: AbortSignal.timeout(4000)});
          if (!response.ok || await response.text() !== 'loopback') process.exit(1);
          console.log('CONNECTED');
        } catch { process.exit(1); }
        finally { server.close(); }
      });`]);
    assert.equal((await exec(file, args, { env, encoding: "utf8", timeout: 8000 })).stdout.trim(),
      "CONNECTED", "sandboxed ephemeral loopback HTTP positive control");
    log("network: sandboxed ephemeral loopback listener and HTTP client passed");
  }
  return command;
}
