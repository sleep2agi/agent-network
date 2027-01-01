// Per node process. Never write the lease into process.env, the profile or dotenv.
export function createEmployeeEnvironment() {
  let lease: { hub: string; parent: string; token: string; expires: number } | undefined;
  let pending: Promise<void> | undefined;
  return async (base: NodeJS.ProcessEnv, hubUrl: string, parent: string) => {
    const url = new URL(hubUrl);
    const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (
      (!local && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !parent.startsWith("ntok_")
    )
      throw new Error("企业节点需要 HTTPS Hub 和已绑定的节点凭据");
    const hub = url.href.replace(/\/+$/, "");
    const refresh = async () => {
      const res = await fetch(hub + "/api/plan/employee/lease", {
        method: "POST",
        headers: { Authorization: "Bearer " + parent },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`企业额度授权失败 (HTTP ${res.status})，请检查 anet enterprise status`);
      const data = (await res.json()) as { ok: boolean; token: string; expires_at: number };
      if (
        !data.ok ||
        !/^anet_plan_[a-f0-9]{8}_[a-f0-9]{32}$/.test(data.token) ||
        !Number.isSafeInteger(data.expires_at) ||
        data.expires_at <= Date.now() + 300000
      )
        throw new Error("企业额度凭据无效");
      lease = { hub, parent, token: data.token, expires: data.expires_at };
    };
    while (!lease || lease.parent !== parent || lease.hub !== hub || lease.expires <= Date.now() + 300000) {
      pending ??= refresh().finally(() => {
        pending = undefined;
      });
      await pending;
    }
    const env = { ...base };
    for (const key of Object.keys(env)) {
      if (/^(ANTHROPIC_|CLAUDE_CODE_(USE_|OAUTH_|API_KEY|CUSTOM_HEADERS|AWS_|VERTEX_|BEDROCK_))/i.test(key))
        delete env[key];
    }
    env.ANTHROPIC_BASE_URL = hub + "/api/plan";
    env.ANTHROPIC_AUTH_TOKEN = lease.token;
    return env;
  };
}
export const employeeEnvironment = createEmployeeEnvironment();
