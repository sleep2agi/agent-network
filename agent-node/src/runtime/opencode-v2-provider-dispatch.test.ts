// #6074 (#6072 PR2) & #6082 (#6072 PR3b) — Unit tests for agent-node OpenCode V2 Provider doorbell dispatcher.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleOpenCodeV2ProviderDoorbell } from "./opencode-v2-provider-dispatch";
import { OpenCodeV2ProviderError } from "./opencode-v2-provider-client";
import { readClaudeHubProviderState, type ClaudeHubProviderSummary } from "./claude-hub-provider";
import { computeBootShadowedKeys, createHotSecretController } from "./hot-secrets";
import { operateNodeSecrets } from "./node-secrets";
import {
  projectOpenCodeV2CustomProviderApplyHint,
  projectOpenCodeV2CustomProviderSummary,
  type OpenCodeV2ProviderCatalogSnapshot,
} from "../shared/opencode-v2-provider-contract";

describe("#6074 opencode-v2-provider-dispatch", () => {
  test("pulls request, executes against loopback, acks result, and triggers onCatalogRefreshed on mutating self-node ops", async () => {
    const acks: Array<{ url: string; body: any }> = [];
    const refreshedCatalogs: OpenCodeV2ProviderCatalogSnapshot[] = [];
    const sampleCatalog: OpenCodeV2ProviderCatalogSnapshot = {
      observedAt: "2026-12-10T02:00:00.000Z",
      providers: [{ id: "openai", activation: "enabled" }],
      models: [{ providerId: "openai", id: "gpt-5.4" }],
      defaultModel: { providerId: "openai", id: "gpt-5.4" },
    };

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_1") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          request_id: "ocp_1",
          network_id: "net_1",
          target_node_id: "node_self",
          target_alias: "self-node",
          op: "connect_key",
          payload: { op: "connect_key", integrationID: "openai", key: "sk-test-123456" },
        });
      }
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_1/ack") && init?.method === "POST") {
        acks.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ ok: true, request_id: "ocp_1", status: "succeeded" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await handleOpenCodeV2ProviderDoorbell(
      { request_id: "ocp_1" },
      {
        hubUrl: "http://127.0.0.1:9999",
        authToken: "ntok_test",
        selfNodeId: "node_self",
        selfAlias: "self-node",
        isHostSupervisor: false,
        nodeWorkDir: "/tmp/node-self",
        cwd: "/tmp/node-self",
        log: () => {},
        warn: () => {},
        fetchImpl: mockFetch,
        resolveEndpoint: () => ({
          url: "http://127.0.0.1:41234/",
          authorization: "Basic dGVzdDp0ZXN0",
          directory: "/tmp/node-self",
        }),
        executeOp: (async () => ({
          op: "connect_key",
          data: {
            integrationID: "openai",
            connected: true as const,
            credential: { id: "cred_1", integrationID: "openai", active: true },
            catalog: sampleCatalog,
          },
        })) as any,
        onCatalogRefreshed: (cat) => { refreshedCatalogs.push(cat); },
      },
    );

    expect(acks).toHaveLength(1);
    expect(acks[0]!.body).toMatchObject({
      ok: true,
      data: {
        integrationID: "openai",
        connected: true,
        catalog: sampleCatalog,
      },
    });
    expect(refreshedCatalogs).toEqual([sampleCatalog]);
  });

  test("acks unavailable when loopback endpoint is missing and redacts secret on execution failure", async () => {
    const acks: any[] = [];
    const secretKey = "sk-very-secret-key-991122";

    const makeFetch = (reqId: string, payload: any) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}`) && (!init?.method || init.method === "GET")) {
          return Response.json({
            ok: true,
            request_id: reqId,
            network_id: "net_1",
            target_node_id: "node_self",
            target_alias: "self-node",
            op: payload.op,
            payload,
          });
        }
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}/ack`) && init?.method === "POST") {
          acks.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true, request_id: reqId, status: "failed" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

    // 1. Missing endpoint -> clean unavailable ack
    await handleOpenCodeV2ProviderDoorbell(
      { request_id: "ocp_missing" },
      {
        hubUrl: "http://127.0.0.1:9999",
        authToken: "ntok_test",
        selfNodeId: "node_self",
        selfAlias: "self-node",
        isHostSupervisor: false,
        nodeWorkDir: "/tmp/no-ep",
        cwd: "/tmp/no-ep",
        log: () => {},
        warn: () => {},
        fetchImpl: makeFetch("ocp_missing", { op: "list_integrations" }),
        resolveEndpoint: () => null,
      },
    );
    expect(acks[0]).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });

    // 2. Execution error echoing secret -> redacted before ack
    await handleOpenCodeV2ProviderDoorbell(
      { request_id: "ocp_err" },
      {
        hubUrl: "http://127.0.0.1:9999",
        authToken: "ntok_test",
        selfNodeId: "node_self",
        selfAlias: "self-node",
        isHostSupervisor: false,
        nodeWorkDir: "/tmp/ep",
        cwd: "/tmp/ep",
        log: () => {},
        warn: () => {},
        fetchImpl: makeFetch("ocp_err", { op: "connect_key", integrationID: "openai", key: secretKey }),
        resolveEndpoint: () => ({
          url: "http://127.0.0.1:41234/",
          authorization: "Basic dGVzdDp0ZXN0",
          directory: "/tmp/ep",
        }),
        executeOp: (async () => {
          throw new OpenCodeV2ProviderError("bad_request", `rejected ${secretKey}`, { httpStatus: 400 });
        }) as any,
      },
    );
    expect(acks[1]).toMatchObject({
      ok: false,
      error: { code: "bad_request", httpStatus: 400 },
    });
    expect(JSON.stringify(acks[1])).not.toContain(secretKey);
  });

  test("daemon-proxied execution does not overwrite daemon's own catalog", async () => {
    const acks: any[] = [];
    let refreshed = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_child") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          request_id: "ocp_child",
          network_id: "net_1",
          target_node_id: "node_child_1",
          target_alias: "child-v2",
          op: "delete_credential",
          payload: { op: "delete_credential", credentialID: "cred_1" },
        });
      }
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_child/ack") && init?.method === "POST") {
        acks.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, request_id: "ocp_child", status: "succeeded" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await handleOpenCodeV2ProviderDoorbell(
      { request_id: "ocp_child" },
      {
        hubUrl: "http://127.0.0.1:9999",
        authToken: "ntok_daemon",
        selfNodeId: "node_daemon",
        selfAlias: "daemon-1",
        isHostSupervisor: true,
        nodeWorkDir: "/tmp/daemon",
        cwd: "/tmp/daemon",
        log: () => {},
        warn: () => {},
        fetchImpl: mockFetch,
        resolveEndpoint: (id) => id === "node_child_1"
          ? { url: "http://127.0.0.1:41235/", authorization: "Basic dGVzdDp0ZXN0", directory: "/tmp/child" }
          : null,
        executeOp: (async () => ({
          op: "delete_credential",
          data: {
            credentialID: "cred_1",
            deleted: true as const,
            catalog: { observedAt: "2026-12-10T02:00:00.000Z", providers: [], models: [{ providerId: "a", id: "b" }], defaultModel: null },
          },
        })) as any,
        onCatalogRefreshed: () => { refreshed += 1; },
      },
    );

    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({ ok: true, data: { credentialID: "cred_1", deleted: true } });
    expect(refreshed).toBe(0);
  });

  test("#6082 custom & Hub provider ops run without loopback server, write 0600 files, redact secrets, and clean orphaned env", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-ocv2-disp-custom-"));
    const acks: any[] = [];
    const logs: string[] = [];
    const warns: string[] = [];
    let resolveEndpointCalls = 0;

    const apiKeySecret = "sk-custom-dispatch-secret-887766";
    const headerSecret = "Bearer sk-header-secret-554433";
    const hubSecret = "sk-hub-anthropic-secret-221100";

    const runOne = async (reqId: string, payload: any, overrideWorkDir?: string) => {
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}`) && (!init?.method || init.method === "GET")) {
          return Response.json({
            ok: true,
            request_id: reqId,
            network_id: "net_1",
            target_node_id: "node_self",
            target_alias: "self-node",
            op: payload.op,
            payload,
          });
        }
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}/ack`) && init?.method === "POST") {
          acks.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true, request_id: reqId, status: "succeeded" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      await handleOpenCodeV2ProviderDoorbell(
        { request_id: reqId },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_test",
          selfNodeId: "node_self",
          selfAlias: "self-node",
          isHostSupervisor: false,
          nodeWorkDir: overrideWorkDir ?? workDir,
          cwd: overrideWorkDir ?? workDir,
          log: (m) => logs.push(m),
          warn: (m) => warns.push(m),
          fetchImpl: mockFetch,
          resolveEndpoint: () => {
            resolveEndpointCalls += 1;
            return null;
          },
        },
      );
      return acks[acks.length - 1];
    };

    try {
      // 1. list_custom_providers on empty workdir (no loopback needed)
      const emptyAck = await runOne("ocp_c1", { op: "list_custom_providers" });
      expect(emptyAck).toEqual({ ok: true, data: { providers: [] } });
      expect(resolveEndpointCalls).toBe(0);

      // 2. upsert_custom_provider writes 0600 opencode.json & .env and returns redacted summary + apply hint
      const upsertAck = await runOne("ocp_c2", {
        op: "upsert_custom_provider",
        id: "litellm",
        name: "LiteLLM Proxy",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "https://llm.example.com/v1" },
        headers: { Authorization: headerSecret, "X-Tenant": "team-a" },
        models: { "gpt-4o": { name: "GPT-4o" } },
        apiKey: apiKeySecret,
      });
      expect(upsertAck.ok).toBe(true);
      expect(upsertAck.data).toMatchObject({
        created: true,
        envWritten: "CUSTOM_LITELLM_API_KEY",
        provider: {
          id: "litellm",
          name: "LiteLLM Proxy",
          package: "@opencode/ai/providers/openai-compatible",
          headerKeys: ["Authorization", "X-Tenant"],
          envNames: ["CUSTOM_LITELLM_API_KEY"],
          credentialPresent: true,
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
      });
      expect(JSON.stringify(upsertAck)).not.toContain(apiKeySecret);
      expect(JSON.stringify(upsertAck)).not.toContain(headerSecret);

      if (process.platform !== "win32") {
        expect(statSync(join(workDir, ".env")).mode & 0o777).toBe(0o600);
        expect(statSync(join(workDir, ".config", "opencode", "opencode.json")).mode & 0o777).toBe(0o600);
      }

      // 3. apply_hub_provider maps Hub Provider losslessly & writes 0600 files
      const hubAck = await runOne("ocp_c3", {
        op: "apply_hub_provider",
        hubProviderId: "CorpClaude",
        hubProvider: {
          id: "CorpClaude",
          label: "Corp Claude Gateway",
          protocol: "anthropic-messages",
          baseUrl: "https://claude-gw.example.com/v1",
          models: ["claude-sonnet-4-6"],
        },
        apiKey: hubSecret,
      });
      expect(hubAck.ok).toBe(true);
      expect(hubAck.data).toMatchObject({
        hubProviderId: "CorpClaude",
        created: true,
        envWritten: "CUSTOM_CORPCLAUDE_API_KEY",
        provider: {
          id: "corpclaude",
          name: "Corp Claude Gateway",
          package: "@opencode/ai/providers/anthropic",
          settings: { baseURL: "https://claude-gw.example.com/v1" },
          envNames: ["CUSTOM_CORPCLAUDE_API_KEY"],
          credentialPresent: true,
          models: [{ modelID: "claude-sonnet-4-6", name: "claude-sonnet-4-6" }],
        },
        apply: { strategy: "controlled_restart", requiresRestart: true },
      });
      expect(JSON.stringify(hubAck)).not.toContain(hubSecret);

      // 4. list_custom_providers returns both redacted summaries
      const listAck = await runOne("ocp_c4", { op: "list_custom_providers" });
      expect(listAck.ok).toBe(true);
      expect(listAck.data.providers.map((p: any) => p.id).sort()).toEqual(["corpclaude", "litellm"]);
      expect(JSON.stringify(listAck)).not.toContain(apiKeySecret);
      expect(JSON.stringify(listAck)).not.toContain(headerSecret);
      expect(JSON.stringify(listAck)).not.toContain(hubSecret);

      // 5. delete_custom_provider removes provider & cleans orphaned CUSTOM_* env
      const delAck = await runOne("ocp_c5", { op: "delete_custom_provider", providerID: "litellm" });
      expect(delAck).toMatchObject({
        ok: true,
        data: {
          providerID: "litellm",
          deleted: true,
          removedEnvNames: ["CUSTOM_LITELLM_API_KEY"],
          apply: { strategy: "controlled_restart", requiresRestart: true },
        },
      });
      expect(readFileSync(join(workDir, ".env"), "utf8")).not.toContain("CUSTOM_LITELLM_API_KEY");
      expect(readFileSync(join(workDir, ".env"), "utf8")).toContain("CUSTOM_CORPCLAUDE_API_KEY");

      // 6. Symlinked workDir fails closed with unavailable and never leaks secrets
      const linkDir = join(tmpdir(), `anet-ocv2-disp-link-${Date.now()}`);
      symlinkSync(workDir, linkDir);
      try {
        const symAck = await runOne("ocp_c6", { op: "list_custom_providers" }, linkDir);
        expect(symAck).toMatchObject({ ok: false, error: { code: "unavailable" } });
      } finally {
        rmSync(linkDir, { force: true });
      }

      // 7. Loose 0644 opencode.json fails closed with conflict and never leaks apiKey/headers
      if (process.platform !== "win32") {
        chmodSync(join(workDir, ".config", "opencode", "opencode.json"), 0o644);
        const failAck = await runOne("ocp_c7", {
          op: "upsert_custom_provider",
          id: "badmode",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "https://ok.example.com/v1" },
          apiKey: apiKeySecret,
        });
        expect(failAck.ok).toBe(false);
        expect(failAck.error.code).toBe("conflict");
        expect(JSON.stringify(failAck)).not.toContain(apiKeySecret);
      }

      expect(resolveEndpointCalls).toBe(0);
      expect(logs.join("\n")).not.toContain(apiKeySecret);
      expect(logs.join("\n")).not.toContain(headerSecret);
      expect(logs.join("\n")).not.toContain(hubSecret);
      expect(warns.join("\n")).not.toContain(apiKeySecret);
      expect(warns.join("\n")).not.toContain(headerSecret);
      expect(warns.join("\n")).not.toContain(hubSecret);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("#6082 host supervisor daemon resolves managed child workdir for custom provider ops without running loopback", async () => {
    const daemonRoot = mkdtempSync(join(tmpdir(), "anet-ocv2-daemon-custom-"));
    const childAlias = "v2-child";
    const childNodeId = "node_child_custom_1";
    const childNodeDir = join(daemonRoot, ".anet", "nodes", childAlias);
    mkdirSync(childNodeDir, { recursive: true });
    writeFileSync(join(childNodeDir, "config.json"), JSON.stringify({ node_id: childNodeId }), { mode: 0o600 });

    const acks: any[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_d1") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          request_id: "ocp_d1",
          network_id: "net_1",
          target_node_id: childNodeId,
          target_alias: childAlias,
          op: "upsert_custom_provider",
          payload: {
            op: "upsert_custom_provider",
            id: "ollama",
            name: "Local Ollama",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://127.0.0.1:11434/v1" },
            models: { "qwen2.5-coder": { name: "Qwen 2.5 Coder" } },
          },
        });
      }
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_d1/ack") && init?.method === "POST") {
        acks.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, request_id: "ocp_d1", status: "succeeded" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_d1" },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_daemon",
          selfNodeId: "node_daemon",
          selfAlias: "daemon-1",
          isHostSupervisor: true,
          nodeWorkDir: daemonRoot,
          cwd: daemonRoot,
          log: () => {},
          warn: () => {},
          fetchImpl: mockFetch,
          resolveEndpoint: () => null,
        },
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        ok: true,
        data: {
          created: true,
          provider: {
            id: "ollama",
            name: "Local Ollama",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://127.0.0.1:11434/v1" },
          },
          apply: { strategy: "controlled_restart", requiresRestart: true },
        },
      });
      const written = JSON.parse(readFileSync(join(childNodeDir, ".config", "opencode", "opencode.json"), "utf8"));
      expect(written.providers.ollama.name).toBe("Local Ollama");
    } finally {
      rmSync(daemonRoot, { recursive: true, force: true });
    }
  });

  test("#6099 real doorbell routes claude-agent-sdk self-node through apply/list/rotate/delete with 0600 files, Hub-compatible ack, and hot liveEnv", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-claude-hub-dispatch-"));
    chmodSync(workDir, 0o700);
    writeFileSync(
      join(workDir, "config.json"),
      JSON.stringify({
        alias: "claude-self",
        node_id: "node_claude_self",
        network_id: "net_1",
        runtime: "claude-agent-sdk",
        env: { KEEP_ME: "still-here" },
      }),
      { mode: 0o600 },
    );
    const liveEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const changedStates: Array<ClaudeHubProviderSummary | null> = [];
    const logs: string[] = [];
    const warns: string[] = [];
    const acks: any[] = [];
    const keyV1 = "sk-ant-claude-v1-secret-998877";
    const keyV2 = "sk-ant-claude-v2-rotated-665544";

    const makeFetch = (reqId: string, payload: any) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}`) && (!init?.method || init.method === "GET")) {
          return Response.json({
            ok: true,
            request_id: reqId,
            network_id: "net_1",
            target_node_id: "node_claude_self",
            target_alias: "claude-self",
            op: payload.op,
            payload,
          });
        }
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}/ack`) && init?.method === "POST") {
          acks.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true, request_id: reqId, status: "succeeded" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

    const baseDeps = {
      hubUrl: "http://127.0.0.1:9999",
      authToken: "ntok_claude_self",
      selfNodeId: "node_claude_self",
      selfAlias: "claude-self",
      selfRuntime: "claude",
      isHostSupervisor: false,
      nodeWorkDir: workDir,
      cwd: workDir,
      liveEnv,
      log: (m: string) => logs.push(m),
      warn: (m: string) => warns.push(m),
      onClaudeHubProviderChanged: (st: ClaudeHubProviderSummary | null) => {
        changedStates.push(st);
      },
    };

    try {
      // 1. apply_hub_provider (initial)
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_claude_apply_1" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_claude_apply_1", {
            op: "apply_hub_provider",
            hubProviderId: "deepseek-anthropic",
            hubProvider: {
              id: "deepseek-anthropic",
              label: "DeepSeek Anthropic",
              protocol: "anthropic-messages",
              baseUrl: "https://api.deepseek.com/anthropic",
              models: ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"],
            },
            apiKey: keyV1,
          }),
        },
      );

      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);
      expect(acks[0].data.hubProviderId).toBe("deepseek-anthropic");
      expect(acks[0].data.created).toBe(true);
      expect(acks[0].data.hotApplied).toBe(true);
      expect(acks[0].data.runtime).toBe("claude-agent-sdk");
      expect(acks[0].data.runtimeApply).toMatchObject({
        strategy: "hot_env_and_next_turn",
        requiresRestart: false,
      });
      // Must pass Hub's strict whitelist projection cleanly
      expect(projectOpenCodeV2CustomProviderSummary(acks[0].data.provider)).not.toBeNull();
      expect(projectOpenCodeV2CustomProviderApplyHint(acks[0].data.apply)).not.toBeNull();
      expect(JSON.stringify(acks[0])).not.toContain(keyV1);

      // Verify 0600 disk writes & zero plaintext in config.json
      const cfgRaw = readFileSync(join(workDir, "config.json"), "utf8");
      expect(cfgRaw).not.toContain(keyV1);
      expect(statSync(join(workDir, "config.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(workDir, "secrets.env")).mode & 0o777).toBe(0o600);
      const cfg = JSON.parse(cfgRaw);
      expect(cfg.model).toBe("deepseek/deepseek-chat");
      expect(cfg.env.KEEP_ME).toBe("still-here");
      expect(cfg.env.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.com/anthropic");
      expect(cfg.env.ANTHROPIC_AUTH_TOKEN).toEqual({ _envRef: "HUB_CLAUDE_DEEPSEEK_ANTHROPIC_API_KEY" });
      expect(liveEnv.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.com/anthropic");
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(keyV1);
      expect(changedStates).toHaveLength(1);
      expect(changedStates[0]?.id).toBe("deepseek-anthropic");

      // 2. list_custom_providers -> readClaudeHubProviderState (redacted)
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_claude_list_1" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_claude_list_1", { op: "list_custom_providers" }),
        },
      );
      expect(acks).toHaveLength(2);
      expect(acks[1].ok).toBe(true);
      expect(acks[1].data.providers).toHaveLength(1);
      expect(acks[1].data.providers[0].id).toBe("deepseek-anthropic");
      expect(acks[1].data.providers[0].credentialPresent).toBe(true);
      expect(projectOpenCodeV2CustomProviderSummary(acks[1].data.providers[0])).not.toBeNull();
      expect(JSON.stringify(acks[1])).not.toContain(keyV1);

      // 3. Key rotation via apply_hub_provider
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_claude_rotate_1" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_claude_rotate_1", {
            op: "apply_hub_provider",
            hubProviderId: "deepseek-anthropic",
            hubProvider: {
              id: "deepseek-anthropic",
              label: "DeepSeek Anthropic",
              protocol: "anthropic-messages",
              baseUrl: "https://api.deepseek.com/anthropic",
              models: ["deepseek/deepseek-reasoner", "deepseek/deepseek-chat"],
            },
            apiKey: keyV2,
          }),
        },
      );
      expect(acks).toHaveLength(3);
      expect(acks[2].ok).toBe(true);
      expect(acks[2].data.created).toBe(false);
      expect(acks[2].data.rotated).toBe(true);
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(keyV2);
      expect(JSON.stringify(acks[2])).not.toContain(keyV1);
      expect(JSON.stringify(acks[2])).not.toContain(keyV2);

      // 4. delete_custom_provider mismatch -> not_found (preserves state)
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_claude_del_miss" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_claude_del_miss", {
            op: "delete_custom_provider",
            providerID: "other-provider",
          }),
        },
      );
      expect(acks).toHaveLength(4);
      expect(acks[3]).toMatchObject({ ok: false, error: { code: "not_found" } });
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(keyV2);

      // 5. delete_custom_provider match -> removes binding, orphaned HUB_CLAUDE_* secret, and liveEnv
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_claude_del_ok" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_claude_del_ok", {
            op: "delete_custom_provider",
            providerID: "deepseek-anthropic",
          }),
        },
      );
      expect(acks).toHaveLength(5);
      expect(acks[4].ok).toBe(true);
      expect(acks[4].data.deleted).toBe(true);
      expect(acks[4].data.removedEnvNames).toEqual(["HUB_CLAUDE_DEEPSEEK_ANTHROPIC_API_KEY"]);
      expect(projectOpenCodeV2CustomProviderApplyHint(acks[4].data.apply)).not.toBeNull();
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(liveEnv.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(readClaudeHubProviderState(workDir, { runtimeEnv: liveEnv })).toBeNull();
      expect(changedStates[changedStates.length - 1]).toBeNull();
      expect(logs.join("\n")).not.toContain(keyV1);
      expect(logs.join("\n")).not.toContain(keyV2);
      expect(warns.join("\n")).not.toContain(keyV1);
      expect(warns.join("\n")).not.toContain(keyV2);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("#6099 end-to-end Vault secretKeyRef hot-apply + hotSecretsController rotation & revocation without restart", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-claude-vault-hot-"));
    chmodSync(workDir, 0o700);
    const nodeId = "node_claude_vault_1";
    const networkId = "net_vault_1";
    writeFileSync(
      join(workDir, "config.json"),
      JSON.stringify({
        alias: "claude-vault",
        node_id: nodeId,
        network_id: networkId,
        runtime: "claude-agent-sdk",
      }),
      { mode: 0o600 },
    );

    const vaultV1 = "sk-ant-vault-grant-v1-112233";
    const vaultV2 = "sk-ant-vault-grant-v2-445566";
    operateNodeSecrets(workDir, {
      request_id: `nsk_${randomUUID()}`,
      network_id: networkId,
      daemon_node_id: null,
      node_id: nodeId,
      action: "put",
      key: "DEEPSEEK_ANTHROPIC_KEY",
      value: vaultV1,
      revision: 0,
    });

    const liveEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const bootOuter = new Set(Object.keys(liveEnv));
    const bootShadowed = computeBootShadowedKeys({ initialEnvKeys: bootOuter, configEnv: null });
    const hotCtrl = createHotSecretController({
      nodeDir: workDir,
      env: liveEnv,
      shadowedKeys: bootShadowed,
      outerEnvKeys: bootOuter,
      configEnv: null,
      initialManagedKeys: ["DEEPSEEK_ANTHROPIC_KEY"],
      hotCapable: true,
      isBusy: () => false,
    });

    const acks: any[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_vault_1") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          request_id: "ocp_vault_1",
          network_id: networkId,
          target_node_id: nodeId,
          target_alias: "claude-vault",
          op: "apply_hub_provider",
          payload: {
            op: "apply_hub_provider",
            hubProviderId: "deepseek-vault",
            hubProvider: {
              id: "deepseek-vault",
              label: "DeepSeek Vault",
              protocol: "anthropic-messages",
              baseUrl: "https://api.deepseek.com/anthropic",
              models: ["deepseek/deepseek-chat"],
              secretKeyRef: "DEEPSEEK_ANTHROPIC_KEY",
              revision: 3,
            },
            apiKey: "",
          },
        });
      }
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_vault_1/ack") && init?.method === "POST") {
        acks.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, request_id: "ocp_vault_1", status: "succeeded" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_vault_1" },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_vault",
          selfNodeId: nodeId,
          selfAlias: "claude-vault",
          selfRuntime: "claude",
          isHostSupervisor: false,
          nodeWorkDir: workDir,
          cwd: workDir,
          liveEnv,
          log: () => {},
          warn: () => {},
          fetchImpl: mockFetch,
          onClaudeHubProviderChanged: () => {
            const reloaded = JSON.parse(readFileSync(join(workDir, "config.json"), "utf8"));
            hotCtrl.refreshConfigEnv(reloaded.env ?? null);
          },
        },
      );

      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);
      expect(existsSync(join(workDir, "secrets.env"))).toBe(false); // zero disk plaintext in Vault mode
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(vaultV1);
      expect(readClaudeHubProviderState(workDir, { runtimeEnv: liveEnv })).toMatchObject({
        id: "deepseek-vault",
        secretKeyRef: "DEEPSEEK_ANTHROPIC_KEY",
        credentialPresent: true,
        credentialSource: "vault_grant",
      });

      // Vault rotates DEEPSEEK_ANTHROPIC_KEY -> hotSecretsController propagates to ANTHROPIC_AUTH_TOKEN live
      operateNodeSecrets(workDir, {
        request_id: `nsk_${randomUUID()}`,
        network_id: networkId,
        daemon_node_id: null,
        node_id: nodeId,
        action: "put",
        key: "DEEPSEEK_ANTHROPIC_KEY",
        value: vaultV2,
        revision: 1,
      });
      const actRotate = await hotCtrl.applyAfterPersist({ action: "put", key: "DEEPSEEK_ANTHROPIC_KEY" });
      expect(actRotate).toBe("hot_applied");
      expect(liveEnv.DEEPSEEK_ANTHROPIC_KEY).toBe(vaultV2);
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(vaultV2);

      // Vault revokes DEEPSEEK_ANTHROPIC_KEY -> ANTHROPIC_AUTH_TOKEN removed live & state reports missing
      operateNodeSecrets(workDir, {
        request_id: `nsk_${randomUUID()}`,
        network_id: networkId,
        daemon_node_id: null,
        node_id: nodeId,
        action: "delete",
        key: "DEEPSEEK_ANTHROPIC_KEY",
        revision: 2,
      });
      const actDelete = await hotCtrl.applyAfterPersist({ action: "delete", key: "DEEPSEEK_ANTHROPIC_KEY" });
      expect(actDelete).toBe("hot_applied");
      expect(liveEnv.DEEPSEEK_ANTHROPIC_KEY).toBeUndefined();
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(readClaudeHubProviderState(workDir, { runtimeEnv: liveEnv })).toMatchObject({
        id: "deepseek-vault",
        credentialPresent: false,
        credentialSource: "missing",
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("#6099 doorbell rollback preserves prior secrets.env, config.json, and liveEnv when config write fails", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-claude-rollback-"));
    chmodSync(workDir, 0o700);
    const prevKey = "sk-ant-old-stable-key-123456";
    const nextKey = "sk-ant-new-failing-key-987654";
    const initialConfig = JSON.stringify(
      {
        alias: "claude-rb",
        node_id: "node_claude_rb",
        runtime: "claude-agent-sdk",
        model: "claude-sonnet-4-5",
        env: { ANTHROPIC_BASE_URL: "https://old.example/anthropic" },
      },
      null,
      2,
    );
    const initialSecrets = `HUB_CLAUDE_DEEPSEEK_API_KEY=${prevKey}\n`;
    writeFileSync(join(workDir, "config.json"), initialConfig, { mode: 0o600 });
    writeFileSync(join(workDir, "secrets.env"), initialSecrets, { mode: 0o600 });

    const liveEnv: NodeJS.ProcessEnv = {
      ANTHROPIC_BASE_URL: "https://old.example/anthropic",
      ANTHROPIC_AUTH_TOKEN: prevKey,
    };
    const acks: any[] = [];
    let changedCalls = 0;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_rb_1") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          request_id: "ocp_rb_1",
          network_id: "net_1",
          target_node_id: "node_claude_rb",
          target_alias: "claude-rb",
          op: "apply_hub_provider",
          payload: {
            op: "apply_hub_provider",
            hubProviderId: "deepseek",
            hubProvider: {
              id: "deepseek",
              label: "DeepSeek",
              protocol: "anthropic-messages",
              baseUrl: "https://api.deepseek.com/anthropic",
              models: ["deepseek/deepseek-chat"],
            },
            apiKey: nextKey,
          },
        });
      }
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_rb_1/ack") && init?.method === "POST") {
        acks.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, request_id: "ocp_rb_1", status: "failed" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_rb_1" },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_rb",
          selfNodeId: "node_claude_rb",
          selfAlias: "claude-rb",
          selfRuntime: "claude",
          isHostSupervisor: false,
          nodeWorkDir: workDir,
          cwd: workDir,
          liveEnv,
          log: () => {},
          warn: () => {},
          fetchImpl: mockFetch,
          onClaudeHubProviderChanged: () => {
            changedCalls++;
          },
          writeFileAtomic: (_dir, filePath, content, label) => {
            if (label === "config.json") {
              throw new Error(`disk full while committing ${nextKey}`);
            }
            writeFileSync(filePath, content, { mode: 0o600 });
          },
        },
      );

      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ ok: false, error: { code: "unavailable" } });
      expect(JSON.stringify(acks[0])).not.toContain(nextKey);
      expect(JSON.stringify(acks[0])).not.toContain(prevKey);
      expect(readFileSync(join(workDir, "secrets.env"), "utf8")).toBe(initialSecrets);
      expect(readFileSync(join(workDir, "config.json"), "utf8")).toBe(initialConfig);
      expect(liveEnv.ANTHROPIC_BASE_URL).toBe("https://old.example/anthropic");
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(prevKey);
      expect(changedCalls).toBe(0);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("#6099 host_supervisor daemon applies Hub Provider to managed claude-agent-sdk child without mutating daemon env and rejects unsupported protocol", async () => {
    const daemonRoot = mkdtempSync(join(tmpdir(), "anet-claude-daemon-"));
    const childAlias = "claude-child";
    const childNodeId = "node_claude_child_1";
    const childNodeDir = join(daemonRoot, ".anet", "nodes", childAlias);
    mkdirSync(childNodeDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(childNodeDir, "config.json"),
      JSON.stringify({ node_id: childNodeId, runtime: "claude-agent-sdk" }),
      { mode: 0o600 },
    );

    const daemonEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const acks: any[] = [];
    const childSecret = "sk-ant-child-daemon-secret-778899";

    const makeFetch = (reqId: string, payload: any) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}`) && (!init?.method || init.method === "GET")) {
          return Response.json({
            ok: true,
            request_id: reqId,
            network_id: "net_1",
            target_node_id: childNodeId,
            target_alias: childAlias,
            op: payload.op,
            payload,
          });
        }
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}/ack`) && init?.method === "POST") {
          acks.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true, request_id: reqId, status: "succeeded" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

    try {
      // 1. Valid anthropic-messages apply via daemon -> writes child 0600 files, does NOT touch daemonEnv
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_cd_1" },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_daemon",
          selfNodeId: "node_daemon",
          selfAlias: "daemon-1",
          isHostSupervisor: true,
          nodeWorkDir: daemonRoot,
          cwd: daemonRoot,
          liveEnv: daemonEnv,
          log: () => {},
          warn: () => {},
          fetchImpl: makeFetch("ocp_cd_1", {
            op: "apply_hub_provider",
            hubProviderId: "minimax-anthropic",
            hubProvider: {
              id: "minimax-anthropic",
              label: "MiniMax Anthropic",
              protocol: "anthropic-messages",
              baseUrl: "https://api.minimaxi.com/anthropic",
              models: ["minimax/MiniMax-M2.5"],
            },
            apiKey: childSecret,
          }),
        },
      );
      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);
      expect(acks[0].data.hotApplied).toBe(false);
      expect(acks[0].data.runtimeApply).toMatchObject({
        strategy: "controlled_restart",
        requiresRestart: true,
      });
      expect(daemonEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(daemonEnv.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(readClaudeHubProviderState(childNodeDir)).toMatchObject({
        id: "minimax-anthropic",
        defaultModel: "minimax/MiniMax-M2.5",
        credentialPresent: true,
        credentialSource: "secrets_env",
      });

      // 2. Unsupported protocol (openai-responses) -> rejected cleanly with invalid_params & zero secret leak
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_cd_bad_proto" },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_daemon",
          selfNodeId: "node_daemon",
          selfAlias: "daemon-1",
          isHostSupervisor: true,
          nodeWorkDir: daemonRoot,
          cwd: daemonRoot,
          liveEnv: daemonEnv,
          log: () => {},
          warn: () => {},
          fetchImpl: makeFetch("ocp_cd_bad_proto", {
            op: "apply_hub_provider",
            hubProviderId: "openai-only",
            hubProvider: {
              id: "openai-only",
              label: "OpenAI Responses Only",
              protocol: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              models: ["openai/gpt-5.4"],
            },
            apiKey: childSecret,
          }),
        },
      );
      expect(acks).toHaveLength(2);
      expect(acks[1]).toMatchObject({ ok: false, error: { code: "invalid_params" } });
      expect(JSON.stringify(acks[1])).not.toContain(childSecret);
    } finally {
      rmSync(daemonRoot, { recursive: true, force: true });
    }
  });
});
