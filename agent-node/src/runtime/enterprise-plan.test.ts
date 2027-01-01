import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { maskSecretsInText } from "../outbound-secret-mask";
import { createEmployeeEnvironment } from "./enterprise-plan";

test("Claude SDK gets only the scoped Hub lease, concurrent turns share renewal", async () => {
  const parent = "ntok_" + randomUUID();
  const virtual = "anet_plan_" + randomBytes(4).toString("hex") + "_" + randomBytes(16).toString("hex");
  expect(maskSecretsInText(virtual).masked.includes(virtual)).toBe(false);
  let count = 0;
  const hub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      count++;
      if (
        req.method !== "POST" ||
        new URL(req.url).pathname !== "/api/plan/employee/lease" ||
        req.headers.get("Authorization") !== "Bearer " + parent
      )
        return new Response(null, { status: 403 });
      return Response.json({ ok: true, token: virtual, expires_at: Date.now() + 3600000 });
    },
  });
  const base = {
    PATH: "safe",
    ANTHROPIC_API_KEY: randomUUID(),
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_OAUTH_TOKEN: randomUUID(),
    ANTHROPIC_BASE_URL: "https://example.invalid",
  };
  const environment = createEmployeeEnvironment();
  try {
    const pair = await Promise.all([1, 2].map(() => environment(base, hub.url.origin, parent)));
    for (const env of pair) {
      expect(Object.keys(env).sort()).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "PATH"]);
      expect(env.ANTHROPIC_BASE_URL).toBe(hub.url.origin + "/api/plan");
      expect(env.ANTHROPIC_AUTH_TOKEN === virtual).toBe(true);
    }
    expect(count).toBe(1);
    expect(base.ANTHROPIC_BASE_URL).toBe("https://example.invalid");
    await expect(environment(base, hub.url.origin, "ntok_" + randomUUID())).rejects.toThrow("403");
    await expect(environment(base, hub.url.origin, "utok_" + randomUUID())).rejects.toThrow("HTTPS");
    await expect(environment(base, "http://example.invalid", parent)).rejects.toThrow("HTTPS");
    expect(count).toBe(2);
  } finally {
    hub.stop(true);
  }
});
