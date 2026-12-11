import { describe, expect, test } from "bun:test";
import {
  createOpenCodeV2ProviderClient,
  executeOpenCodeV2ProviderOp,
  OpenCodeV2ProviderError,
  toOpenCodeV2ProviderErrorPayload,
  type OpenCodeV2ProviderTarget,
} from "./opencode-v2-provider-client";
import {
  isSafeOpenCodePathSegment,
  OPENCODE_V2_CUSTOM_PROVIDER_OPS,
  OPENCODE_V2_NATIVE_PROVIDER_OPS,
  OPENCODE_V2_PROVIDER_OPS,
  sanitizeOpenCodeV2ProviderText,
} from "../shared/opencode-v2-provider-contract";

const BASIC_PASS = "s3cr3t-loopback-pass-98765";
const BASIC_AUTH = `Basic ${Buffer.from(`opencode:${BASIC_PASS}`).toString("base64")}`;
const WORKDIR = "/workspace/demo-project";
const wrap = (data: unknown, directory = WORKDIR) => ({ location: { directory }, data });

describe("#6073 OpenCode V2 Provider shared contract & redaction helpers", () => {
  test("path segment validator allows safe native IDs and blocks traversal, slashes, control chars and secret-shaped IDs", () => {
    expect(OPENCODE_V2_NATIVE_PROVIDER_OPS).toHaveLength(14);
    expect(OPENCODE_V2_CUSTOM_PROVIDER_OPS).toHaveLength(4);
    expect(OPENCODE_V2_PROVIDER_OPS).toHaveLength(18);
    for (const ok of ["openai", "azure-openai", "cred_01JABC", "attempt:123", "org.provider@v2"]) {
      expect(isSafeOpenCodePathSegment(ok)).toBe(true);
    }
    for (const bad of ["", ".", "..", "../credential", "a/b", "a\\b", "foo..bar", "id?x=1", "id%2f1", "id\nnext", "sk-liveSecret123456"]) {
      expect(isSafeOpenCodePathSegment(bad)).toBe(false);
    }
  });

  test("sanitizeOpenCodeV2ProviderText redacts secrets BEFORE truncating and never leaks across boundary", () => {
    const secret = "sk-BoundarySecretValue999999999";
    const raw = `${"a".repeat(35)}${secret} trailing detail`;
    const out = sanitizeOpenCodeV2ProviderText(raw, { maxChars: 42, knownSecrets: ["myPlainPass"] });
    expect(out).not.toContain("sk-");
    expect(out).not.toContain("BoundarySecret");
    expect(out.endsWith("…")).toBe(true);
    expect(Array.from(out).length).toBeLessThanOrEqual(42);
  });
});

describe("#6073 OpenCode V2 Provider loopback client end-to-end (mock HTTP server)", () => {
  test("covers all 14 operations, 332 built-in providers, dynamic Form.Fields, credential CRUD and post-mutation catalog refresh", async () => {
    const calls: string[] = [];
    let catalogVersion = 1;
    let activeCredId = "cred_openai_1";
    let credLabel = "Work OpenAI";

    const builtInIntegrations = [
      {
        id: "openai",
        name: "OpenAI",
        methods: [
          {
            type: "key",
            id: "api-key",
            label: "API Key",
            form: {
              fields: [
                {
                  name: "organization",
                  label: "Organization ID",
                  description: "Optional org header",
                  placeholder: "org-...",
                  type: "text",
                  required: false,
                },
                {
                  name: "region",
                  label: "Region",
                  type: "select",
                  default: "us",
                  options: [{ value: "us", label: "US" }, { value: "eu", label: "EU" }],
                },
              ],
            },
          },
          {
            type: "oauth",
            id: "chatgpt-oauth",
            label: "ChatGPT Pro / Plus",
            form: { fields: [{ name: "workspace", label: "Workspace", required: false }] },
          },
          {
            type: "command",
            id: "codex-cli-login",
            label: "CLI Command Login",
          },
          {
            type: "env",
            id: "openai-env",
            label: "Environment",
            names: ["OPENAI_API_KEY", "BAD ENV NAME!"],
          },
        ],
        connections: [
          {
            id: "cred_openai_1",
            label: "Work OpenAI",
            method: "key",
            active: true,
            key: "sk-MUST-NEVER-LEAK-IN-CONNECTION",
            access: "ya29.MUST-NEVER-LEAK-ACCESS",
            refresh: "rt_MUST-NEVER-LEAK-REFRESH",
          },
        ],
      },
      {
        id: "azure",
        name: "Azure OpenAI",
        methods: [
          {
            type: "key",
            label: "Azure API Key",
            form: {
              fields: [
                { name: "resourceName", label: "Resource Name", required: true, placeholder: "my-azure-res" },
                { name: "apiKeyHint", label: "Secret Field", secret: true, default: "sk-never-copy-secret-default" },
              ],
            },
          },
        ],
        connections: [],
      },
      ...Array.from({ length: 330 }, (_, i) => ({
        id: `provider-${i + 1}`,
        name: `Provider ${i + 1}`,
        methods: [{ type: "key", label: "API Key" }],
        connections: [],
      })),
    ];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.headers.get("authorization") !== BASIC_AUTH) {
          return new Response("unauthorized", { status: 401 });
        }
        expect(req.headers.get("x-opencode-directory")).toBe(WORKDIR);
        const url = new URL(req.url);
        const key = `${req.method} ${url.pathname}`;
        calls.push(key);

        if (key === "GET /api/integration") return Response.json(wrap(builtInIntegrations));
        if (key === "GET /api/integration/azure") return Response.json(wrap(builtInIntegrations[1]));
        if (key === "GET /api/provider") {
          return Response.json(wrap([
            { id: "openai", activation: "enabled", headers: { Authorization: "Bearer sk-provider-secret" } },
            { id: "azure", activation: "auto" },
          ]));
        }
        if (key === "GET /api/model") {
          return Response.json(wrap([
            { providerID: "openai", id: "gpt-5.4", variants: [{ id: "high" }, { id: "max" }] },
            { providerID: "openai", id: "gpt-5.4-mini" },
            ...(catalogVersion >= 2 ? [{ providerID: "azure", id: "gpt-4o-deploy" }] : []),
          ]));
        }
        if (key === "GET /api/model/default") {
          return Response.json(wrap({ providerID: "openai", id: "gpt-5.4" }));
        }
        if (key === "GET /api/credential") {
          return Response.json(wrap([
            {
              id: "cred_openai_1",
              integrationID: "openai",
              label: credLabel,
              active: activeCredId === "cred_openai_1",
              methodType: "key",
              methodID: "api-key",
              key: "sk-CREDENTIAL-RAW-KEY-99999",
              access: "ya29.CREDENTIAL-RAW-ACCESS-99999",
              refresh: "refresh-token-RAW-99999",
              password: "raw-password-99999",
              authorization: "Bearer raw-bearer-99999",
              configuration: {
                resourceName: "prod-east",
                apiKey: "sk-CONFIG-SECRET-99999",
                secretHeader: "top-secret-header",
                region: "us-east-1",
              },
              createdAt: "2026-12-10T00:00:00Z",
            },
            {
              id: "cred_openai_2",
              integrationID: "openai",
              label: "Personal OAuth",
              active: activeCredId === "cred_openai_2",
              methodType: "oauth",
              methodID: "chatgpt-oauth",
              accessToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.secretSignature999",
              refreshToken: "rt_personal_secret_999",
            },
          ]));
        }

        if (key === "POST /api/integration/azure/connect/key") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body).toEqual({
            key: "sk-azure-input-secret-123456",
            answer: { resourceName: "my-azure-res" },
            label: "Azure Prod",
          });
          catalogVersion = 2;
          return Response.json(wrap({
            id: "cred_azure_1",
            integrationID: "azure",
            label: "Azure Prod",
            active: true,
            methodType: "key",
            key: "sk-azure-input-secret-123456",
            configuration: { resourceName: "my-azure-res", clientSecret: "never-leak-this" },
          }));
        }

        if (key === "POST /api/integration/openai/connect/oauth") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body).toEqual({ methodID: "chatgpt-oauth", label: "Team OAuth" });
          return Response.json(wrap({
            attemptID: "oauth_att_1",
            status: "awaiting_user",
            methodID: "chatgpt-oauth",
            mode: "device",
            url: "https://auth.openai.com/authorize?client_id=abc&access_token=SHOULD_STRIP&state=xyz#access_token=frag_strip",
            userCode: "WXYZ-1234",
            instructions: "Open browser and enter code WXYZ-1234",
            code_verifier: "pkce-secret-verifier-999",
            client_secret: "oauth-client-secret-999",
            expiresAt: "2026-12-10T02:00:00Z",
          }));
        }
        if (key === "GET /api/integration/openai/connect/oauth/oauth_att_1") {
          return Response.json(wrap({
            attemptID: "oauth_att_1",
            status: "polling",
            access: "ya29.POLLING-SECRET",
            refresh: "rt_POLLING-SECRET",
          }));
        }
        if (key === "POST /api/integration/openai/connect/oauth/oauth_att_1/complete") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body).toEqual({ code: "auth-code-secret-777", label: "Team OAuth" });
          return Response.json(wrap({
            attemptID: "oauth_att_1",
            status: "completed",
            code: "auth-code-secret-777",
            access_token: "ya29.COMPLETE-SECRET",
            refresh_token: "rt_COMPLETE-SECRET",
            credential: {
              id: "cred_openai_oauth_3",
              integrationID: "openai",
              label: "Team OAuth",
              active: true,
              methodType: "oauth",
              access: "ya29.COMPLETE-CRED-SECRET",
              refresh: "rt_COMPLETE-CRED-SECRET",
            },
          }));
        }
        if (key === "DELETE /api/integration/openai/connect/oauth/oauth_att_1") {
          return new Response(null, { status: 204 });
        }

        if (key === "POST /api/integration/openai/connect/command") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body).toEqual({ methodID: "codex-cli-login" });
          return Response.json(wrap({
            attemptID: "cmd_att_1",
            status: "running",
            methodID: "codex-cli-login",
            command: "codex login --device-auth",
            url: "https://auth.openai.com/codex/device",
            userCode: "CMD-9988",
            output: "Opening auth flow; token=sk-command-output-leak-999",
          }));
        }
        if (key === "GET /api/integration/openai/connect/command/cmd_att_1") {
          return Response.json(wrap({
            attemptID: "cmd_att_1",
            status: "completed",
            credential: {
              id: "cred_cmd_1",
              integrationID: "openai",
              label: "CLI Account",
              active: true,
              methodType: "command",
              token: "sk-cmd-cred-leak",
            },
          }));
        }
        if (key === "DELETE /api/integration/openai/connect/command/cmd_att_1") {
          return new Response(null, { status: 204 });
        }

        if (key === "PATCH /api/credential/cred_openai_1") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body).toEqual({ label: "Primary Work" });
          credLabel = "Primary Work";
          return Response.json(wrap({
            id: "cred_openai_1",
            integrationID: "openai",
            label: credLabel,
            active: true,
            methodType: "key",
            key: "sk-RENAME-RAW-KEY",
          }));
        }
        if (key === "POST /api/credential/cred_openai_2/activate") {
          activeCredId = "cred_openai_2";
          return Response.json(wrap({
            id: "cred_openai_2",
            integrationID: "openai",
            label: "Personal OAuth",
            active: true,
            methodType: "oauth",
            refresh: "rt_ACTIVATE-RAW-REFRESH",
          }));
        }
        if (key === "DELETE /api/credential/cred_openai_2") {
          return new Response(null, { status: 204 });
        }

        return new Response("not found", { status: 404 });
      },
    });

    try {
      const target: OpenCodeV2ProviderTarget = {
        url: `http://127.0.0.1:${server.port}`,
        authorization: BASIC_AUTH,
        directory: WORKDIR,
        scope: { networkId: "net_1", daemonId: "daemon_1", directory: WORKDIR },
      };
      const client = createOpenCodeV2ProviderClient(target);

      // 1. list_integrations (332 built-in providers, merged credentials, modelCount, Form.Fields)
      const list = await client.listIntegrations();
      expect(list.degraded).toBeUndefined();
      expect(list.integrations).toHaveLength(332);
      const openai = list.integrations.find((i) => i.id === "openai")!;
      expect(openai.name).toBe("OpenAI");
      expect(openai.activation).toBe("enabled");
      expect(openai.modelCount).toBe(2);
      expect(openai.connections.map((c) => c.id)).toEqual(["cred_openai_1", "cred_openai_2"]);
      expect(openai.methods.map((m) => m.type)).toEqual(["key", "oauth", "command", "env"]);
      const keyMethod = openai.methods[0]!;
      expect(keyMethod.type === "key" && keyMethod.form?.fields.map((f) => f.name)).toEqual(["organization", "region"]);
      const envMethod = openai.methods[3]!;
      expect(envMethod.type === "env" && envMethod.names).toEqual(["OPENAI_API_KEY"]);
      expect(JSON.stringify(list)).not.toContain("sk-MUST-NEVER-LEAK");
      expect(JSON.stringify(list)).not.toContain("ya29.MUST-NEVER-LEAK");
      expect(JSON.stringify(list)).not.toContain("sk-provider-secret");

      // 2. get_integration (Azure dynamic Form.Fields, secret default stripped)
      const azureRes = await client.getIntegration("azure");
      expect(azureRes.integration.id).toBe("azure");
      const azureMethod = azureRes.integration.methods[0]!;
      expect(azureMethod.type === "key" && azureMethod.form?.fields[0]).toEqual({
        name: "resourceName",
        label: "Resource Name",
        placeholder: "my-azure-res",
        required: true,
      });
      expect(azureMethod.type === "key" && azureMethod.form?.fields[1]?.secret).toBe(true);
      expect(azureMethod.type === "key" && azureMethod.form?.fields[1]?.defaultValue).toBeUndefined();
      expect(JSON.stringify(azureRes)).not.toContain("sk-never-copy-secret-default");

      // 3. connect_key (+ automatic catalog refresh!)
      const connected = await client.connectKey({
        integrationID: "azure",
        key: "sk-azure-input-secret-123456",
        answer: { resourceName: "my-azure-res" },
        label: "Azure Prod",
      });
      expect(connected.connected).toBe(true);
      expect(connected.credential?.id).toBe("cred_azure_1");
      expect(connected.credential?.configuration).toEqual({ resourceName: "my-azure-res" });
      expect(connected.catalog?.models.some((m) => m.providerId === "azure" && m.id === "gpt-4o-deploy")).toBe(true);
      expect(JSON.stringify(connected)).not.toContain("sk-azure-input-secret-123456");
      expect(JSON.stringify(connected)).not.toContain("never-leak-this");

      // 4-7. OAuth start / status / complete (+ catalog refresh) / cancel
      const oauthStart = await client.oauthStart({ integrationID: "openai", methodID: "chatgpt-oauth", label: "Team OAuth" });
      expect(oauthStart.attempt.attemptID).toBe("oauth_att_1");
      expect(oauthStart.attempt.userCode).toBe("WXYZ-1234");
      expect(oauthStart.attempt.url).toBe("https://auth.openai.com/authorize?client_id=abc&state=xyz");
      expect(JSON.stringify(oauthStart)).not.toContain("SHOULD_STRIP");
      expect(JSON.stringify(oauthStart)).not.toContain("frag_strip");
      expect(JSON.stringify(oauthStart)).not.toContain("pkce-secret");
      expect(JSON.stringify(oauthStart)).not.toContain("oauth-client-secret");

      const oauthStatus = await client.oauthStatus("openai", "oauth_att_1");
      expect(oauthStatus.attempt.status).toBe("polling");
      expect(JSON.stringify(oauthStatus)).not.toContain("ya29.POLLING");
      expect(JSON.stringify(oauthStatus)).not.toContain("rt_POLLING");

      const oauthDone = await client.oauthComplete({
        integrationID: "openai",
        attemptID: "oauth_att_1",
        code: "auth-code-secret-777",
        label: "Team OAuth",
      });
      expect(oauthDone.completed).toBe(true);
      expect(oauthDone.credential?.id).toBe("cred_openai_oauth_3");
      expect(oauthDone.catalog?.models.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(oauthDone)).not.toContain("auth-code-secret-777");
      expect(JSON.stringify(oauthDone)).not.toContain("ya29.COMPLETE");
      expect(JSON.stringify(oauthDone)).not.toContain("rt_COMPLETE");

      const oauthCancel = await client.oauthCancel("openai", "oauth_att_1");
      expect(oauthCancel).toEqual({ integrationID: "openai", attemptID: "oauth_att_1", cancelled: true });

      // 8-10. Command start / status / cancel
      const cmdStart = await client.commandStart({ integrationID: "openai", methodID: "codex-cli-login" });
      expect(cmdStart.attempt.attemptID).toBe("cmd_att_1");
      expect(cmdStart.attempt.userCode).toBe("CMD-9988");
      expect(cmdStart.attempt.output).not.toContain("sk-command-output-leak-999");

      const cmdStatus = await client.commandStatus("openai", "cmd_att_1");
      expect(cmdStatus.attempt.status).toBe("completed");
      expect(cmdStatus.attempt.credential?.id).toBe("cred_cmd_1");
      expect(JSON.stringify(cmdStatus)).not.toContain("sk-cmd-cred-leak");

      const cmdCancel = await client.commandCancel("openai", "cmd_att_1");
      expect(cmdCancel).toEqual({ integrationID: "openai", attemptID: "cmd_att_1", cancelled: true });

      // 11-14. Credential list / rename / activate (+ catalog) / delete (+ catalog)
      const creds = await client.listCredentials();
      expect(creds.credentials).toHaveLength(2);
      expect(creds.credentials[0]?.configuration).toEqual({ resourceName: "prod-east", region: "us-east-1" });
      expect(creds.credentials[0]?.configKeys).toEqual(["resourceName", "region"]);
      const credsJson = JSON.stringify(creds);
      for (const leaked of [
        "sk-CREDENTIAL-RAW-KEY-99999",
        "ya29.CREDENTIAL-RAW-ACCESS-99999",
        "refresh-token-RAW-99999",
        "raw-password-99999",
        "raw-bearer-99999",
        "sk-CONFIG-SECRET-99999",
        "top-secret-header",
        "eyJhbGciOiJIUzI1NiJ9",
        "rt_personal_secret_999",
      ]) {
        expect(credsJson).not.toContain(leaked);
      }

      const renamed = await client.renameCredential("cred_openai_1", "Primary Work");
      expect(renamed.credential.label).toBe("Primary Work");
      expect(JSON.stringify(renamed)).not.toContain("sk-RENAME-RAW-KEY");

      const activated = await client.activateCredential("cred_openai_2");
      expect(activated.activated).toBe(true);
      expect(activated.credential?.active).toBe(true);
      expect(activated.catalog?.models.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(activated)).not.toContain("rt_ACTIVATE-RAW-REFRESH");

      const deleted = await client.deleteCredential("cred_openai_2");
      expect(deleted.deleted).toBe(true);
      expect(deleted.catalog?.models.length).toBeGreaterThanOrEqual(3);

      expect(calls).toContain("GET /api/integration");
      expect(calls).toContain("POST /api/integration/azure/connect/key");
      expect(calls).toContain("DELETE /api/credential/cred_openai_2");
    } finally {
      server.stop(true);
    }
  });

  test("list_integrations degrades gracefully when optional provider/credential/model endpoints fail, and cold-start catalog failure never fails a mutation", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/api/integration") {
          return Response.json(wrap([{ id: "deepseek", name: "DeepSeek", methods: [{ type: "key" }], connections: [], modelCount: 2 }]));
        }
        if (req.method === "POST" && url.pathname === "/api/integration/deepseek/connect/key") {
          return Response.json(wrap({ id: "cred_ds_1", integrationID: "deepseek", active: true }));
        }
        if (req.method === "POST" && url.pathname === "/api/integration/deepseek/connect/oauth/att_pending/complete") {
          return Response.json(wrap({ attemptID: "att_pending", status: "pending" }));
        }
        // Optional endpoints & catalog endpoints temporarily failing during cold start
        return new Response("cold start", { status: 503 });
      },
    });

    try {
      const target: OpenCodeV2ProviderTarget = {
        url: `http://127.0.0.1:${server.port}`,
        authorization: BASIC_AUTH,
        directory: WORKDIR,
      };
      const list = await executeOpenCodeV2ProviderOp(target, { op: "list_integrations" });
      expect(list.data.integrations).toHaveLength(1);
      expect(list.data.integrations[0]?.id).toBe("deepseek");
      expect(list.data.integrations[0]?.modelCount).toBe(2);
      expect(list.data.degraded).toEqual(["provider", "credential", "model"]);

      // Mutation succeeds even though catalog refresh returns 503
      const conn = await executeOpenCodeV2ProviderOp(target, {
        op: "connect_key",
        integrationID: "deepseek",
        key: "sk-deepseek-test-123456",
      });
      expect(conn.data.connected).toBe(true);
      expect(conn.data.credential?.id).toBe("cred_ds_1");
      expect(conn.data.catalog).toBeUndefined();

      // Incomplete oauth_complete response does not falsely fabricate a credential or completed=true
      const pendingOauth = await executeOpenCodeV2ProviderOp(target, {
        op: "oauth_complete",
        integrationID: "deepseek",
        attemptID: "att_pending",
      });
      expect(pendingOauth.data.completed).toBe(false);
      expect(pendingOauth.data.credential).toBeUndefined();
      expect(pendingOauth.data.attempt?.status).toBe("pending");
    } finally {
      server.stop(true);
    }
  });

  test("upstream 4xx/5xx error messages never leak API keys, Basic auth headers, passwords, or OAuth tokens", async () => {
    const submittedKey = "sk-live-secret-echoed-by-upstream-999999";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/connect/key")) {
          return Response.json(
            {
              error: `Invalid key ${submittedKey}; auth=${BASIC_AUTH}; pass=${BASIC_PASS}; access_token=ya29.echo_secret_123`,
            },
            { status: 400 },
          );
        }
        if (url.pathname.endsWith("/not-found")) return Response.json({ message: "missing" }, { status: 404 });
        if (url.pathname.endsWith("/conflict")) return Response.json({ message: "duplicate" }, { status: 409 });
        if (url.pathname.endsWith("/ratelimit")) return Response.json({ message: "slow down" }, { status: 429 });
        if (url.pathname.endsWith("/boom")) return new Response("internal error sk-500-secret-123456", { status: 502 });
        return new Response("forbidden", { status: 403 });
      },
    });

    try {
      const target: OpenCodeV2ProviderTarget = {
        url: `http://127.0.0.1:${server.port}`,
        authorization: BASIC_AUTH,
        directory: WORKDIR,
      };

      let caught: unknown;
      try {
        await executeOpenCodeV2ProviderOp(target, {
          op: "connect_key",
          integrationID: "openai",
          key: submittedKey,
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(OpenCodeV2ProviderError);
      const err = caught as OpenCodeV2ProviderError;
      expect(err.code).toBe("bad_request");
      expect(err.httpStatus).toBe(400);
      for (const secret of [submittedKey, BASIC_AUTH, BASIC_PASS, "ya29.echo_secret_123"]) {
        expect(err.message).not.toContain(secret);
      }
      const wireErr = toOpenCodeV2ProviderErrorPayload(err);
      expect(wireErr.code).toBe("bad_request");
      expect(wireErr.message).not.toContain(submittedKey);

      await expect(executeOpenCodeV2ProviderOp(target, { op: "get_integration", integrationID: "not-found" }))
        .rejects.toMatchObject({ code: "not_found", httpStatus: 404 });
      await expect(executeOpenCodeV2ProviderOp(target, { op: "get_integration", integrationID: "conflict" }))
        .rejects.toMatchObject({ code: "conflict", httpStatus: 409 });
      await expect(executeOpenCodeV2ProviderOp(target, { op: "get_integration", integrationID: "ratelimit" }))
        .rejects.toMatchObject({ code: "rate_limited", httpStatus: 429 });

      let err502: OpenCodeV2ProviderError | null = null;
      try {
        await executeOpenCodeV2ProviderOp(target, { op: "get_integration", integrationID: "boom" });
      } catch (e) {
        err502 = e as OpenCodeV2ProviderError;
      }
      expect(err502?.code).toBe("upstream_error");
      expect(err502?.httpStatus).toBe(502);
      expect(err502?.message).not.toContain("sk-500-secret-123456");

      await expect(executeOpenCodeV2ProviderOp(target, { op: "list_credentials" }))
        .rejects.toMatchObject({ code: "unauthorized", httpStatus: 403 });
    } finally {
      server.stop(true);
    }
  });

  test("rejects non-loopback URLs, path traversal, non-ASCII directory, redirects, oversized bodies, timeouts and AbortSignal", async () => {
    for (const badUrl of [
      "https://example.com",
      "http://192.168.1.10:8080",
      "http://localhost:8080",
      "http://127.0.0.1:8080/api",
      "http://user:pass@127.0.0.1:8080",
      "http://127.0.0.1:8080/?q=1",
    ]) {
      await expect(
        executeOpenCodeV2ProviderOp({ url: badUrl, authorization: BASIC_AUTH }, { op: "list_credentials" }),
      ).rejects.toMatchObject({ code: "invalid_target" });
    }

    await expect(
      executeOpenCodeV2ProviderOp(
        { url: "http://127.0.0.1:9", authorization: BASIC_AUTH, directory: "/home/节点中文" },
        { op: "list_credentials" },
      ),
    ).rejects.toMatchObject({ code: "directory_not_ascii" });

    const dummyTarget: OpenCodeV2ProviderTarget = { url: "http://127.0.0.1:9", authorization: BASIC_AUTH };
    for (const badId of ["../credential", "openai/connect", "a\\b", "..", "%2e%2e", "sk-secret123456"]) {
      await expect(
        executeOpenCodeV2ProviderOp(dummyTarget, { op: "get_integration", integrationID: badId }),
      ).rejects.toMatchObject({ code: "invalid_params" });
      await expect(
        executeOpenCodeV2ProviderOp(dummyTarget, { op: "delete_credential", credentialID: badId }),
      ).rejects.toMatchObject({ code: "invalid_params" });
      await expect(
        executeOpenCodeV2ProviderOp(dummyTarget, { op: "oauth_status", integrationID: "openai", attemptID: badId }),
      ).rejects.toMatchObject({ code: "invalid_params" });
    }

    // Redirect, oversized, timeout, and AbortSignal against a real loopback mock server
    let mode: "redirect" | "oversized" | "hang" = "redirect";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        if (mode === "redirect") {
          return new Response(null, { status: 302, headers: { location: "https://evil.example.com" } });
        }
        if (mode === "oversized") {
          return new Response("x".repeat(4 * 1024 * 1024 + 32), { status: 200 });
        }
        return new Promise<Response>(() => {});
      },
    });

    try {
      const target: OpenCodeV2ProviderTarget = { url: `http://127.0.0.1:${server.port}`, authorization: BASIC_AUTH };

      await expect(executeOpenCodeV2ProviderOp(target, { op: "list_credentials" }))
        .rejects.toMatchObject({ code: "unavailable" });

      mode = "oversized";
      await expect(executeOpenCodeV2ProviderOp(target, { op: "list_credentials" }))
        .rejects.toMatchObject({ code: "too_large" });

      mode = "hang";
      const t0 = Date.now();
      await expect(executeOpenCodeV2ProviderOp(target, { op: "list_credentials" }, { timeoutMs: 40 }))
        .rejects.toMatchObject({ code: "timeout" });
      expect(Date.now() - t0).toBeLessThan(1_000);

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 25);
      await expect(executeOpenCodeV2ProviderOp(target, { op: "list_credentials" }, { timeoutMs: 5_000, signal: ac.signal }))
        .rejects.toMatchObject({ code: "aborted" });

      // Pre-aborted signal rejects immediately
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(executeOpenCodeV2ProviderOp(target, { op: "list_credentials" }, { signal: preAborted.signal }))
        .rejects.toMatchObject({ code: "aborted" });
    } finally {
      server.stop(true);
    }
  });

  test("#6074 PR1 review fixes: oauth_start/command_start redact secret answer values and unwrap { attempt } envelopes", async () => {
    const oauthSecret = "oauth-custom-client-secret-7788";
    const cmdSecret = "cmd-custom-auth-pass-9900";

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const key = `${req.method} ${url.pathname}`;
        if (key === "POST /api/integration/openai/connect/oauth") {
          return Response.json({
            data: {
              attempt: {
                attemptID: "att_wrapped_oauth",
                status: "pending",
                instructions: `Sign in (echo ${oauthSecret})`,
                url: "https://auth.openai.com/authorize?state=ok",
              },
            },
          });
        }
        if (key === "GET /api/integration/openai/connect/oauth/att_wrapped_oauth") {
          return Response.json({
            attempt: {
              attemptID: "att_wrapped_oauth",
              status: "completed",
            },
          });
        }
        if (key === "POST /api/integration/console/connect/command") {
          return Response.json({
            data: {
              attempt: {
                attemptID: "att_wrapped_cmd",
                status: "running",
                output: `echo ${cmdSecret}`,
              },
            },
          });
        }
        if (key === "GET /api/integration/console/connect/command/att_wrapped_cmd") {
          return Response.json({
            attempt: {
              attemptID: "att_wrapped_cmd",
              status: "succeeded",
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const client = createOpenCodeV2ProviderClient({
        url: `http://127.0.0.1:${server.port}`,
        authorization: BASIC_AUTH,
      });

      const oStart = await client.oauthStart({
        integrationID: "openai",
        answer: { clientSecret: oauthSecret },
      });
      expect(oStart.attempt.attemptID).toBe("att_wrapped_oauth");
      expect(oStart.attempt.instructions).not.toContain(oauthSecret);
      expect(oStart.attempt.instructions).toContain("[REDACTED]");

      const oStatus = await client.oauthStatus("openai", "att_wrapped_oauth");
      expect(oStatus.attempt.attemptID).toBe("att_wrapped_oauth");
      expect(oStatus.attempt.status).toBe("completed");

      const cStart = await client.commandStart({
        integrationID: "console",
        answer: { authPassword: cmdSecret },
      });
      expect(cStart.attempt.attemptID).toBe("att_wrapped_cmd");
      expect(cStart.attempt.output).not.toContain(cmdSecret);
      expect(cStart.attempt.output).toContain("[REDACTED]");

      const cStatus = await client.commandStatus("console", "att_wrapped_cmd");
      expect(cStatus.attempt.attemptID).toBe("att_wrapped_cmd");
      expect(cStatus.attempt.status).toBe("succeeded");
    } finally {
      server.stop(true);
    }
  });

  test("#6099 fallback /api/model catalog refresh preserves valid slash-namespaced models and filters malformed slash/traversal/control IDs", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const key = `${req.method} ${url.pathname}`;
        if (key === "POST /api/integration/openrouter/connect/key") {
          return Response.json({
            data: { credential: { id: "cred_or_1", integrationID: "openrouter", active: true } },
          });
        }
        if (key === "GET /api/model") {
          return Response.json({
            data: [
              { providerID: "openrouter", id: "anthropic/claude-sonnet-4-5", variants: ["high", "../bad"] },
              { providerID: "openrouter", id: "deepseek/deepseek-chat" },
              { providerID: "openrouter", id: "qwen/qwen3-coder" },
              { providerID: "openrouter", id: "/leading/slash" },
              { providerID: "openrouter", id: "trailing/slash/" },
              { providerID: "openrouter", id: "double//slash" },
              { providerID: "openrouter", id: "traversal/../etc" },
              { providerID: "openrouter", id: "dot/./seg" },
              { providerID: "openrouter", id: "ctrl\nchar" },
              { providerID: "../evil", id: "anthropic/claude-sonnet-4-5" },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      // Omit `directory` so tryRefreshCatalogAfterMutation exercises the `/api/model` fallback parser directly.
      const client = createOpenCodeV2ProviderClient({
        url: `http://127.0.0.1:${server.port}`,
        authorization: BASIC_AUTH,
      });
      const res = await client.connectKey({
        integrationID: "openrouter",
        key: "sk-or-test-key-123456",
      });
      expect(res.connected).toBe(true);
      expect(res.catalog?.models).toEqual([
        { providerId: "openrouter", id: "anthropic/claude-sonnet-4-5", variants: ["high"] },
        { providerId: "openrouter", id: "deepseek/deepseek-chat" },
        { providerId: "openrouter", id: "qwen/qwen3-coder" },
      ]);
    } finally {
      server.stop(true);
    }
  });
});
