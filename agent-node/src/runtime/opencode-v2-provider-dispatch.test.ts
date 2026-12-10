// #6074 (#6072 PR2) — Unit tests for agent-node OpenCode V2 Provider doorbell dispatcher.
import { describe, expect, test } from "bun:test";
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
});
