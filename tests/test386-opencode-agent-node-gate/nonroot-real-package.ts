import { realpathSync, statSync } from "fs";
import {
  validateOpencodePackageBinary,
} from "/repo/agent-network/src/opencode-package-binary";
import {
  resolvePinnedOpencodeBinary,
} from "/repo/agent-node/src/runtime/opencode-acp/binary";

const expectedVersion = "1.18.34";
const home = process.env.HOME;
if (!home) throw new Error("missing test package home");
const project = `${home}/project`;
const probeCwd = `${home}/probe`;
const requested = `${home}/prefix/node_modules/.bin/opencode`;

const owner = Number(process.env.TEST386_PROBE_UID);
if ((owner !== 1000 && owner !== 1001) ||
    process.getuid?.() !== owner || process.getgid?.() !== owner || process.umask() !== 0o002) {
  throw new Error(`expected umask 0002 and uid=gid=${owner}, got ${process.getuid?.()}:${process.getgid?.()}`);
}

const packageRoot = `${home}/prefix/node_modules/opencode-ai`;
const groupWritablePaths = [
  `${home}/prefix`,
  `${home}/prefix/node_modules`,
  packageRoot,
  `${packageRoot}/bin`,
  `${packageRoot}/package.json`,
  `${packageRoot}/bin/opencode.exe`,
].filter((path) => {
  const stat = statSync(path);
  if (stat.uid !== owner || stat.gid !== owner) throw new Error("wrong prefix ownership");
  return (stat.mode & 0o020) !== 0;
});
if (groupWritablePaths.length === 0) {
  throw new Error("fixture did not exercise the private uid=gid group-write policy");
}

const canonical = realpathSync(requested);
const networkBinary = validateOpencodePackageBinary(canonical, {
  expectedVersion,
  forbiddenRoots: [project],
});
if (networkBinary !== canonical) {
  throw new Error("network validator returned a different package entrypoint");
}

const agentNodeBinary = resolvePinnedOpencodeBinary({
  requestedBinary: networkBinary,
  expectedVersion,
  probeCwd,
  forbiddenRoots: [project],
  probeEnv: {
    HOME: home,
    PATH: `${home}/prefix/node_modules/.bin:/usr/local/bin:/usr/bin:/bin`,
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_CACHE_HOME: `${home}/.cache`,
    XDG_STATE_HOME: `${home}/.local/state`,
  },
});
if (agentNodeBinary !== canonical) {
  throw new Error("agent-node validator returned a different package entrypoint");
}

console.log(`PASS network validator: ${networkBinary}`);
console.log(`PASS agent-node validator + version probe: ${agentNodeBinary}`);
console.log(`PASS private uid=gid group-write paths: ${groupWritablePaths.length}`);
