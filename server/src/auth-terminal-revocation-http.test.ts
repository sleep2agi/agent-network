import "./require-explicit-test-db";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "./db.js";
import { register } from "./auth.js";

const dir = mkdtempSync(join(tmpdir(), "anet-ws-"));
const saved = { PATH: process.env.PATH, COMMHUB_ENABLE_TMUX: process.env.COMMHUB_ENABLE_TMUX,
  TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX };
let hub: ReturnType<typeof Bun.serve>, admin: string;
const random = () => randomBytes(24).toString("hex");

beforeAll(async () => {
  process.env.COMMHUB_ENABLE_TMUX = "1";
  admin = register("operator67", random()).token!;
  hub = (await import("./server.js")).bootServer({ hostname: "127.0.0.1", port: 0 });
  // Real authenticated WS, no terminal executable or shared tmux socket.
  delete process.env.TMUX;
  process.env.TMUX_TMPDIR = dir;
  process.env.PATH = dir;
}, 30000);

afterAll(() => {
  hub?.stop(true);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

async function connect(token: string) {
  // lib.dom omits Bun's options overload for handshake headers.
  const Client = WebSocket as typeof WebSocket & (new (url: string, options: Bun.WebSocketOptions) => WebSocket);
  const ws = new Client(`ws://127.0.0.1:${hub.port}/ws/tmux/isolated67`, {
    headers: { Authorization: "Bearer " + token },
  });
  const closed = new Promise<number>(resolve => { ws.onclose = e => resolve(e.code); });
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("terminal handshake failed"));
  });
  return { ws, closed };
}

for (const action of ["status", "reset-password", "revoke-sessions"]) {
  test(action + " disconnects only the affected user's terminals", async () => {
    const user = register("target_" + action, random());
    const id = user.user!.user_id;
    db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [id]);
    const control = await connect(admin);
    const targets = await Promise.all([connect(user.token!), connect(user.token!)]);
    try {
      const path = `http://127.0.0.1:${hub.port}/api/admin/users/${id}/${action}`;
      const res = await fetch(path, { method: "POST", headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
        body: JSON.stringify(action === "status" ? { status: "disabled" } : action === "reset-password" ? { new_password: random() } : {}) });
      expect(res.status).toBe(200);
      expect(await Promise.all(targets.map(t => t.closed))).toEqual([1008, 1008]);
      expect(control.ws.readyState).toBe(WebSocket.OPEN);
      const retry = await fetch(`http://127.0.0.1:${hub.port}/ws/tmux/isolated67`, { headers: { Authorization: "Bearer " + user.token } });
      expect(retry.status).toBe(401);
    } finally {
      for (const t of [...targets, control]) t.ws.close();
    }
  }, 5000);
}
