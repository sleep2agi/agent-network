// Browser requests used by the first-run guide, task board and user event stream.
// Simulate preflights explicitly since Bun's fetch does not enforce browser CORS.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const origin = "http://localhost:3000";
const dir = mkdtempSync(join(tmpdir(), "anet-workspace-cors-"));
process.env.COMMHUB_DB = join(dir, "hub.db");
process.env.COMMHUB_CORS_ORIGINS = origin;
let server: ReturnType<typeof import("./server.js").bootServer>;
let base: string, network: string, token: string;

beforeAll(async () => {
  const { register } = await import("./auth.js");
  const owner = register(`guide_${Date.now()}`, "ExampleDemo01!", undefined, "seed");
  expect(owner.ok).toBe(true);
  token = owner.token!;
  network = owner.network_id!;
  const { bootServer } = await import("./server.js");
  server = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  server?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function preflight(Origin: string, path: string, method: string, headers: string) {
  return fetch(base + path, { method: "OPTIONS", headers: {
    Origin, "Access-Control-Request-Method": method, "Access-Control-Request-Headers": headers,
  } });
}

test("web workspace accepts only known request headers from configured origins", async () => {
  for (const [path, method, names] of [
    ["/api/requirements", "POST", "authorization,content-type,x-anet-accept-columns"],
    ["/api/requirements", "GET", "authorization,if-none-match,x-anet-accept-columns"],
    ["/events/users/me", "GET", "authorization,cache-control"],
  ]) {
    const res = await preflight(origin, path, method, names);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    const allowed = res.headers.get("Access-Control-Allow-Headers")!.toLowerCase().split(/,\s*/);
    for (const header of names.split(",")) expect(allowed).toContain(header);
    expect(allowed).not.toContain("*");
    expect(res.headers.get("Access-Control-Allow-Methods")?.split(/,\s*/)).toContain(method);
    const extra = await preflight(origin, path, method, names + ",x-unrecognized");
    expect(extra.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).not.toContain("x-unrecognized");
    const blocked = await preflight("https://other.invalid", path, method, names);
    expect(blocked.headers.get("Access-Control-Allow-Origin") || "").toBe("");
  }
});

test("web workspace can create and revalidate a task, then subscribe as its user", async () => {
  const headers = { Origin: origin, Authorization: "Bearer " + token, "X-ANet-Accept-Columns": "abandoned" };
  const create = await fetch(base + "/api/requirements", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ network_id: network, name: "First task" }),
  });
  expect(create.status).toBe(201);
  expect(create.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  const list = base + "/api/requirements?network_id=" + network;
  const res = await fetch(list, { headers });
  const etag = res.headers.get("ETag");
  expect(etag).toBeTruthy();
  expect(res.headers.get("Access-Control-Expose-Headers")?.toLowerCase()).toContain("etag");
  const next = await fetch(list, { headers: { ...headers, "If-None-Match": etag! } });
  expect(next.status).toBe(304);
  expect(next.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  const events = base + "/events/users/me?network_id=" + network;
  expect((await fetch(events, { headers: { Origin: origin } })).status).toBe(401);
  const stream = await fetch(events, { headers: { Origin: origin, Authorization: headers.Authorization, "Cache-Control": "no-cache" } });
  try {
    expect(stream.status).toBe(200);
    expect(stream.headers.get("Content-Type")).toContain("text/event-stream");
    expect(stream.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  } finally { await stream.body?.cancel(); }
});
