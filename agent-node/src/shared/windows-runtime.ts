/** Keep in parity with agent-network/src/windows-runtime.ts (independent npm packages). */
export const WINDOWS_DEFAULT_RUNTIMES: readonly string[] = ["claude-agent-sdk"];

/** ACP stdio runtimes that do not need PTY/tmux; gated by ANET_ALLOW_ACP_WINDOWS=1. */
export const WINDOWS_ACP_OPT_IN_RUNTIMES: readonly string[] = ["antigravity-acp"];

export function windowsRuntimeSupported(
  runtime: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "win32") return true;
  if (WINDOWS_DEFAULT_RUNTIMES.includes(runtime)) return true;
  return env.ANET_ALLOW_ACP_WINDOWS === "1" && (WINDOWS_ACP_OPT_IN_RUNTIMES.includes(runtime));
}

/**
 * #3812 — native Windows runs an OpenCode node in exactly one shape: OpenCode V2, as a client of
 * an OpenCode Server that is already running on the machine. A node that owns its server, and
 * OpenCode V1, launch `opencode` themselves through a POSIX-only path and stay refused.
 */
export function windowsOpencodeSharedNode(profile: {
  runtime?: unknown; opencodeGeneration?: unknown;
  opencodeSharedServerUrl?: unknown; opencodeSharedServerPasswordFile?: unknown;
} | null | undefined): boolean {
  return !!profile && profile.runtime === "opencode-cli" && profile.opencodeGeneration === "v2"
    && typeof profile.opencodeSharedServerUrl === "string" && !!profile.opencodeSharedServerUrl
    && typeof profile.opencodeSharedServerPasswordFile === "string" && !!profile.opencodeSharedServerPasswordFile;
}

/**
 * Parity helper mirroring agent-network/src/windows-runtime.ts: native Windows CLI supports
 * Codex co-presence (`codex-app-server` + `codexCopresence: true`) via managed processes without tmux.
 */
export function windowsCodexCopresenceNode(
  profile: { runtime?: unknown; codexCopresence?: unknown } | null | undefined,
  copresenceFlag = false,
): boolean {
  return !!profile && profile.runtime === "codex-app-server" && (profile.codexCopresence === true || copresenceFlag);
}

/**
 * #6238 — Structured native Windows runtime boundary classification for host_supervisor daemons.
 * Preserves the strict `windowsRuntimeSupported` allowlist while surfacing accurate in-place
 * explanations and working entry paths (never contains host paths or credentials).
 */
export type WindowsDaemonRuntimeSupportKind =
  | "daemon_supported"
  | "cli_only"
  | "cli_shared_v2_only"
  | "opt_in_disabled"
  | "unsupported";

export interface WindowsRuntimeBoundary {
  readonly runtime: string;
  readonly kind: WindowsDaemonRuntimeSupportKind;
  /** Whether the Windows host_supervisor daemon admits `create_node` for this runtime. */
  readonly daemon_create_supported: boolean;
  /** Whether a direct native-Windows CLI path exists outside the daemon wizard. */
  readonly cli_path_available: boolean;
  /** User-facing explanation and working entry path (safe generic placeholders only). */
  readonly reason: string;
  /** Optional safe CLI / env hint (generic placeholders only). */
  readonly entry_hint?: string;
}

export const WINDOWS_KNOWN_RUNTIMES: readonly string[] = [
  "claude-agent-sdk",
  "codex-app-server",
  "codex-sdk",
  "opencode-cli",
  "claude-code-cli",
  "grok-build-acp",
  "grok-build-cli",
  "antigravity-acp",
];

export function describeWindowsRuntimeBoundary(
  runtime: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { hasSharedOpenCodeRegistry?: boolean },
): WindowsRuntimeBoundary {
  if (runtime === "claude-agent-sdk") {
    return {
      runtime,
      kind: "daemon_supported",
      daemon_create_supported: true,
      cli_path_available: true,
      reason: "原生 Windows 本机向导与命令行默认支持 Claude Agent SDK。",
    };
  }
  if (runtime === "antigravity-acp") {
    if (windowsRuntimeSupported(runtime, "win32", env)) {
      return {
        runtime,
        kind: "daemon_supported",
        daemon_create_supported: true,
        cli_path_available: true,
        reason: "已启用 ANET_ALLOW_ACP_WINDOWS=1，原生 Windows 允许创建 Antigravity（ACP）节点。",
      };
    }
    return {
      runtime,
      kind: "opt_in_disabled",
      daemon_create_supported: false,
      cli_path_available: false,
      reason: "原生 Windows 默认不启用 Antigravity（ACP）；如需试用请在 daemon 环境设置 ANET_ALLOW_ACP_WINDOWS=1，或改选 WSL / Linux / macOS 服务器入口。",
      entry_hint: "ANET_ALLOW_ACP_WINDOWS=1",
    };
  }
  if (runtime === "codex-app-server") {
    return {
      runtime,
      kind: "cli_only",
      daemon_create_supported: false,
      cli_path_available: true,
      reason: "原生 Windows 暂不支持经本机向导（host_supervisor）直接创建 Codex（TUI 共存）节点；可用命令行在本机走 Codex 共存入口（需先完成 codex 登录），或改选 WSL / Linux / macOS 服务器。",
      entry_hint: "anet node create <name> --runtime codex-app-server --copresence && anet node start <name>",
    };
  }
  if (runtime === "codex-sdk") {
    return {
      runtime,
      kind: "unsupported",
      daemon_create_supported: false,
      cli_path_available: false,
      reason: "原生 Windows 不支持无头 Codex SDK；如需在本机使用 Codex 请走命令行共存入口（codex-app-server），或改用 Claude Agent SDK / WSL / Linux / macOS 服务器。",
      entry_hint: "anet node create <name> --runtime codex-app-server --copresence && anet node start <name>",
    };
  }
  if (runtime === "opencode-cli") {
    const hasRegistry = opts?.hasSharedOpenCodeRegistry === true;
    return {
      runtime,
      kind: "cli_shared_v2_only",
      daemon_create_supported: false,
      cli_path_available: true,
      reason: hasRegistry
        ? "原生 Windows 暂不支持经本机向导直接创建 OpenCode 节点（OpenCode V1 与节点自建 Server 均不支持）；检测到本机已有 %USERPROFILE%\\.anet\\opencode-shared-server.json，请经命令行以共享 OpenCode V2 客户端方式接入（保留显式工具授权与私有权限校验），或改选 WSL / Linux / macOS 服务器。"
        : "原生 Windows 仅支持接入本机已运行的共享 OpenCode V2 Server（不支持 OpenCode V1 或节点自建 Server，且暂不支持经本机向导直接创建）；请先启动 OpenCode V2 Server 并登记到 %USERPROFILE%\\.anet\\opencode-shared-server.json 后经命令行接入（保留显式工具授权与私有权限校验），或改选 WSL / Linux / macOS 服务器。",
      entry_hint: "%USERPROFILE%\\.anet\\opencode-shared-server.json",
    };
  }
  if (runtime === "claude-code-cli") {
    return {
      runtime,
      kind: "unsupported",
      daemon_create_supported: false,
      cli_path_available: false,
      reason: "原生 Windows 不支持 Claude Code（TUI 共存，依赖 POSIX PTY/tmux）；本机请改用 Claude Agent SDK，或改选 WSL / Linux / macOS 服务器。",
    };
  }
  if (runtime === "grok-build-acp" || runtime === "grok-build-cli") {
    return {
      runtime,
      kind: "unsupported",
      daemon_create_supported: false,
      cli_path_available: false,
      reason: "原生 Windows 暂不支持 Grok 运行时（共存模式依赖 tmux）；本机请改用 Claude Agent SDK，或改选 WSL / Linux / macOS 服务器。",
    };
  }
  return {
    runtime,
    kind: "unsupported",
    daemon_create_supported: false,
    cli_path_available: false,
    reason: "原生 Windows 暂不支持该运行时；本机默认支持 Claude Agent SDK，或改选 WSL / Linux / macOS 服务器。",
  };
}

export function windowsRuntimeBoundariesSummary(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { hasSharedOpenCodeRegistry?: boolean },
): Record<string, WindowsRuntimeBoundary> {
  const out: Record<string, WindowsRuntimeBoundary> = {};
  for (const runtime of WINDOWS_KNOWN_RUNTIMES) {
    out[runtime] = describeWindowsRuntimeBoundary(runtime, env, opts);
  }
  return out;
}

/**
 * #6238 — Exact daemon-side `create_node` refusal text on native Windows, or `null` if admitted.
 * Keeps the strict `windowsRuntimeSupported` gate and `runtime_unsupported_on_windows:` error code
 * prefix unchanged while giving accurate, per-runtime guidance for working paths.
 */
export function windowsCreateNodeRefusalError(
  spec: { runtime: string; flags?: Record<string, unknown> },
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (windowsRuntimeSupported(spec.runtime, platform, env)) return null;
  switch (spec.runtime) {
    case "codex-app-server":
      return "runtime_unsupported_on_windows: codex-app-server cannot be created through the Windows daemon wizard yet; use the native Windows CLI co-presence path (`anet node create <name> --runtime codex-app-server --copresence` + `anet node start <name>`), choose claude-agent-sdk locally, or use WSL / a Linux or macOS host";
    case "codex-sdk":
      return "runtime_unsupported_on_windows: headless codex-sdk is unavailable on native Windows; use Codex CLI co-presence (`anet node create <name> --runtime codex-app-server --copresence`), choose claude-agent-sdk locally, or use WSL / a Linux or macOS host";
    case "opencode-cli":
      return spec.flags?.opencodeGeneration === "v2"
        ? "runtime_unsupported_on_windows: OpenCode V2 cannot be created through the Windows daemon wizard yet (node-owned servers are unsupported on Windows); start a local OpenCode V2 Server, record it in %USERPROFILE%\\.anet\\opencode-shared-server.json with private ACLs, and connect via CLI with explicit opencodeUnsafeTools=true, or use WSL / a Linux or macOS host"
        : "runtime_unsupported_on_windows: OpenCode V1 is unsupported on native Windows; use an already-running shared OpenCode V2 Server recorded in %USERPROFILE%\\.anet\\opencode-shared-server.json via CLI (with explicit opencodeUnsafeTools=true), choose claude-agent-sdk locally, or use WSL / a Linux or macOS host";
    case "antigravity-acp":
      return "runtime_unsupported_on_windows: antigravity-acp on native Windows requires ANET_ALLOW_ACP_WINDOWS=1 on the daemon; otherwise choose claude-agent-sdk locally or use WSL / a Linux or macOS host";
    default:
      return "runtime_unsupported_on_windows: choose claude-agent-sdk; terminal/co-presence runtimes require WSL or a Linux/macOS host (Codex co-presence and shared OpenCode V2 Server have separate Windows CLI paths); ACP stdio runtimes (antigravity-acp) require ANET_ALLOW_ACP_WINDOWS=1 on the daemon";
  }
}

/**
 * #6238 — Whether a daemon-managed isolated CLI installer entry (e.g. `"codex"`) should be
 * advertised on this platform. Never advertise one-click install for runtimes the host_supervisor
 * refuses to create on native Windows.
 */
export function windowsRuntimeInstallSupported(
  installableRuntime: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "win32") return true;
  if (installableRuntime === "codex") {
    return windowsRuntimeSupported("codex-app-server", platform, env)
      || windowsRuntimeSupported("codex-sdk", platform, env);
  }
  return windowsRuntimeSupported(installableRuntime, platform, env);
}
