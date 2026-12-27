// Same contract on SQLite and PostgreSQL, using actual independent connections.
import { beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { resetTaskQueueReceipt } from "./task-queue-receipt.js";
import { resolveToken } from "./auth.js";
import { db, generateNetworkToken, hashToken } from "./db.js";
import { createInboxLeaseStore, inboxLeaseSchema } from "./inbox-consumer-lease.js";

const store = createInboxLeaseStore(db);
const networkId = "lease440-net";
const a = { tokenId: "lease440-a", networkId };
const b = { tokenId: "lease440-b", networkId };
const rotated = { tokenId: "lease440-new", networkId };
const node = "n-lease440-a";
const other = "n-lease440-b";
const address = (id: string) => ({ message_id: "msg-440-" + id, task_id: "task-440-" + id });

beforeAll(() => {
  db.exec(inboxLeaseSchema); // additive migration is repeatable
  db.run("INSERT INTO users (user_id,username,password_hash) VALUES ('lease-440-owner','lease-440-owner',?1)", [hashToken(randomUUID())]);
  db.run("INSERT INTO networks (network_id,network_name,owner_id) VALUES (?1,?1,'lease-440-owner')", [networkId]);
  db.run("INSERT INTO network_members (network_id,user_id,role) VALUES (?1,'lease-440-owner','owner')", [networkId]);
  for (const id of [node, other]) {
    db.run("INSERT INTO nodes (node_id,node_name,alias,network_id) VALUES (?1,?1,?1,?2)", [id, networkId]);
  }
  for (const context of [a, b, rotated]) {
    const id = context === b ? other : node;
    const credential = generateNetworkToken();
    db.run(`INSERT INTO api_tokens (token_id, token_hash, user_id, network_id, scope, name, bound_node_id)
      VALUES (?1,?2,'lease-440-owner',?3,'network',?4,?5)`, [context.tokenId, hashToken(credential), networkId, "node:" + id, id]);
    const principal = resolveToken(credential);
    expect(principal?.tokenId === context.tokenId && principal.networkId === networkId).toBe(true);
  }
});

function fixture(id: string) {
  const addr = address(id);
  db.run(`INSERT INTO tasks (task_id, to_name, to_node_id, network_id, status, content)
    VALUES (?1,?2,?2,?3,'delivered','work')`, [addr.task_id, node, networkId]);
  deliver(addr, node);
  return addr;
}
function deliver(addr: ReturnType<typeof address>, recipient: string) {
  db.run(`INSERT INTO inbox (id,task_id,node_id,network_id,session_name,content)
    VALUES (?1,?2,?3,?4,?3,'work')`, [addr.message_id, addr.task_id, recipient, networkId]);
}
function phase(taskId: string) {
  return db.get<{ phase: string }>("SELECT phase FROM inbox_delivery_leases WHERE task_id=?1", taskId)?.phase;
}

test("preflight refuses non-atomic or disabled adapters before any write", () => {
  for (const flags of [{ atomicTransactions: false }, { transactionalFeaturesRefusal: "disabled" }, { transactionalFeaturesRefusal: undefined }]) {
    const refused = createInboxLeaseStore(new Proxy(db, { get: (obj, key) => Reflect.get(key in flags ? flags : obj, key) }));
    expect(refused.claim(a, address("bad"))).toBeNull();
    expect(refused.renew(a, { ...address("bad"), lease_id: "none", epoch: 1 })).toBeNull();
    expect(refused.apply(a, { ...address("bad"), lease_id: "none", epoch: 1 }, "acked", () => true)).toBe(false);
  }
});

test("authenticated stable recipient and exact transport are required, including after rotation", () => {
  const addr = fixture("auth");
  for (const invalid of [b, { ...a, networkId: "other" }, { ...a, tokenId: "missing" }]) {
    expect(store.claim(invalid, addr)).toBeNull();
  }
  const unrelated = fixture("healthy");
  expect(store.claim(a, { ...addr, task_id: unrelated.task_id })).toBeNull();
  const lease = store.claim(a, addr)!;
  expect(lease).toMatchObject({ ...addr, content: "work", epoch: 1, node_id: node, network_id: networkId });
  expect(lease.expires_at).toBeGreaterThan(lease.claimed_at);
  expect(store.claim(a, addr)).toBeNull();
  expect(store.claim(rotated, addr)).toBeNull();
  let writes = 0;
  const attempt = () => { writes++; return true; };
  for (const op of ["acked", "replied", "dead_letter"] as const) {
    for (const invalid of [b, { ...a, networkId: "other" }]) {
      expect(store.apply(invalid, lease, op, attempt)).toBe(false);
    }
    for (const change of [{ task_id: unrelated.task_id }, { message_id: unrelated.message_id },
      { epoch: 2 }, { lease_id: randomUUID() }, { epoch: 0 }]) {
      expect(store.apply(a, { ...lease, ...change }, op, attempt)).toBe(false);
    }
  }
  expect(writes).toBe(0);
  expect(phase(unrelated.task_id)).toBeUndefined();
  db.run("UPDATE api_tokens SET revoked_at=datetime('now') WHERE token_id=?1", [a.tokenId]);
  try {
    expect(store.apply(a, lease, "acked", attempt)).toBe(false);
    expect(store.claim(a, unrelated)).toBeNull();
    expect(store.apply(rotated, lease, "acked", row =>
      db.run("UPDATE tasks SET status='acked' WHERE task_id=?1", [row.task_id]).changes > 0)).toBe(true);
    expect(store.apply(rotated, lease, "acked", attempt)).toBe(false);
    expect(phase(addr.task_id)).toBe("acked");
    expect(db.get("SELECT acked FROM inbox WHERE id=?1", addr.message_id).acked).toBe(1);
    expect(db.get("SELECT status FROM tasks WHERE task_id=?1", addr.task_id).status).toBe("acked");
    expect(store.apply(rotated, lease, "replied", row =>
      db.run("UPDATE tasks SET status='replied' WHERE task_id=?1 AND status='acked'", [row.task_id]).changes > 0)).toBe(true);
    expect(store.apply(rotated, lease, "dead_letter", attempt)).toBe(false);
    expect(db.get<{ claimed_by: string; last_actor: string; phase: string }>("SELECT claimed_by,last_actor,phase FROM inbox_delivery_leases WHERE task_id=?1", addr.task_id))
      .toEqual({ claimed_by: a.tokenId, last_actor: rotated.tokenId, phase: "replied" });
    expect(writes).toBe(0);
  } finally {
    db.run("UPDATE api_tokens SET revoked_at=NULL WHERE token_id=?1", [a.tokenId]);
  }
});

test("unbound, expired or removed principals and inactive nodes cannot advance a lease", () => {
  const addr = fixture("changed-authority");
  const next = fixture("unclaimed");
  const lease = store.claim(a, addr)!;
  for (const [disable, restore] of [
    ["UPDATE api_tokens SET bound_node_id=NULL WHERE token_id=?1", "UPDATE api_tokens SET bound_node_id=?2 WHERE token_id=?1"],
    ["UPDATE api_tokens SET expires_at='2000-01-01 00:00:00' WHERE token_id=?1", "UPDATE api_tokens SET expires_at=NULL WHERE token_id=?1"],
    ["UPDATE nodes SET lifecycle_state='deleted' WHERE node_id=?1", "UPDATE nodes SET lifecycle_state='active' WHERE node_id=?1"],
    ["DELETE FROM network_members WHERE network_id=?1", "INSERT INTO network_members (network_id,user_id,role) VALUES (?1,'lease-440-owner','owner')"],
  ]) {
    const key = disable.includes("network_members") ? networkId : disable.includes("nodes") ? node : a.tokenId;
    db.run(disable, [key]);
    try {
      expect(store.claim(a, next)).toBeNull();
      expect(store.apply(a, lease, "acked", () => true)).toBe(false);
    } finally {
      db.run(restore, restore.includes("?2") ? [key, node] : [key]);
    }
  }
  expect(store.apply(a, lease, "acked", () => true)).toBe(true);
});

test("a live owner can renew before and after ACK, without reviving a settled lease", () => {
  const addr = fixture("heartbeat");
  const lease = store.claim(a, addr)!;
  db.run("UPDATE inbox_delivery_leases SET expires_at=claimed_at+30000 WHERE task_id=?1", [addr.task_id]);
  expect(store.renew(b, lease)).toBeNull();
  expect(store.renew(a, { ...lease, epoch: 2 })).toBeNull();
  expect(store.renew(a, lease)!).toBeGreaterThan(lease.claimed_at + 30000);
  expect(store.apply(a, lease, "acked", () => true)).toBe(true);
  expect(store.renew(rotated, lease)!).toBeGreaterThan(lease.claimed_at);
  expect(store.apply(rotated, lease, "acked", () => true)).toBe(false);
  expect(store.apply(rotated, lease, "replied", () => true)).toBe(true);
  expect(store.renew(a, lease)).toBeNull();
});

test("ambiguous transports require the exact persisted retry binding", () => {
  const addr = fixture("ambiguous");
  const next = { ...addr, message_id: addr.message_id + "-next" };
  deliver(next, node);
  expect(store.claim(a, addr)).toBeNull();
  expect(store.claim(a, next)).toBeNull();
  resetTaskQueueReceipt(addr.task_id, next.message_id);
  expect(store.claim(a, addr)).toBeNull();
  const lease = store.claim(a, next)!;
  expect(lease.message_id).toBe(next.message_id);
  db.run("UPDATE task_queue_receipts SET awaiting_idle_redeliver=1 WHERE task_id=?1", [addr.task_id]);
  expect(store.renew(a, lease)).toBeNull();
  expect(store.apply(a, lease, "replied", () => true)).toBe(false);
});

test("a start grant protects its holder without reopening an expired turn", () => {
  const addr = fixture("grant");
  resetTaskQueueReceipt(addr.task_id, addr.message_id);
  const lease = store.claim(a, addr)!;
  db.run("UPDATE task_queue_receipts SET phase_no=4 WHERE task_id=?1", [addr.task_id]);
  expect(store.renew(a, lease)!).toBeGreaterThan(0);
  db.run("UPDATE inbox_delivery_leases SET expires_at=0 WHERE task_id=?1", [addr.task_id]);
  expect(store.renew(a, lease)).toBeNull();
  expect(store.claim(rotated, addr)).toBeNull();
});

test("held, not-started, withdrawn and already running tasks cannot be claimed", () => {
  for (const phase of [3, 5]) {
    const addr = fixture("closed-" + phase);
    resetTaskQueueReceipt(addr.task_id, addr.message_id);
    db.run("UPDATE task_queue_receipts SET phase_no=?1 WHERE task_id=?2", [phase, addr.task_id]);
    expect(store.claim(a, addr)).toBeNull();
  }
  const running = fixture("already-running");
  db.run("UPDATE tasks SET status='running' WHERE task_id=?1", [running.task_id]);
  expect(store.claim(a, running)).toBeNull();
});

test("expiration fences every action and the replacement increments its epoch", () => {
  const addr = fixture("expired-lease");
  const old = store.claim(a, addr)!;
  db.run("UPDATE inbox_delivery_leases SET expires_at=0 WHERE task_id=?1", [addr.task_id]);
  for (const op of ["acked", "replied", "dead_letter"] as const) {
    expect(store.apply(a, old, op, () => true)).toBe(false);
  }
  expect(store.renew(a, old)).toBeNull();
  const current = store.claim(a, addr)!;
  expect(current.epoch).toBe(old.epoch + 1);
  expect(current.lease_id === old.lease_id).toBe(false);
  expect(store.apply(a, old, "replied", () => true)).toBe(false);
  expect(store.apply(a, current, "dead_letter", () => true)).toBe(true);
  expect(store.apply(a, current, "replied", () => true)).toBe(false);
  expect(store.claim(a, addr)).toBeNull();
});

for (const change of ["retry", "reassign", "cancel", "expired"] as const) {
  test(change + " fences the old delivery immediately without waiting for lease expiry", () => {
    const addr = fixture(change);
    const lease = store.claim(a, addr)!;
    const next = { ...addr, message_id: addr.message_id + "-next" };
    if (change === "cancel" || change === "expired") {
      db.run("UPDATE tasks SET status=?1 WHERE task_id=?2", [change === "cancel" ? "cancelled" : "expired", addr.task_id]);
    } else {
      const target = change === "retry" ? node : other;
      db.run("UPDATE tasks SET to_node_id=?1,to_name=?1 WHERE task_id=?2", [target, addr.task_id]);
      resetTaskQueueReceipt(addr.task_id, next.message_id);
      deliver(next, target); // leave the stale transport unacked on purpose
    }
    for (const action of ["acked", "replied", "dead_letter"] as const) {
      expect(store.apply(a, lease, action, () => true)).toBe(false);
    }
    expect(store.claim(a, addr)).toBeNull();
    expect(store.renew(a, lease)).toBeNull();
    expect(phase(addr.task_id)).toBe("claimed");
    if (change === "retry" || change === "reassign") {
      expect(store.claim(change === "retry" ? a : b, next)?.epoch).toBe(2);
      expect(store.apply(a, lease, "acked", () => true)).toBe(false);
    }
  });
}

test("rejected or throwing task write rolls back phase, ACK and all handler writes", () => {
  const addr = fixture("rollback");
  const lease = store.claim(a, addr)!;
  for (const throws of [true, false]) {
    const apply = () => store.apply(a, lease, "dead_letter", row => {
      db.run("UPDATE tasks SET status='failed' WHERE task_id=?1", [row.task_id]);
      if (throws) throw Error("write refused");
      return false;
    });
    if (throws) expect(apply).toThrow("write refused");
    else expect(apply()).toBe(false);
    expect(phase(addr.task_id)).toBe("claimed");
    expect(db.get("SELECT acked FROM inbox WHERE id=?1", addr.message_id).acked).toBe(0);
    expect(db.get("SELECT status FROM tasks WHERE task_id=?1", addr.task_id).status).toBe("delivered");
  }
  expect(store.apply(a, lease, "dead_letter", () => true)).toBe(true);
});

test("independent connections race for one active lease", async () => {
  const addr = fixture("concurrent");
  const source = `
    import { createAdapter } from "./db-adapter.ts";
    import { createInboxLeaseStore } from "./inbox-consumer-lease.ts";
    const db = createAdapter();
    const store = createInboxLeaseStore(db);
    console.log("ready");
    const {auth, addr} = await Bun.stdin.json();
    const lease = store.claim(auth, addr);
    console.log(lease ? "won" : "lost");
    db.close();
  `;
  const racers = [a, rotated].map(() => Bun.spawn([process.execPath, "-e", source], {
    cwd: import.meta.dir, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  }));
  try {
    const readers = await Promise.all(racers.map(async child => {
      const reader = child.stdout.getReader();
      let out = "";
      while (!out.includes("ready\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw Error("contender exited before barrier");
        out += new TextDecoder().decode(chunk.value);
      }
      return { child, reader };
    }));
    readers.forEach(({ child }, i) => {
      child.stdin.write(JSON.stringify({ auth: i ? rotated : a, addr }));
      child.stdin.end();
    });
    const results = await Promise.all(readers.map(async ({ reader, child }) => {
      let output = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += new TextDecoder().decode(chunk.value);
      }
      expect(await child.exited).toBe(0);
      return output.trim().split("\n").at(-1);
    }));
    expect(results.sort()).toEqual(["lost", "won"]);
    expect(phase(addr.task_id)).toBe("claimed");
  } finally {
    for (const child of racers) if (child.exitCode === null) child.kill();
  }
}, 20_000);
