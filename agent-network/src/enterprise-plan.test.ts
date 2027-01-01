import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { enterpriseHub } from "./enterprise-plan";

test("enterprise node creation uses employee policy and persists no shell provider", async () => {
  const home = mkdtempSync(join(tmpdir(), "emp-cli-"));
  const project = join(home, "project");
  mkdirSync(project);
  mkdirSync(join(home, ".anet"));
  const token = "utok_" + randomUUID(),
    marker = randomUUID();
  const operations: string[] = [];
  const hub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("Authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
      if (url.pathname === "/api/networks")
        return Response.json({ networks: [{ network_id: "work", member_role: "member" }] });
      if (url.pathname === "/api/plan/employee" && url.searchParams.get("network_id") === "work") {
        operations.push(req.method);
        if (req.method === "PUT")
          expect(await req.json()).toEqual({ monthly_limit_micro_usd: 500, models: ["team-model"] });
        return Response.json({ ok: true, anthropic_models: ["team-model"] });
      }
      if (
        url.pathname === "/api/plan/employee/nodes" &&
        url.searchParams.get("network_id") === "work" &&
        url.searchParams.get("user_id") === "employee" &&
        url.searchParams.get("node_id") === "device"
      ) {
        operations.push("node-" + req.method);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/auth/node-token") {
        operations.push("node");
        return Response.json({ ok: true, token: "ntok_" + randomUUID() });
      }
      return new Response(null, { status: 404 });
    },
  });
  const config = { hub: hub.url.origin, token, network_id: "work" };
  writeFileSync(join(home, ".anet", "config.json"), JSON.stringify(config));
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../bin/cli.ts"), ...args], {
      cwd: project,
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ANTHROPIC_API_KEY: marker },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect([marker, token].some((s) => (out + err).includes(s))).toBe(false);
    return exit;
  };
  try {
    expect(() => enterpriseHub({ ...config, hub: "http://hub.invalid" })).toThrow();
    expect(await run("enterprise", "grant", "employee", "500", "team-model")).toBe(0);
    expect(await run("node", "create", "denied", "--enterprise", "--model", "other")).not.toBe(0);
    expect(await run("node", "create", "workstation", "--enterprise")).toBe(0);
    const dir = join(project, ".anet", "nodes", "workstation");
    const raw = readFileSync(join(dir, "config.json"), "utf8");
    expect(raw.includes(marker) || raw.includes(token)).toBe(false);
    expect(existsSync(join(dir, ".env")) && readFileSync(join(dir, ".env"), "utf8").includes(marker)).toBe(false);
    const profile = JSON.parse(raw);
    expect([profile.enterprisePlan, profile.runtime, profile.network_id, profile.model]).toEqual([
      true,
      "claude-agent-sdk",
      "work",
      "team-model",
    ]);
    expect(await run("enterprise", "allow-node", "employee", "device")).toBe(0);
    expect(await run("enterprise", "revoke-node", "employee", "device")).toBe(0);
    expect(await run("enterprise", "revoke", "employee")).toBe(0);
    // A normal node still uses the original provider and never queries the employee API.
    expect(await run("node", "create", "legacy", "--runtime", "claude-agent-sdk", "--model", "local-model")).toBe(0);
    const old = JSON.parse(readFileSync(join(project, ".anet", "nodes", "legacy", "config.json"), "utf8"));
    expect(old.enterprisePlan).toBeUndefined();
    expect(old.model).toBe("local-model");
    expect(Boolean(old.env.ANTHROPIC_API_KEY)).toBe(true);
    expect(operations).toEqual(["PUT", "GET", "GET", "node", "node-PUT", "node-DELETE", "DELETE", "node"]);
  } finally {
    hub.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
