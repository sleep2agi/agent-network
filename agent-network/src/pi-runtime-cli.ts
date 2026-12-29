// Pi Coding Agent (`@mariozechner/pi-coding-agent` / `pi-cli`) CLI helpers for
// `anet doctor`, `anet node create`, `anet node start`, and `anet init` / `setup`.
import { execFileSync } from "node:child_process";
import type { RuntimeName } from "./normalize-runtime";

export const PI_CLI_INSTALL_CMD = "npm i -g @mariozechner/pi-coding-agent";

export const AGENT_NODE_LAUNCH_RUNTIMES: ReadonlySet<RuntimeName> = new Set<RuntimeName>([
  "codex-sdk",
  "codex-app-server",
  "claude-agent-sdk",
  "grok-build-acp",
  "grok-build-cli",
  "opencode-cli",
  "antigravity-acp",
  "pi-cli",
]);

export function isAgentNodeLaunchRuntime(runtime: RuntimeName): boolean {
  return AGENT_NODE_LAUNCH_RUNTIMES.has(runtime);
}

export function piCliBinary(env: Record<string, string | undefined> = process.env): string {
  return env.PI_BIN?.trim() || "pi";
}

export function parsePiCliVersion(output: string): string | null {
  const m = /(?:^|[^0-9A-Za-z._-])v?(\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?)/.exec(output);
  return m ? m[1]!.slice(0, 64) : null;
}

export interface PiDoctorProbeResult {
  installed: boolean;
  bin: string;
  version: string | null;
  detail: string;
}

export interface ProbePiCliDeps {
  env?: Record<string, string | undefined>;
  execVersion?: (bin: string) => string;
}

export function probePiCli(deps: ProbePiCliDeps = {}): PiDoctorProbeResult {
  const bin = piCliBinary(deps.env ?? process.env);
  const runVersion = deps.execVersion
    ?? ((cmd: string) =>
      String(execFileSync(cmd, ["--version"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 })));

  try {
    const raw = runVersion(bin);
    const version = parsePiCliVersion(raw);
    return {
      installed: true,
      bin,
      version,
      detail: version ? `v${version}` : raw.trim().split(/\r?\n/)[0]?.trim() || "installed",
    };
  } catch {
    return {
      installed: false,
      bin,
      version: null,
      detail: `not found (needed for pi-cli runtime; install: ${PI_CLI_INSTALL_CMD})`,
    };
  }
}

export function piMissingCliWarningLines(bin = piCliBinary()): string[] {
  return [
    `[anet] Warning: ${bin} (Pi Coding Agent CLI) not found in PATH.`,
    `[anet] Install first: ${PI_CLI_INSTALL_CMD}`,
  ];
}
