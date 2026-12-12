/** #5367: preserve full detail responses even if a client appends its list defaults. */
export function isLightNodeList(method: string, query: URLSearchParams): boolean {
  return method === "GET" && query.get("light") === "1" && !query.has("node_id") && !query.has("alias");
}
