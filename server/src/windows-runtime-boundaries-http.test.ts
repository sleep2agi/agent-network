// #6238 Step 2 — Hub passthrough & sanitization of optional `host_platform` and
// `windows_runtime_boundaries` across:
//   1. `report_status` Zod schema + `trustedConfigSnapshotForNode()` ingest sanitizer
//   2. `GET /api/host-supervisors` REST projection
//   3. MCP `list_host_supervisors` tool projection
//   4. `ack_create_request` → `GET /api/node-create-requests` verbatim refusal passthrough
//      (including full `runtime_unsupported_on_windows:` messages with zero truncation)
//
// Portable to both SQLite and PostgreSQL (uses plain INSERT + require-explicit-test-db).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createNetworkTokenForNode, login, register } from "./auth.js";
import { db } from "./db.js";
import { registerTools, trustedConfigSnapshotForNode } from "./tools.js";
import {
  sanitizeHostPlatform,
  sanitizeWindowsRuntimeBoundaries,
  sanitizeWindowsRuntimeBoundariesSnapshotInPlace,
  sanitizeWindowsRuntimeBoundaryCapabilities,
} from "./windows-runtime-boundaries.js";

const WINDOWS_BOUNDARIES_FIXTURE = {
  "claude-agent-sdk": {
    runtime: "claude-agent-sdk",
    kind: "daemon_supported" as const,
    daemon_create_supported: true,
    cli_path_available: true,
    reason: "原生 Windows 本机向导与命令行默认支持 Claude Agent SDK。",
  },
  "codex-app-server": {
    runtime: "codex-app-server",
    kind: "cli_only" as const,
    daemon_create_supported: false,
    cli_path_available: true,
    reason: "原生 Windows 暂不支持经本机向导（host_supervisor）直接创建 Codex（TUI 共存）节点；可用命令行在本机走 Codex 共存入口（需先完成 codex 登录），或改选 WSL / Linux / macOS 服务器。",
    entry_hint: "anet node create <name> --runtime codex-app-server --copresence && anet node start <name>",
  },
  "codex-sdk": {
    runtime: "codex-sdk",
    kind: "unsupported" as const,
    daemon_create_supported: false,
    cli_path_available: false,
    reason: "原生 Windows 不支持无头 Codex SDK；如需在本机使用 Codex 请走命令行共存入口（codex-app-server），或改用 Claude Agent SDK / WSL / Linux / macOS 服务器。",
    entry_hint: "anet node create <name> --runtime codex-app-server --copresence && anet node start <name>",
  },
  "opencode-cli": {
    runtime: "opencode-cli",
    kind: "cli_shared_v2_only" as const,
    daemon_create_supported: false,
    cli_path_available: true,
    reason: "原生 Windows 仅支持接入本机已运行的共享 OpenCode V2 Server（不支持 OpenCode V1 或节点自建 Server，且暂不支持经本机向导直接创建）；请先启动 OpenCode V2 Server 并登记到 %USERPROFILE%\\.anet\\opencode-shared-server.json 后经命令行接入（保留显式工具授权与私有权限校验），或改选 WSL / Linux / macOS 服务器。",
    entry_hint: "%USERPROFILE%\\.anet\\opencode-shared-server.json",
  },
  "claude-code-cli": {
    runtime: "claude-code-cli",
    kind: "unsupported" as const,
    daemon_create_supported: false,
    cli_path_available: false,
    reason: "原生 Windows 不支持 Claude Code（TUI 共存，依赖 POSIX PTY/tmux）；本机请改用 Claude Agent SDK，或改选 WSL / Linux / macOS 服务器。",
  },
  "grok-build-acp": {
    runtime: "grok-build-acp",
    kind: "unsupported" as const,
    daemon_create_supported: false,
    cli_path_available: false,
    reason: "原生 Windows 暂不支持 Grok 运行时（共存模式依赖 tmux）；本机请改用 Claude Agent SDK，或改选 WSL / Linux / macOS 服务器。",
  },
  "grok-build-cli": {
    runtime: "grok-build-cli",
    kind: "unsupported" as const,
    daemon_create_supported: false,
    cli_path_available: false,
    reason: "原生 Windows 暂不支持 Grok 运行时（共存模式依赖 tmux）；本机请改用 Claude Agent SDK，或改选 WSL / Linux / macOS 服务器。",
  },
  "antigravity-acp": {
    runtime: "antigravity-acp",
    kind: "opt_in_disabled" as const,
    daemon_create_supported: false,
    cli_path_available: false,
    reason: "原生 Windows 默认不启用 Antigravity（ACP）；如需试用请在 daemon 环境设置 ANET_ALLOW_ACP_WINDOWS=1，或改选 WSL / Linux / macOS 服务器入口。",
    entry_hint: "ANET_ALLOW_ACP_WINDOWS=1",
  },
};

function captureTools(opts: {
  enforceNetworkId?: string | null;
  enforceUserId?: string | null;
  callerAlias?: string | null;
  callerTokenIsNetwork?: boolean;
  callerTokenId?: string | null;
} = {}): { schemas: Record<string, any>; handlers: Record<string, (args: any) => Promise<any>> } {
  const mcp = new McpServer({ name: "win-boundaries-probe", version: "0" }) as any;
  const schemas: Record<string, any> = {};
  const handlers: Record<string, (args: any) => Promise<any>> = {};
  const origTool = mcp.tool.bind(mcp);
  mcp.tool = (name: string, desc: string, schema: any, handler: any) => {
    schemas[name] = schema;
    handlers[name] = handler;
    return origTool(name, desc, schema, handler);
  };
  registerTools(
    mcp,
    undefined,
    opts.enforceNetworkId ?? null,
    opts.enforceUserId ?? null,
    opts.callerAlias ?? null,
    opts.callerTokenIsNetwork ?? false,
    opts.callerTokenId ?? null,
  );
  return { schemas, handlers };
}

describe("#6238 pure sanitizer — host_platform & windows_runtime_boundaries", () => {
  test("passes through exact #4286 8-runtime native Windows payload untouched", () => {
    expect(sanitizeHostPlatform("win32")).toBe("win32");
    expect(sanitizeHostPlatform("  Win32  ")).toBe("win32");
    expect(sanitizeHostPlatform("darwin")).toBe("darwin");
    expect(sanitizeHostPlatform("linux")).toBe("linux");

    const cleaned = sanitizeWindowsRuntimeBoundaries(WINDOWS_BOUNDARIES_FIXTURE);
    expect(cleaned).toEqual(WINDOWS_BOUNDARIES_FIXTURE);
    expect(cleaned!["opencode-cli"].entry_hint).toBe("%USERPROFILE%\\.anet\\opencode-shared-server.json");
    expect(cleaned!["codex-app-server"].entry_hint).toBe(
      "anet node create <name> --runtime codex-app-server --copresence && anet node start <name>",
    );
    expect(cleaned!["antigravity-acp"].entry_hint).toBe("ANET_ALLOW_ACP_WINDOWS=1");
  });

  test("rejects invalid host_platform values (paths, tokens, non-strings, unknown OS)", () => {
    for (const bad of [
      undefined,
      null,
      42,
      {},
      [],
      "",
      "   ",
      "windows-nt-99",
      "C:\\Users\\testuser",
      "/home/testuser",
      "Bearer sk-secret1234567890",
      "x".repeat(64),
    ]) {
      expect(sanitizeHostPlatform(bad)).toBeUndefined();
    }
  });

  test("strips extra/sensitive fields, scrubs secrets & real host paths, bounds lengths, and preserves %USERPROFILE%", () => {
    const dirty = {
      "codex-app-server": {
        runtime: "codex-app-server",
        kind: "cli_only",
        daemon_create_supported: false,
        cli_path_available: true,
        reason: "失败: Bearer abcdef1234567890 sk-testsecret1234567890 utok_1234567890ab C:\\Users\\testuser\\.anet\\secret.json /home/testuser/.codex/auth.json https://admin:topsecret@hub.example.com/api 保留 %USERPROFILE%\\.anet\\opencode-shared-server.json",
        entry_hint: "use %USERPROFILE%\\.anet\\opencode-shared-server.json not C:\\Users\\testuser\\pw.txt " + "z".repeat(400),
        // Extra sensitive/unknown fields MUST be stripped by whitelist:
        token: "utok_must_never_leak_9999",
        password: "super-secret-password",
        apiKey: "sk-must-never-leak-1234567890",
        env: { ANTHROPIC_API_KEY: "secret" },
        homeDir: "C:\\Users\\testuser",
      },
      // Contradictory kind vs daemon_create_supported:
      "claude-agent-sdk": {
        runtime: "claude-agent-sdk",
        kind: "unsupported",
        daemon_create_supported: true,
        cli_path_available: true,
        reason: "x".repeat(900),
      },
      "codex-sdk": {
        runtime: "codex-sdk",
        kind: "daemon_supported",
        daemon_create_supported: false,
        cli_path_available: "yes",
        reason: "blocked",
      },
      // Malformed / unsafe entries MUST be dropped:
      "bad-missing-bool": { runtime: "bad-missing-bool", kind: "unsupported", reason: "no bool" },
      "../escape": { runtime: "../escape", kind: "unsupported", daemon_create_supported: false, reason: "bad key" },
      "not-object": "string",
    };

    const cleaned = sanitizeWindowsRuntimeBoundaries(dirty)!;
    expect(Object.keys(cleaned).sort()).toEqual(["claude-agent-sdk", "codex-app-server", "codex-sdk"]);

    const codex = cleaned["codex-app-server"] as any;
    expect(Object.keys(codex).sort()).toEqual([
      "cli_path_available",
      "daemon_create_supported",
      "entry_hint",
      "kind",
      "reason",
      "runtime",
    ]);
    expect(codex.token).toBeUndefined();
    expect(codex.password).toBeUndefined();
    expect(codex.apiKey).toBeUndefined();
    expect(codex.env).toBeUndefined();
    expect(codex.homeDir).toBeUndefined();
    expect(codex.reason).not.toContain("abcdef1234567890");
    expect(codex.reason).not.toContain("sk-testsecret1234567890");
    expect(codex.reason).not.toContain("utok_1234567890ab");
    expect(codex.reason).not.toContain("topsecret");
    expect(codex.reason).not.toContain("C:\\Users\\testuser");
    expect(codex.reason).not.toContain("/home/testuser");
    expect(codex.reason).toContain("%USERPROFILE%\\.anet\\opencode-shared-server.json");
    expect(codex.entry_hint.length).toBeLessThanOrEqual(240);
    expect(codex.entry_hint).toContain("%USERPROFILE%\\.anet\\opencode-shared-server.json");
    expect(codex.entry_hint).not.toContain("C:\\Users\\testuser");

    // Self-contradictory pairs normalized safely:
    expect(cleaned["claude-agent-sdk"].kind).toBe("daemon_supported");
    expect(cleaned["claude-agent-sdk"].reason.length).toBe(600);
    expect(cleaned["codex-sdk"].kind).toBe("unsupported");
    expect(cleaned["codex-sdk"].cli_path_available).toBe(false);
  });

  test("rejects oversized (>16 KB) or >64-key payloads and omits empty/all-malformed maps", () => {
    const oversized = {
      "codex-app-server": {
        runtime: "codex-app-server",
        kind: "cli_only",
        daemon_create_supported: false,
        cli_path_available: true,
        reason: "a".repeat(20_000),
      },
    };
    expect(sanitizeWindowsRuntimeBoundaries(oversized)).toBeUndefined();

    const tooManyKeys = Object.fromEntries(
      Array.from({ length: 70 }, (_, i) => [
        `rt-${i}`,
        { runtime: `rt-${i}`, kind: "unsupported", daemon_create_supported: false, cli_path_available: false, reason: "r" },
      ]),
    );
    expect(sanitizeWindowsRuntimeBoundaries(tooManyKeys)).toBeUndefined();

    expect(sanitizeWindowsRuntimeBoundaries({})).toBeUndefined();
    expect(sanitizeWindowsRuntimeBoundaries([])).toBeUndefined();
    expect(sanitizeWindowsRuntimeBoundaries("win32")).toBeUndefined();
    expect(sanitizeWindowsRuntimeBoundaries({ bad: { reason: "missing bool" } })).toBeUndefined();
  });

  test("legacy / non-Windows snapshot yields empty projection and is untouched in-place", () => {
    const legacySnap = {
      role: "host_supervisor",
      daemon_capabilities: { can_create_nodes: true, runtimes_supported: ["claude-agent-sdk"] },
    };
    const projection = sanitizeWindowsRuntimeBoundaryCapabilities(legacySnap);
    expect(Object.keys(projection)).toEqual([]);

    const copy = structuredClone(legacySnap);
    sanitizeWindowsRuntimeBoundariesSnapshotInPlace(copy as Record<string, unknown>);
    expect(copy).toEqual(legacySnap);
  });
});

describe("#6238 report_status Zod schema + trustedConfigSnapshotForNode ingest", () => {
  const { schemas } = captureTools();
  const snapSchema = schemas.report_status.config_snapshot;
  const baseSnap = { flags: {}, config_update_capable: false, peer_reply_inbox_capable: true };

  test("preserves valid host_platform and windows_runtime_boundaries through Zod + ingest sanitizer", () => {
    const parsed = snapSchema.parse({
      ...baseSnap,
      role: "host_supervisor",
      daemon_capabilities: {
        can_create_nodes: true,
        runtimes_supported: ["claude-agent-sdk"],
        host_platform: "win32",
        windows_runtime_boundaries: WINDOWS_BOUNDARIES_FIXTURE,
      },
    });
    const trusted = trustedConfigSnapshotForNode(parsed, null, "node_win_ingest") as Record<string, any>;
    expect(trusted.daemon_capabilities.host_platform).toBe("win32");
    expect(trusted.daemon_capabilities.windows_runtime_boundaries).toEqual(WINDOWS_BOUNDARIES_FIXTURE);
  });

  test("bad or oversized host_platform / windows_runtime_boundaries NEVER reject report_status heartbeat", () => {
    const parsed = snapSchema.parse({
      ...baseSnap,
      role: "host_supervisor",
      daemon_capabilities: {
        can_create_nodes: true,
        host_platform: { evil: true },
        windows_runtime_boundaries: { a: { daemon_create_supported: false, reason: "x".repeat(20_000) } },
      },
    });
    const trusted = trustedConfigSnapshotForNode(parsed, null, "node_win_bad") as Record<string, any>;
    expect(trusted.daemon_capabilities.can_create_nodes).toBe(true);
    expect("host_platform" in trusted.daemon_capabilities).toBe(false);
    expect("windows_runtime_boundaries" in trusted.daemon_capabilities).toBe(false);
  });
});

describe("#6238 HTTP /api/host-supervisors + MCP list_host_supervisors + create_node refusal passthrough", () => {
  const STAMP = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  let server: any = null;
  let base = "";
  let adminToken = "";
  let memberToken = "";
  let adminUserId = "";
  let memberUserId = "";
  let netId = "";
  const createdUsernames: string[] = [];

  beforeAll(async () => {
    process.env.HOST = "127.0.0.1";
    const pw = "WinBoundPass123!Aa";
    const adminName = `wb_admin_${STAMP}`;
    createdUsernames.push(adminName);
    const reg = register(adminName, pw, undefined, "WinAdmin");
    if (!reg.ok || !reg.token || !reg.network_id) throw new Error("admin register failed");
    adminToken = reg.token;
    netId = reg.network_id;
    adminUserId = login(adminName, pw).user!.user_id;

    const mod = await import("./server.js");
    server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
    base = `http://127.0.0.1:${server.port}`;

    // Create a normal member in the same network to verify member redaction stays intact.
    const memberName = `wb_member_${STAMP}`;
    createdUsernames.push(memberName);
    const createMemRes = await fetch(`${base}/api/admin/users`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ username: memberName, password: pw, network_id: netId, role: "member" }),
    });
    expect(createMemRes.ok).toBe(true);
    const memLogin = login(memberName, pw);
    memberToken = memLogin.token!;
    memberUserId = memLogin.user!.user_id;
    // Unrestricted non-admin member so both REST & MCP list daemons while applying member redaction.
    db.run(
      "UPDATE network_members SET agent_access = 'all' WHERE user_id = ?1 AND network_id = ?2",
      [memberUserId, netId],
    );
  }, 60_000);

  afterAll(() => {
    try { server?.stop?.(true); } catch {}
    if (netId) {
      for (const table of [
        "node_create_requests",
        "sessions",
        "nodes",
        "api_tokens",
        "network_members",
        "networks",
      ]) {
        try { db.run(`DELETE FROM ${table} WHERE network_id = ?1`, [netId]); } catch {}
      }
    }
    for (const u of createdUsernames) {
      try { db.run("DELETE FROM users WHERE username = ?1", [u]); } catch {}
    }
  });

  async function reportAsDaemon(opts: {
    alias: string;
    nodeId: string;
    configSnapshot: Record<string, unknown>;
  }): Promise<{ tokenId: string }> {
    const minted = createNetworkTokenForNode(adminUserId, netId, opts.alias, opts.nodeId);
    if (!minted.ok || !minted.token || !minted.token_id) {
      throw new Error(`mint token failed for ${opts.alias}: ${JSON.stringify(minted)}`);
    }
    const { handlers } = captureTools({
      enforceNetworkId: netId,
      enforceUserId: adminUserId,
      callerAlias: opts.alias,
      callerTokenIsNetwork: true,
      callerTokenId: minted.token_id,
    });
    const res = await handlers.report_status({
      resume_id: `res_${opts.nodeId}`,
      alias: opts.alias,
      node_id: opts.nodeId,
      status: "idle",
      hostname: `host-${opts.alias}`,
      network_id: netId,
      host: { ip: "10.0.1.9", cpu_cores: 8, mem_total_gb: 32 },
      config_snapshot: opts.configSnapshot,
    });
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.ok).toBe(true);
    return { tokenId: minted.token_id };
  }

  async function listRest(token: string): Promise<any[]> {
    const res = await fetch(`${base}/api/host-supervisors?network_id=${encodeURIComponent(netId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ok).toBe(true);
    return body.daemons;
  }

  async function listMcp(userId: string): Promise<any[]> {
    const { handlers } = captureTools({ enforceUserId: userId });
    const res = await handlers.list_host_supervisors({ network_id: netId });
    const body = JSON.parse(res.content[0].text);
    expect(body.ok).toBe(true);
    return body.daemons;
  }

  test("Windows daemon passthrough, Linux platform-only, and legacy daemon key omission match across REST & MCP", async () => {
    // 1. Native Windows host_supervisor daemon (reports via real report_status)
    await reportAsDaemon({
      alias: `win-daemon-${STAMP}`,
      nodeId: `node_win_${STAMP}`,
      configSnapshot: {
        role: "host_supervisor",
        flags: {},
        daemon_capabilities: {
          can_create_nodes: true,
          runtimes_supported: ["claude-agent-sdk"],
          default_workdir_root: "C:\\Users\\testuser\\workspace",
          host_platform: "win32",
          windows_runtime_boundaries: WINDOWS_BOUNDARIES_FIXTURE,
        },
      },
    });

    // 2. Legacy / pre-#6238 daemon (omits both host_platform & windows_runtime_boundaries)
    await reportAsDaemon({
      alias: `legacy-daemon-${STAMP}`,
      nodeId: `node_legacy_${STAMP}`,
      configSnapshot: {
        role: "host_supervisor",
        flags: {},
        daemon_capabilities: {
          can_create_nodes: true,
          runtimes_supported: ["claude-agent-sdk", "codex-app-server"],
        },
      },
    });

    // 3. Forward-compat non-Windows daemon reporting host_platform only
    await reportAsDaemon({
      alias: `linux-daemon-${STAMP}`,
      nodeId: `node_linux_${STAMP}`,
      configSnapshot: {
        role: "host_supervisor",
        flags: {},
        daemon_capabilities: {
          can_create_nodes: true,
          runtimes_supported: ["claude-agent-sdk", "codex-app-server", "opencode-cli"],
          host_platform: "linux",
        },
      },
    });

    // Verify BOTH REST (/api/host-supervisors) and MCP (list_host_supervisors) for admin & member
    for (const [label, daemons, isPrivileged] of [
      ["REST admin", await listRest(adminToken), true],
      ["REST member", await listRest(memberToken), false],
      ["MCP admin", await listMcp(adminUserId), true],
      ["MCP member", await listMcp(memberUserId), false],
    ] as const) {
      const win = daemons.find((d) => d.alias === `win-daemon-${STAMP}`);
      const legacy = daemons.find((d) => d.alias === `legacy-daemon-${STAMP}`);
      const linux = daemons.find((d) => d.alias === `linux-daemon-${STAMP}`);
      expect(win, `${label} win`).toBeDefined();
      expect(legacy, `${label} legacy`).toBeDefined();
      expect(linux, `${label} linux`).toBeDefined();

      // Native Windows daemon projects exact host_platform & sanitized 8-runtime boundaries
      expect(win.host_platform, `${label} win platform`).toBe("win32");
      expect(win.windows_runtime_boundaries, `${label} win boundaries`).toEqual(WINDOWS_BOUNDARIES_FIXTURE);
      expect(win.runtimes_supported).toEqual(["claude-agent-sdk"]);
      // Member redaction for sensitive telemetry / workdir root stays strictly enforced
      if (isPrivileged) {
        expect(win.host_telemetry.ip_internal).toBe("10.0.1.9");
      } else {
        expect("ip_internal" in win.host_telemetry).toBe(false);
        expect("default_workdir_root" in win).toBe(false);
      }

      // Legacy daemon MUST NOT have either key (not null, not {})
      expect("host_platform" in legacy, `${label} legacy no host_platform`).toBe(false);
      expect("windows_runtime_boundaries" in legacy, `${label} legacy no boundaries`).toBe(false);

      // Linux daemon projects host_platform only, omits windows_runtime_boundaries
      expect(linux.host_platform, `${label} linux platform`).toBe("linux");
      expect("windows_runtime_boundaries" in linux, `${label} linux no boundaries`).toBe(false);
    }
  });

  test("read-side sanitization defends against corrupted/sensitive/oversized DB snapshots on both REST & MCP", async () => {
    const alias = `dirty-db-daemon-${STAMP}`;
    const nodeId = `node_dirty_${STAMP}`;
    createNetworkTokenForNode(adminUserId, netId, alias, nodeId);
    const dirtySnapshot = {
      role: "host_supervisor",
      daemon_capabilities: {
        can_create_nodes: true,
        runtimes_supported: ["claude-agent-sdk"],
        host_platform: "WIN32",
        windows_runtime_boundaries: {
          "opencode-cli": {
            runtime: "opencode-cli",
            kind: "cli_shared_v2_only",
            daemon_create_supported: false,
            cli_path_available: true,
            reason: "use %USERPROFILE%\\.anet\\opencode-shared-server.json; leaked sk-dbsecret1234567890 and C:\\Users\\testuser\\secret.txt",
            entry_hint: "%USERPROFILE%\\.anet\\opencode-shared-server.json",
            secret_token: "ntok_should_be_stripped_9999",
          },
          "broken-entry": {
            runtime: "broken-entry",
            daemon_create_supported: "not-a-bool",
            reason: "should drop",
          },
        },
      },
    };
    db.run(
      `UPDATE nodes
          SET runtimes_supported = ?1,
              allowed_secret_keys = ?2,
              config_snapshot = ?3,
              hostname = ?4,
              updated_at = datetime('now')
        WHERE node_id = ?5`,
      [
        JSON.stringify(["claude-agent-sdk"]),
        JSON.stringify([]),
        JSON.stringify(dirtySnapshot),
        `host-${alias}`,
        nodeId,
      ],
    );

    for (const daemons of [await listRest(adminToken), await listMcp(adminUserId)]) {
      const dirty = daemons.find((d) => d.alias === alias);
      expect(dirty).toBeDefined();
      expect(dirty.host_platform).toBe("win32");
      expect(Object.keys(dirty.windows_runtime_boundaries)).toEqual(["opencode-cli"]);
      const oc = dirty.windows_runtime_boundaries["opencode-cli"];
      expect(oc.secret_token).toBeUndefined();
      expect(oc.reason).toContain("%USERPROFILE%\\.anet\\opencode-shared-server.json");
      expect(oc.reason).not.toContain("sk-dbsecret1234567890");
      expect(oc.reason).not.toContain("C:\\Users\\testuser");
      expect(JSON.stringify(dirty)).not.toContain("ntok_should_be_stripped_9999");
    }
  });

  test("ack_create_request → GET /api/node-create-requests preserves full runtime_unsupported_on_windows refusal verbatim", async () => {
    const daemonAlias = `win-refuse-daemon-${STAMP}`;
    const daemonNodeId = `node_win_refuse_${STAMP}`;
    const { tokenId } = await reportAsDaemon({
      alias: daemonAlias,
      nodeId: daemonNodeId,
      configSnapshot: {
        role: "host_supervisor",
        flags: {},
        daemon_capabilities: {
          can_create_nodes: true,
          runtimes_supported: ["claude-agent-sdk"],
          host_platform: "win32",
          windows_runtime_boundaries: WINDOWS_BOUNDARIES_FIXTURE,
        },
      },
    });

    const cases = [
      {
        requestId: `cr_win_codex_${STAMP}`,
        runtime: "codex-app-server",
        error:
          "runtime_unsupported_on_windows: codex-app-server cannot be created through the Windows daemon wizard yet; use the native Windows CLI co-presence path (`anet node create <name> --runtime codex-app-server --copresence` + `anet node start <name>`), choose claude-agent-sdk locally, or use WSL / a Linux or macOS host",
      },
      {
        requestId: `cr_win_ocv2_${STAMP}`,
        runtime: "opencode-cli",
        error:
          "runtime_unsupported_on_windows: OpenCode V2 cannot be created through the Windows daemon wizard yet (node-owned servers are unsupported on Windows); start a local OpenCode V2 Server, record it in %USERPROFILE%\\.anet\\opencode-shared-server.json with private ACLs, and connect via CLI with explicit opencodeUnsafeTools=true, or use WSL / a Linux or macOS host",
      },
    ];

    const { handlers } = captureTools({
      enforceNetworkId: netId,
      enforceUserId: adminUserId,
      callerAlias: daemonAlias,
      callerTokenIsNetwork: true,
      callerTokenId: tokenId,
    });

    for (const c of cases) {
      db.run(
        `INSERT INTO node_create_requests
           (request_id, daemon_node_id, child_name, network_id, runtime, model, flags_json, env_keys, status, child_token_id, created_at, created_by_token)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, '{}', '[]', 'delivered', NULL, ?6, ?7)`,
        [c.requestId, daemonNodeId, `child-${c.runtime}`, netId, c.runtime, Date.now(), tokenId],
      );

      const ackRaw = await handlers.ack_create_request({
        request_id: c.requestId,
        status: "rejected",
        error: c.error,
      });
      const ack = JSON.parse(ackRaw.content[0].text);
      expect(ack).toEqual({ ok: true, status: "rejected" });

      const res = await fetch(
        `${base}/api/node-create-requests?request_id=${encodeURIComponent(c.requestId)}`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.ok).toBe(true);
      expect(body.request.status).toBe("rejected");
      expect(body.request.error).toBe(c.error);
      expect(body.request.error.startsWith("runtime_unsupported_on_windows:")).toBe(true);
    }
  });
});
