import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { createLocalStreamBus } from "./local-ipc-bus";
import {
  LOCAL_IPC_DISCOVERY_FILENAME,
  LOCAL_IPC_MAX_INBOUND_FRAME_BYTES,
  extractHubUrlOrigin,
  localIpcSocketPath,
  startLocalIpcServer,
  type LocalIpcControlResult,
  type LocalIpcDiscoveryRecord,
} from "./local-ipc-server";

function makeTempEnv(prefix: string): { home: string; runDir: string; nodeDir: string } {
  // macOS 默认 os.tmpdir() realpath（/private/var/folders/.../T）长达 ~56B，
  // 拼上 prefix + /.anet/run/<16hex>.sock 易超 103B sun_path 上限；darwin 测试固定落短路径 /tmp。
  const tmpRoot = process.platform === "darwin" ? "/tmp" : os.tmpdir();
  const base = realpathSync(mkdtempSync(path.join(tmpRoot, prefix)));
  const home = path.join(base, "h");
  const nodeDir = path.join(base, "n");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
  return { home, runDir: path.join(home, ".anet", "run"), nodeDir };
}

class NdjsonTestClient {
  readonly socket: Socket;
  readonly frames: any[] = [];
  private buf = "";
  private waiters: Array<() => void> = [];
  closed = false;

  constructor(endpoint: string) {
    this.socket = connect(endpoint);
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        this.frames.push(JSON.parse(line));
        const pending = this.waiters.splice(0);
        for (const w of pending) w();
      }
    });
    this.socket.on("close", () => {
      this.closed = true;
      const pending = this.waiters.splice(0);
      for (const w of pending) w();
    });
    this.socket.on("error", () => {
      this.closed = true;
      const pending = this.waiters.splice(0);
      for (const w of pending) w();
    });
  }

  waitConnected(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.socket.connecting) {
        resolve();
        return;
      }
      this.socket.once("connect", () => resolve());
      this.socket.once("error", reject);
    });
  }

  send(obj: Record<string, unknown>): void {
    this.socket.write(`${JSON.stringify(obj)}\n`);
  }

  async waitForFrameCount(n: number, timeoutMs = 2_000): Promise<any[]> {
    const deadline = Date.now() + timeoutMs;
    while (this.frames.length < n && !this.closed) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, rem);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    return this.frames;
  }

  async waitClosed(timeoutMs = 2_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, rem);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    return this.closed;
  }

  close(): void {
    this.socket.destroy();
  }
}

describe("local-ipc-server (#5995 v1 protocol & security)", () => {
  test("Windows v1 fails closed without creating pipe or local-ipc.json", async () => {
    const { home, nodeDir } = makeTempEnv("lipc-win-");
    const bus = createLocalStreamBus();
    const handle = await startLocalIpcServer({
      nodeId: "n_win_1",
      runtime: "claude",
      nodeDir,
      home,
      bus,
      platform: "win32",
      capabilities: () => ({ interrupt: true, stop: true, steer: false }),
      onControl: async () => ({ ok: true, interrupted: true }),
    });
    expect(handle.enabled).toBe(false);
    expect(handle.reason).toBe("windows_v1_fail_closed");
    expect(existsSync(path.join(nodeDir, LOCAL_IPC_DISCOVERY_FILENAME))).toBe(false);
    await handle.stop();
  });

  test("extractHubUrlOrigin strips path, query, and credentials", () => {
    expect(extractHubUrlOrigin("https://user:pass@hub.anet.sh:8443/api/v1?token=abc")).toBe("https://hub.anet.sh:8443");
    expect(extractHubUrlOrigin("http://127.0.0.1:4000/foo")).toBe("http://127.0.0.1:4000");
    expect(extractHubUrlOrigin("ftp://bad.example")).toBe("");
    expect(extractHubUrlOrigin("")).toBe("");
  });

  if (process.platform !== "win32") {
    test("atomic creation order, 0700 dir / 0600 socket & discovery, Hub-offline live streaming, and clean shutdown", async () => {
      const { home, runDir, nodeDir } = makeTempEnv("lipc-ok-");
      const bus = createLocalStreamBus();
      const controlCalls: string[] = [];
      const handle = await startLocalIpcServer({
        nodeId: "n_local_demo",
        networkId: "net_abc",
        hubUrl: "https://hub.anet.sh/api?x=1",
        runtime: "antigravity",
        nodeDir,
        home,
        bus,
        capabilities: () => ({ interrupt: true, stop: true, steer: false }),
        onControl: async ({ mode }) => {
          controlCalls.push(mode);
          return { ok: true, interrupted: true, reason: null };
        },
      });

      try {
        expect(handle.enabled).toBe(true);
        const runSt = lstatSync(runDir);
        expect(runSt.mode & 0o777).toBe(0o700);

        const discoveryPath = path.join(nodeDir, LOCAL_IPC_DISCOVERY_FILENAME);
        const discSt = lstatSync(discoveryPath);
        expect(discSt.mode & 0o777).toBe(0o600);
        const disc = JSON.parse(readFileSync(discoveryPath, "utf8")) as LocalIpcDiscoveryRecord;
        expect(disc).toMatchObject({
          version: 1,
          node_id: "n_local_demo",
          network_id: "net_abc",
          hub_url_origin: "https://hub.anet.sh",
          transport: "unix",
          pid: process.pid,
        });
        expect(disc.token).toMatch(/^[a-f0-9]{64}$/);
        expect(Buffer.byteLength(disc.endpoint, "utf8")).toBeLessThanOrEqual(103);

        const sockSt = lstatSync(disc.endpoint);
        expect(sockSt.isSocket()).toBe(true);
        expect(sockSt.mode & 0o777).toBe(0o600);
        expect(disc.socket_dev).toBe(sockSt.dev);
        expect(disc.socket_ino).toBe(sockSt.ino);

        // Emit lifecycle + high-frequency events before subscribing (simulating Hub completely disconnected)
        bus.emit("turn_state", { state: "started" }, "task-offline");
        bus.emitPhase("spawning", "task-offline");
        bus.emitPhase("connecting", "task-offline");
        bus.emitPhase("loading_session", "task-offline");
        // With 0 subscribed clients, high-frequency stdout skips redaction & buffering
        expect(bus.emit("stdout", { stream: "stderr", text: "skipped before subscribe" }, "task-offline")).toBeNull();

        // Immediately connectable upon discovery file appearance
        const client = new NdjsonTestClient(disc.endpoint);
        await client.waitConnected();
        client.send({ id: "a1", cmd: "auth", version: 1, node_id: "n_local_demo", token: disc.token });
        await client.waitForFrameCount(1);
        expect(client.frames[0]).toMatchObject({
          id: "a1",
          ok: true,
          node_id: "n_local_demo",
          runtime: "antigravity",
          capabilities: { interrupt: true, stop: true, steer: false },
        });

        client.send({ id: "s1", cmd: "status" });
        await client.waitForFrameCount(2);
        expect(client.frames[1]).toMatchObject({
          id: "s1",
          ok: true,
          state: "working",
          phase: "loading_session",
          active_task_id: "task-offline",
        });

        client.send({ id: "sub1", cmd: "subscribe", after_seq: 0 });
        await client.waitForFrameCount(7); // 1 sub ack + 4 replayed lifecycle events
        expect(client.frames[2]).toMatchObject({ id: "sub1", ok: true, subscribed: true, replay_from_seq: 1, latest_seq: 4 });

        // Live stderr + thinking pushed in real time with full redaction (incl. IPC token)
        bus.emit("stdout", { stream: "stderr", text: `leak attempt ${disc.token} and ntok_secret999` }, "task-offline");
        bus.emit("thinking", { text: "live thought" }, "task-offline");
        await client.waitForFrameCount(9);
        const stderrEvent = client.frames.find((f) => f.type === "event" && f.kind === "stdout");
        expect(stderrEvent.data.text).not.toContain(disc.token);
        expect(stderrEvent.data.text).not.toContain("ntok_secret999");
        expect(stderrEvent.data.text).toContain("[REDACTED]");
        expect(client.frames[8]).toMatchObject({ type: "event", kind: "thinking", data: { text: "live thought" } });

        // interrupt & stop + unsupported command rejection
        client.send({ id: "u1", cmd: "send_message", text: "forbidden" });
        client.send({ id: "c1", cmd: "interrupt" });
        client.send({ id: "c2", cmd: "stop" });
        await client.waitForFrameCount(12);
        expect(client.frames[9]).toMatchObject({ id: "u1", ok: false, code: "unsupported_command" });
        expect(client.frames[10]).toMatchObject({ id: "c1", ok: true, interrupted: true });
        expect(client.frames[11]).toMatchObject({ id: "c2", ok: true, interrupted: true });
        expect(controlCalls).toEqual(["interrupt", "stop"]);

        client.close();
      } finally {
        await handle.stop();
      }

      // Clean shutdown removed both socket and local-ipc.json
      expect(existsSync(path.join(nodeDir, LOCAL_IPC_DISCOVERY_FILENAME))).toBe(false);
      expect(existsSync(localIpcSocketPath("n_local_demo", runDir))).toBe(false);
    });

    test("rejects wrong token, unauthenticated cmd, auth timeout, and old token after restart", async () => {
      const { home, nodeDir } = makeTempEnv("lipc-auth-");
      const bus = createLocalStreamBus();
      const handle1 = await startLocalIpcServer({
        nodeId: "n_auth_test",
        runtime: "claude",
        nodeDir,
        home,
        bus,
        authTimeoutMs: 120,
        capabilities: () => ({ interrupt: true, stop: true, steer: false }),
        onControl: async () => ({ ok: false, interrupted: false, code: "no_active_turn", reason: "no_active_turn" }),
      });

      const disc1 = JSON.parse(readFileSync(handle1.discoveryPath!, "utf8")) as LocalIpcDiscoveryRecord;

      // 1. Unauthenticated command rejected immediately
      const c1 = new NdjsonTestClient(disc1.endpoint);
      await c1.waitConnected();
      c1.send({ id: "x1", cmd: "status" });
      await c1.waitClosed();
      expect(c1.frames[0]).toMatchObject({ id: "x1", ok: false, code: "unauthenticated" });

      // 2. Wrong token rejected (never echoes real token)
      const c2 = new NdjsonTestClient(disc1.endpoint);
      await c2.waitConnected();
      c2.send({ id: "x2", cmd: "auth", version: 1, node_id: "n_auth_test", token: "0".repeat(64) });
      await c2.waitClosed();
      expect(c2.frames[0]).toMatchObject({ id: "x2", ok: false, code: "auth_failed" });
      expect(JSON.stringify(c2.frames[0])).not.toContain(disc1.token);

      // 3. Auth timeout disconnects idle client
      const c3 = new NdjsonTestClient(disc1.endpoint);
      await c3.waitConnected();
      await c3.waitClosed();
      expect(c3.frames[0]).toMatchObject({ ok: false, code: "auth_timeout" });

      await handle1.stop();

      // 4. Restart rotates token; old token is rejected
      const handle2 = await startLocalIpcServer({
        nodeId: "n_auth_test",
        runtime: "claude",
        nodeDir,
        home,
        bus,
        capabilities: () => ({ interrupt: true, stop: true, steer: false }),
        onControl: async () => ({ ok: false, interrupted: false, code: "no_active_turn", reason: "no_active_turn" }),
      });
      try {
        const disc2 = JSON.parse(readFileSync(handle2.discoveryPath!, "utf8")) as LocalIpcDiscoveryRecord;
        expect(disc2.token).not.toBe(disc1.token);
        const c4 = new NdjsonTestClient(disc2.endpoint);
        await c4.waitConnected();
        c4.send({ id: "old", cmd: "auth", version: 1, node_id: "n_auth_test", token: disc1.token });
        await c4.waitClosed();
        expect(c4.frames[0]).toMatchObject({ id: "old", ok: false, code: "auth_failed" });
      } finally {
        await handle2.stop();
      }
    });

    test("enforces 4KiB inbound frame cap, 4 max clients, and sliding-window control rate limit", async () => {
      const { home, nodeDir } = makeTempEnv("lipc-lim-");
      const bus = createLocalStreamBus();
      const handle = await startLocalIpcServer({
        nodeId: "n_limits",
        runtime: "claude",
        nodeDir,
        home,
        bus,
        capabilities: () => ({ interrupt: true, stop: true, steer: false }),
        onControl: async (): Promise<LocalIpcControlResult> => ({ ok: true, interrupted: true }),
      });
      const disc = JSON.parse(readFileSync(handle.discoveryPath!, "utf8")) as LocalIpcDiscoveryRecord;

      try {
        // 1. Inbound frame > 4 KiB -> frame_too_large & disconnect
        const big = new NdjsonTestClient(disc.endpoint);
        await big.waitConnected();
        big.socket.write(`${"a".repeat(LOCAL_IPC_MAX_INBOUND_FRAME_BYTES + 10)}\n`);
        await big.waitClosed();
        expect(big.frames[0]).toMatchObject({ ok: false, code: "frame_too_large" });

        // 2. Max 4 concurrent clients -> 5th gets too_many_clients
        const liveClients: NdjsonTestClient[] = [];
        for (let i = 0; i < 4; i++) {
          const c = new NdjsonTestClient(disc.endpoint);
          await c.waitConnected();
          c.send({ id: `a${i}`, cmd: "auth", version: 1, node_id: "n_limits", token: disc.token });
          await c.waitForFrameCount(1);
          expect(c.frames[0].ok).toBe(true);
          liveClients.push(c);
        }
        const fifth = new NdjsonTestClient(disc.endpoint);
        await fifth.waitConnected();
        await fifth.waitClosed();
        expect(fifth.frames[0]).toMatchObject({ ok: false, code: "too_many_clients" });

        // 3. Per-client control rate limit (5 / 10s) and global (10 / 10s)
        const c0 = liveClients[0]!;
        for (let i = 1; i <= 6; i++) {
          c0.send({ id: `ctl-${i}`, cmd: "interrupt" });
        }
        await c0.waitForFrameCount(7);
        expect(c0.frames.slice(1, 6).every((f) => f.ok === true)).toBe(true);
        expect(c0.frames[6]).toMatchObject({ id: "ctl-6", ok: false, code: "rate_limited" });

        const c1 = liveClients[1]!;
        for (let i = 1; i <= 5; i++) c1.send({ id: `c1-${i}`, cmd: "stop" });
        await c1.waitForFrameCount(6);
        expect(c1.frames.slice(1, 6).every((f) => f.ok === true)).toBe(true);

        // Global cap (10) now reached -> client 2's very first control command gets rate_limited
        const c2 = liveClients[2]!;
        c2.send({ id: "c2-1", cmd: "interrupt" });
        await c2.waitForFrameCount(2);
        expect(c2.frames[1]).toMatchObject({ id: "c2-1", ok: false, code: "rate_limited" });

        for (const c of liveClients) c.close();
      } finally {
        await handle.stop();
      }
    });

    test("refuses symlinked ~/.anet/run, non-0700 runDir, foreign/active sockets, and reclaims verified dead stale socket", async () => {
      const bus = createLocalStreamBus();
      const baseOpts = {
        runtime: "claude",
        bus,
        capabilities: () => ({ interrupt: true, stop: true, steer: false }),
        onControl: async () => ({ ok: true, interrupted: true }),
      };

      // 1. Symlink at ~/.anet/run -> refused
      const env1 = makeTempEnv("lipc-sym-");
      const elsewhere = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lipc-out-")));
      mkdirSync(path.join(env1.home, ".anet"), { recursive: true, mode: 0o700 });
      symlinkSync(elsewhere, env1.runDir);
      await expect(
        startLocalIpcServer({ ...baseOpts, nodeId: "n_sym", nodeDir: env1.nodeDir, home: env1.home }),
      ).rejects.toThrow("symlink");

      // 2. runDir with permissive 0755 mode -> refused
      const env2 = makeTempEnv("lipc-mode-");
      mkdirSync(env2.runDir, { recursive: true });
      chmodSync(env2.runDir, 0o755);
      await expect(
        startLocalIpcServer({ ...baseOpts, nodeId: "n_mode", nodeDir: env2.nodeDir, home: env2.home }),
      ).rejects.toThrow("0700");

      // 3. Regular file at socketPath -> refused without deleting
      const env3 = makeTempEnv("lipc-reg-");
      mkdirSync(env3.runDir, { recursive: true, mode: 0o700 });
      chmodSync(env3.runDir, 0o700);
      const regSock = localIpcSocketPath("n_reg", env3.runDir);
      writeFileSync(regSock, "do not delete");
      await expect(
        startLocalIpcServer({ ...baseOpts, nodeId: "n_reg", nodeDir: env3.nodeDir, home: env3.home }),
      ).rejects.toThrow("non-socket");
      expect(readFileSync(regSock, "utf8")).toBe("do not delete");

      // 4. Stale socket protection: dev+ino+pid must ALL match AND old pid must be dead
      const env4 = makeTempEnv("lipc-stale-");
      mkdirSync(env4.runDir, { recursive: true, mode: 0o700 });
      chmodSync(env4.runDir, 0o700);
      const stalePath = localIpcSocketPath("n_stale", env4.runDir);
      // Create a real socket file then close the dummy server without unlinking? On Node server.close unlinks,
      // so keep dummy server open briefly to inspect dev+ino, or test active pid rejection while listening!
      const dummy = createServer();
      await new Promise<void>((resolve) => dummy.listen(stalePath, () => resolve()));
      chmodSync(stalePath, 0o600);
      const st = lstatSync(stalePath);

      // 4a. No discovery file -> refused!
      await expect(
        startLocalIpcServer({
          ...baseOpts,
          nodeId: "n_stale",
          nodeDir: env4.nodeDir,
          home: env4.home,
          isProcessAlive: () => false,
        }),
      ).rejects.toThrow("unrecognized local IPC socket");
      expect(existsSync(stalePath)).toBe(true);

      // 4b. Matching dev+ino+pid, but old pid STILL ALIVE -> refused!
      writeFileSync(
        path.join(env4.nodeDir, LOCAL_IPC_DISCOVERY_FILENAME),
        JSON.stringify({
          version: 1,
          node_id: "n_stale",
          network_id: "",
          hub_url_origin: "",
          transport: "unix",
          endpoint: stalePath,
          token: "1".repeat(64),
          pid: 999999,
          socket_dev: st.dev,
          socket_ino: st.ino,
          started_at: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      await expect(
        startLocalIpcServer({
          ...baseOpts,
          nodeId: "n_stale",
          nodeDir: env4.nodeDir,
          home: env4.home,
          isProcessAlive: (p) => p === 999999,
        }),
      ).rejects.toThrow("live pid=999999");
      expect(existsSync(stalePath)).toBe(true);

      // 4c. Matching dev+ino+pid AND old pid DEAD -> safely reclaimed and starts cleanly!
      const reclaimed = await startLocalIpcServer({
        ...baseOpts,
        nodeId: "n_stale",
        nodeDir: env4.nodeDir,
        home: env4.home,
        isProcessAlive: () => false,
      });
      try {
        expect(reclaimed.enabled).toBe(true);
        const newDisc = JSON.parse(readFileSync(reclaimed.discoveryPath!, "utf8")) as LocalIpcDiscoveryRecord;
        expect(newDisc.pid).toBe(process.pid);
        expect(newDisc.socket_ino).not.toBe(st.ino);
      } finally {
        await reclaimed.stop();
        await new Promise<void>((resolve) => dummy.close(() => resolve()));
      }
    });

    test("lazily attaches to LocalStreamBus only while >=1 IPC client is subscribed (preserves 0-subscriber fast path)", async () => {
      const env = makeTempEnv("lipc-lazy-");
      const bus = createLocalStreamBus();
      const srv = await startLocalIpcServer({
        nodeId: "n_lazy",
        networkId: "net_1",
        hubUrl: "https://hub.example.com",
        runtime: "antigravity",
        nodeDir: env.nodeDir,
        home: env.home,
        bus,
        capabilities: () => ({ interrupt: true, stop: true, steer: false }),
        onControl: async () => ({ ok: true, interrupted: true }),
      });
      try {
        // Server listening with 0 clients: bus MUST have 0 subscribers so fast path stays active!
        expect(bus.hasSubscribers()).toBe(false);
        expect(bus.emit("text_delta", { text: "skipped-when-idle" }, "t-lazy")).toBeNull();

        const disc = JSON.parse(readFileSync(srv.discoveryPath!, "utf8")) as LocalIpcDiscoveryRecord;
        const c1 = new NdjsonTestClient(disc.endpoint);
        await c1.waitConnected();
        c1.send({ id: "a1", cmd: "auth", version: 1, node_id: "n_lazy", token: disc.token });
        await c1.waitForFrameCount(1);
        expect(c1.frames[0].ok).toBe(true);

        // Authenticated but NOT subscribed yet: still 0 bus subscribers
        expect(bus.hasSubscribers()).toBe(false);
        expect(bus.emit("text_delta", { text: "still-skipped" }, "t-lazy")).toBeNull();

        // After subscribe(after_seq): bus attaches immediately and live redacted deltas flow
        c1.send({ id: "s1", cmd: "subscribe", after_seq: 0 });
        await c1.waitForFrameCount(2);
        expect(c1.frames[1]).toMatchObject({ id: "s1", ok: true, subscribed: true });
        expect(bus.hasSubscribers()).toBe(true);

        const emitted = bus.emit("text_delta", { text: "live ghp_1234567890abcdef1234567890abcdef1234" }, "t-lazy");
        expect(emitted).not.toBeNull();
        await c1.waitForFrameCount(3);
        const ev = c1.frames[2];
        expect(ev.kind).toBe("text_delta");
        expect(String(ev.data.text)).toContain("[REDACTED]");
        expect(String(ev.data.text)).not.toContain("ghp_1234567890");

        // Disconnecting the last subscribed client detaches immediately and restores fast path
        c1.close();
        const deadline = Date.now() + 2000;
        while (bus.hasSubscribers() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(bus.hasSubscribers()).toBe(false);
        expect(bus.emit("text_delta", { text: "skipped-after-disconnect" }, "t-lazy")).toBeNull();
      } finally {
        await srv.stop();
      }
    });
  }

  test("cli.ts and grok-build-acp/runtime.ts wire LocalIpcServer, phase events, and stop retry suppression", () => {
    const cliSrc = readFileSync(path.join(import.meta.dir, "..", "cli.ts"), "utf8");
    expect(cliSrc).toContain("startLocalIpcServer");
    expect(cliSrc).toContain("createLocalStreamBus");
    expect(cliSrc).toContain("executeTurnInterrupt");
    expect(cliSrc).toContain("suppressActiveTurnRetries");
    expect(cliSrc).toContain("localIpcServer?.stop()");
    expect(cliSrc).toContain("onVisionTurn:");
    expect(cliSrc).toContain("localVision: true");

    const acpSrc = readFileSync(path.join(import.meta.dir, "grok-build-acp", "runtime.ts"), "utf8");
    for (const phase of ["spawning", "connecting", "loading_session", "setting_model", "prompting"]) {
      expect(acpSrc).toContain(`opts.onPhase?.("${phase}")`);
    }
    expect(acpSrc).toContain("opts.shouldSuppressRetry?.()");
  });

  if (process.platform !== "win32") {
    test("#6639 Local IPC vision_turn accepts valid .anet/local-attachments keyframe (zero-cloud) and blocks symlink/traversal/hardlink/spoof/>2MiB", async () => {
      const { home, nodeDir, runDir } = makeTempEnv("ipc-vis-");
      const projectDir = path.join(home, "private-project-dir");
      const stagingDir = path.join(projectDir, ".anet", "local-attachments");
      mkdirSync(stagingDir, { recursive: true });

      const validWebp = Buffer.concat([
        Buffer.from("RIFF", "ascii"),
        Buffer.from([0x10, 0x00, 0x00, 0x00]),
        Buffer.from("WEBP", "ascii"),
        Buffer.alloc(24, 0x42),
      ]);
      const validPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(24, 0x43),
      ]);
      writeFileSync(path.join(stagingDir, "screen-01.webp"), validWebp);
      writeFileSync(path.join(stagingDir, "fake.webp"), Buffer.from("plain text not webp"));

      const outsideTarget = path.join(home, "outside-secret.png");
      writeFileSync(outsideTarget, validPng);
      symlinkSync(outsideTarget, path.join(stagingDir, "escape-sym.png"));
      linkSync(outsideTarget, path.join(stagingDir, "escape-hard.png"));

      const oversizedPath = path.join(stagingDir, "oversized.png");
      writeFileSync(oversizedPath, validPng);
      truncateSync(oversizedPath, 2 * 1024 * 1024 + 1);

      const received: any[] = [];
      const bus = createLocalStreamBus();
      const srv = await startLocalIpcServer({
        nodeId: "n_vision_ipc_1",
        networkId: "net_v1",
        hubUrl: "https://hub.example.com",
        runtime: "codex-sdk",
        nodeDir,
        home,
        runDir,
        projectDir,
        bus,
        capabilities: () => ({ interrupt: true, stop: true, steer: true, localAttachments: true, localVision: true }),
        onControl: async () => ({ ok: true, interrupted: false }),
        onVisionTurn: async (req) => {
          received.push(req);
          return { ok: true, accepted: true, task_id: req.taskId ?? "local-vision-ok-1" };
        },
        controlMaxPerClient: 20,
        controlMaxGlobal: 20,
      });

      try {
        const disc = JSON.parse(readFileSync(srv.discoveryPath!, "utf8"));
        const client = new NdjsonTestClient(srv.endpoint!);
        await client.waitConnected();

        // 1. Auth advertises localVision: true
        client.send({ id: "a1", cmd: "auth", version: 1, node_id: "n_vision_ipc_1", token: disc.token });
        await client.waitForFrameCount(1);
        expect(client.frames[0]).toMatchObject({
          id: "a1",
          ok: true,
          capabilities: { localAttachments: true, localVision: true },
        });

        // 2. Valid zero-cloud vision_turn succeeds and hands real absPath to runtime
        client.send({
          id: "v1",
          cmd: "vision_turn",
          text: "帮我看下这个报错",
          task_id: "turn-local-1",
          vision_frame: {
            local_rel_path: ".anet/local-attachments/screen-01.webp",
            mime: "image/webp",
            source: "screen",
            width: 1280,
            height: 720,
          },
        });
        await client.waitForFrameCount(2);
        expect(client.frames[1]).toEqual({
          id: "v1",
          ok: true,
          accepted: true,
          task_id: "turn-local-1",
        });
        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          text: "帮我看下这个报错",
          taskId: "turn-local-1",
          visionFrame: {
            relPath: ".anet/local-attachments/screen-01.webp",
            mime: "image/webp",
            size: validWebp.length,
            source: "screen",
            width: 1280,
            height: 720,
          },
        });

        // 3. Symlink escape -> untrusted_local_path & zero host path leakage
        client.send({
          id: "v2",
          cmd: "vision_turn",
          text: "看符号链接",
          vision_frame: { local_rel_path: ".anet/local-attachments/escape-sym.png", mime: "image/png" },
        });
        await client.waitForFrameCount(3);
        expect(client.frames[2]).toMatchObject({ id: "v2", ok: false, accepted: false, code: "untrusted_local_path" });
        expect(String(client.frames[2].error)).not.toContain(projectDir);
        expect(String(client.frames[2].error)).not.toContain(outsideTarget);

        // 4. .. traversal -> untrusted_local_path
        client.send({
          id: "v3",
          cmd: "vision_turn",
          text: "看目录穿越",
          vision_frame: { local_rel_path: ".anet/local-attachments/../../../etc/passwd" },
        });
        await client.waitForFrameCount(4);
        expect(client.frames[3]).toMatchObject({ id: "v3", ok: false, accepted: false, code: "untrusted_local_path" });
        expect(String(client.frames[3].error)).not.toContain(projectDir);

        // 5. Hardlink -> untrusted_local_path
        client.send({
          id: "v4",
          cmd: "vision_turn",
          text: "看硬链接",
          vision_frame: { local_rel_path: ".anet/local-attachments/escape-hard.png", mime: "image/png" },
        });
        await client.waitForFrameCount(5);
        expect(client.frames[4]).toMatchObject({ id: "v4", ok: false, accepted: false, code: "untrusted_local_path" });

        // 6. Spoofed magic bytes -> invalid_vision_frame
        client.send({
          id: "v5",
          cmd: "vision_turn",
          text: "看伪造图",
          vision_frame: { local_rel_path: ".anet/local-attachments/fake.webp", mime: "image/webp" },
        });
        await client.waitForFrameCount(6);
        expect(client.frames[5]).toMatchObject({ id: "v5", ok: false, accepted: false, code: "invalid_vision_frame" });

        // 7. >2MiB -> size_exceeded
        client.send({
          id: "v6",
          cmd: "vision_turn",
          text: "看超大图",
          vision_frame: { local_rel_path: ".anet/local-attachments/oversized.png", mime: "image/png" },
        });
        await client.waitForFrameCount(7);
        expect(client.frames[6]).toMatchObject({ id: "v6", ok: false, accepted: false, code: "size_exceeded" });

        // onVisionTurn must NOT have been called for any rejected request
        expect(received).toHaveLength(1);
        client.close();
      } finally {
        await srv.stop();
      }
    });
  }
});
