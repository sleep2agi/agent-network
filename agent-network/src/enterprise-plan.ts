type Session = { hub?: string; token?: string; network_id?: string };
const usage =
  "anet enterprise status [user_id] | grant <user_id> <monthly_micro_usd> <model...> | revoke <user_id> | allow-node <user_id> <node_id> | revoke-node <user_id> <node_id>";

export function enterpriseHub(gc: Session) {
  if (!gc.hub || !gc.token?.startsWith("utok_")) throw new Error("请先执行 anet login");
  const url = new URL(gc.hub);
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
    throw new Error("企业 Hub 需要 HTTPS 或本机回环地址");
  return url.href.replace(/\/+$/, "");
}

export async function enterpriseCommand(gc: Session, args: string[]) {
  const [action, uid, amount, ...models] = args;
  const nodeAction = action === "allow-node" || action === "revoke-node";
  if (!(
    (nodeAction && uid && amount && args.length === 3) ||
    (action === "status" && args.length <= 2) ||
    (action === "revoke" && uid && args.length === 2) ||
    (action === "grant" && uid && /^\d+$/.test(amount) && Number.isSafeInteger(Number(amount)) && models.length)
  ))
    throw new Error(usage);
  const hub = enterpriseHub(gc);
  if (!gc.network_id) throw new Error("请先执行 anet network use <name>");
  const query = new URLSearchParams({ network_id: gc.network_id });
  if (uid) query.set("user_id", uid);
  if (nodeAction) query.set("node_id", amount);
  const res = await fetch(hub + "/api/plan/employee" + (nodeAction ? "/nodes?" : "?") + query, {
    method: action === "grant" || action === "allow-node" ? "PUT" : action === "status" ? "GET" : "DELETE",
    headers: { Authorization: "Bearer " + gc.token, "Content-Type": "application/json" },
    body:
      action === "allow-node"
        ? "{}"
        : action === "grant"
          ? JSON.stringify({ monthly_limit_micro_usd: Number(amount), models })
          : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`企业额度请求失败 (HTTP ${res.status})，请核对网络、权限和 Token Plan 授权`);
  const data = (await res.json()) as Record<string, unknown>;
  if (data.ok !== true) throw new Error("Hub 未确认企业额度操作");
  const {
    network_id,
    user_id,
    month,
    monthly_limit_micro_usd,
    spent_micro_usd,
    held_micro_usd,
    remaining_micro_usd,
    anthropic_models,
  } = data;
  return action === "status"
    ? {
        network_id,
        user_id,
        month,
        monthly_limit_micro_usd,
        spent_micro_usd,
        held_micro_usd,
        remaining_micro_usd,
        approved_node_ids: data.approved_node_ids,
        models: data.models,
        anthropic_models,
      }
    : { ok: true };
}
