// #6074 (#6072 PR2) & #6082 (#6072 PR3b) — Unit tests for agent-node OpenCode V2 Provider doorbell dispatcher.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleOpenCodeV2ProviderDoorbell } from "./opencode-v2-provider-dispatch";
import { OpenCodeV2ProviderError } from "./opencode-v2-provider-client";
import type { OpenCodeV2ProviderCatalogSnapshot } from "../shared/opencode-v2-provider-contract";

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
});
