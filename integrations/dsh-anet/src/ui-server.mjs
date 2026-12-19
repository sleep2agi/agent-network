// Loopback API for the Settings → Plugins → ANet card. The official client only
// exposes settings for a fixed namespace allowlist, so the card manages the
// node registry through this server instead of requiring a patched app.
import { createServer } from "node:http";

const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/;

/**
 * @param {{port?: number, listNodes: () => object, createNode: (draft: object) => Promise<object>,
 *   updateNode: (id: string, draft: object) => Promise<object>, deleteNode: (id: string) => Promise<object>,
 *   login: (draft: object) => Promise<object>, logout: () => object, account: () => object, projects: () => Promise<object>, sessions: () => Promise<object>, defaults: () => object, log?: (m: string) => void}} opts
 */
export function startConfigServer(opts) {
  const { port = 9460, listNodes, createNode, updateNode, deleteNode, login, logout, account, projects, sessions, defaults, log = () => {} } = opts;
  const server = createServer(async (req, res) => {
    const origin = req.headers.origin ?? "";
    const allowed = origin === "" || LOOPBACK_ORIGIN.test(origin);
    if (origin !== "" && LOOPBACK_ORIGIN.test(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "content-type");
    }
    if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
    if (!allowed) { json(res, 403, { ok: false, error: "origin not allowed" }); return; }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && url.pathname === "/nodes") {
        json(res, 200, { ok: true, ...listNodes(), defaults: defaults() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/account") {
        json(res, 200, { ok: true, ...account() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/logout") {
        json(res, 200, { ok: true, ...logout() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/sessions") {
        json(res, 200, { ok: true, ...(await sessions()) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/projects") {
        json(res, 200, { ok: true, ...(await projects()) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/login") {
        json(res, 200, { ok: true, ...(await login(await body(req))) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/nodes") {
        const draft = await body(req);
        json(res, 200, { ok: true, node: await createNode(draft) });
        return;
      }
      if (req.method === "PATCH" && url.pathname.startsWith("/nodes/")) {
        const id = decodeURIComponent(url.pathname.slice("/nodes/".length));
        json(res, 200, { ok: true, node: await updateNode(id, await body(req)) });
        return;
      }
      if (req.method === "DELETE" && url.pathname.startsWith("/nodes/")) {
        const id = decodeURIComponent(url.pathname.slice("/nodes/".length));
        json(res, 200, { ok: true, ...(await deleteNode(id)) });
        return;
      }
      json(res, 404, { ok: false, error: "not found" });
    } catch (error) {
      json(res, 400, { ok: false, error: error?.message ?? String(error) });
    }
  });
  server.on("error", (error) => log(`config UI server failed on 127.0.0.1:${port}: ${error.message}`));
  server.listen(port, "127.0.0.1", () => log(`config UI on http://127.0.0.1:${port}`));
  return {
    get port() {
      const address = server.address();
      return address && typeof address !== "string" ? address.port : port;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function json(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

async function body(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return JSON.parse(raw || "{}");
}
