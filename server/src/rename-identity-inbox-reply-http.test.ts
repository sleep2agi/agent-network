// #6853 (Refs #6482 / #1532) — rename identity continuity across:
// 1. Offline rename: pending pre-rename inbox rows remain visible via get_inbox
//    and ackable via ack_inbox for the SAME (network_id, node_id).
// 2. Online concurrent rename: in-flight send_reply carrying the committed
//    historical alias in from_session passes fromIdentityMismatchReply and
//    records the canonical post-rename alias, while cross-node, cross-network,
//    uncommitted/aborted, delete+recreate, and reclaimed-alias spoofing fail closed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "anet-6853-rename-id-"));
const dbPath = join(dir, "hub.db");
const hash = (t: string) => createHash("sha256").update(t).digest("hex");
const HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": "2025-03-26",
};

let hub: any;
let base = "";
let db: any;
let prepareRename: any;
let commitRename: any;
let abortRename: any;
let resolveCommittedHistoricalAliasesForNode: any;
let isCommittedHistoricalAliasForNode: any;

const NET1 = "net_6853_a";
const NET2 = "net_6853_b";
const USR1 = "usr_6853_owner";
const USR2 = "usr_6853_other";

function seedNode(opts: { nodeId: string; alias: string; netId: string; ownerId: string; token: string }) {
  const tokenId = `tok_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id)
     VALUES (?1, ?2, ?2, ?3, ?4)`,
    [opts.nodeId, opts.alias, opts.netId, opts.ownerId],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, network_id, status, updated_at, last_seen_at)
     VALUES (?1, ?2, ?3, ?4, 'idle', datetime('now'), datetime('now'))`,
    [`res_${opts.nodeId}`, opts.alias, opts.nodeId, opts.netId],
  );
  db.run(
    `INSERT INTO api_tokens (token_id, token_hash, user_id, network_id, name, scope, bound_node_id)
     VALUES (?1, ?2, ?3, ?4, ?5, 'network', ?6)`,
    [tokenId, hash(opts.token), opts.ownerId, opts.netId, `node:${opts.alias}`, opts.nodeId],
  );
  return tokenId;
}

async function mcpCall(name: string, args: Record<string, unknown>, token: string): Promise<any> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, ...HEADERS },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const line = text.split("\n").filter((l) => l.startsWith("data:")).pop() ?? text;
  const rpc = JSON.parse(line.replace(/^data:\s*/, ""));
  const bodyText = rpc?.result?.content?.[0]?.text;
  return { status: res.status, rpc, data: bodyText ? JSON.parse(bodyText) : null };
}

beforeAll(async () => {
  process.env.NODE_ENV = "test";
  process.env.COMMHUB_DB ||= dbPath;
  delete process.env.DATABASE_URL;
  const dbMod = await import("./db.js");
  db = dbMod.db;
  const renameMod = await import("./rename.js");
  prepareRename = renameMod.prepareRename;
  commitRename = renameMod.commitRename;
  abortRename = renameMod.abortRename;
  resolveCommittedHistoricalAliasesForNode = renameMod.resolveCommittedHistoricalAliasesForNode;
  isCommittedHistoricalAliasForNode = renameMod.isCommittedHistoricalAliasForNode;

  db.run("INSERT INTO users (user_id, username, password_hash, role) VALUES (?1, 'owner6853', 'x', 'user')", [USR1]);
  db.run("INSERT INTO users (user_id, username, password_hash, role) VALUES (?1, 'other6853', 'x', 'user')", [USR2]);
  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'NetA', ?2)", [NET1, USR1]);
  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'NetB', ?2)", [NET2, USR2]);
  db.run("INSERT INTO network_members (network_id, user_id, role) VALUES (?1, ?2, 'owner')", [NET1, USR1]);
  db.run("INSERT INTO network_members (network_id, user_id, role) VALUES (?1, ?2, 'owner')", [NET2, USR2]);

  const srvMod = await import("./server.js");
  hub = srvMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

describe("#6853 rename identity helpers (unit)", () => {
  test("chains A→B→C bind to node_id and fail closed for prepared/aborted/cross-net/squatter", () => {
    const n1 = `n_u1_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: n1, alias: "u-a", netId: NET1, ownerId: USR1, token: `ntok_${n1}` });

    // Prepared (uncommitted) must NOT expose historical alias
    const prep = prepareRename(USR1, NET1, "u-a", "u-b");
    expect(prep.ok).toBe(true);
    expect(resolveCommittedHistoricalAliasesForNode(NET1, "u-b", n1)).toEqual([]);
    expect(isCommittedHistoricalAliasForNode(NET1, "u-b", n1, "u-a")).toBe(false);

    // Aborted rename must NOT expose historical alias
    const prepAbort = prepareRename(USR1, NET1, "u-a", "u-aborted");
    expect(prepAbort.ok).toBe(true);
    expect(abortRename(USR1, prepAbort.txn_id!).ok).toBe(true);
    expect(isCommittedHistoricalAliasForNode(NET1, "u-aborted", n1, "u-a")).toBe(false);

    // Commit A→B then B→C
    expect(commitRename(USR1, prep.txn_id!).ok).toBe(true);
    const prep2 = prepareRename(USR1, NET1, "u-b", "u-c");
    expect(prep2.ok).toBe(true);
    expect(commitRename(USR1, prep2.txn_id!).ok).toBe(true);

    expect(resolveCommittedHistoricalAliasesForNode(NET1, "u-c", n1)).toEqual(["u-b", "u-a"]);
    expect(isCommittedHistoricalAliasForNode(NET1, "u-c", n1, "u-a")).toBe(true);
    expect(isCommittedHistoricalAliasForNode(NET1, "u-c", n1, "u-b")).toBe(true);

    // Cross-network node with identical alias "u-c" cannot inherit NET1 history
    const nNet2 = `n_u2_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: nNet2, alias: "u-c", netId: NET2, ownerId: USR2, token: `ntok_${nNet2}` });
    expect(resolveCommittedHistoricalAliasesForNode(NET2, "u-c", nNet2)).toEqual([]);
    expect(isCommittedHistoricalAliasForNode(NET2, "u-c", nNet2, "u-a")).toBe(false);

    // Delete + recreate squatter at "u-c" in same network gets new node_id → fail-closed
    db.run("DELETE FROM nodes WHERE node_id = ?1", [n1]);
    db.run("DELETE FROM sessions WHERE node_id = ?1", [n1]);
    const nSquat = `n_usq_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: nSquat, alias: "u-c", netId: NET1, ownerId: USR1, token: `ntok_${nSquat}` });
    expect(resolveCommittedHistoricalAliasesForNode(NET1, "u-c", nSquat)).toEqual([]);
    expect(isCommittedHistoricalAliasForNode(NET1, "u-c", nSquat, "u-a")).toBe(false);
  });
});

describe("#6853 offline rename pending inbox visibility & ack_inbox (HTTP MCP)", () => {
  test("pre-rename pending task is visible in get_inbox (plain/human_first/message_id) and ackable via ack_inbox, isolated by node_id and network_id", async () => {
    const senderTok = `ntok_send_${randomUUID().slice(0, 8)}`;
    const workerId = `n_off_${randomUUID().slice(0, 8)}`;
    const workerTok = `ntok_off_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: `n_snd_${randomUUID().slice(0, 8)}`, alias: "off-sender", netId: NET1, ownerId: USR1, token: senderTok });
    seedNode({ nodeId: workerId, alias: "off-old", netId: NET1, ownerId: USR1, token: workerTok });

    // Dispatch task before offline rename (lands in inbox with session_name='off-old', node_id=workerId)
    const sent = await mcpCall("send_task", { alias: "off-old", task: "pending-before-offline-rename" }, senderTok);
    expect(sent.data.ok).toBe(true);
    const taskId = sent.data.message_id as string;
    expect(typeof taskId).toBe("string");
    expect(db.get("SELECT session_name, node_id FROM inbox WHERE id = ?1", taskId)).toEqual({ session_name: "off-old", node_id: workerId });

    // Offline rename: off-old → off-mid → off-new
    const p1 = prepareRename(USR1, NET1, "off-old", "off-mid");
    expect(commitRename(USR1, p1.txn_id!).ok).toBe(true);
    const p2 = prepareRename(USR1, NET1, "off-mid", "off-new");
    expect(commitRename(USR1, p2.txn_id!).ok).toBe(true);

    // Another node reclaims freed alias 'off-old' and receives its own task (must NEVER leak to workerId)
    const reuserId = `n_reu_${randomUUID().slice(0, 8)}`;
    const reuserTok = `ntok_reu_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: reuserId, alias: "off-old", netId: NET1, ownerId: USR1, token: reuserTok });
    const foreignTaskId = `tsk_reuser_${randomUUID().slice(0, 8)}`;
    db.run(
      `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id)
       VALUES (?1, ?1, 'off-old', ?2, 'task', 'normal', 'belongs-to-reuser', 'off-sender', 'reply', ?3)`,
      [foreignTaskId, reuserId, NET1],
    );

    // Cross-network node named 'off-new' must NEVER see NET1's pending task
    const net2NodeId = `n_xnet_${randomUUID().slice(0, 8)}`;
    const net2Tok = `ntok_xnet_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: net2NodeId, alias: "off-new", netId: NET2, ownerId: USR2, token: net2Tok });
    const crossRead = await mcpCall("get_inbox", { alias: "off-new" }, net2Tok);
    expect(crossRead.data.ok).toBe(true);
    expect(crossRead.data.total_pending).toBe(0);
    expect(crossRead.data.messages).toHaveLength(0);
    const crossAck = await mcpCall("ack_inbox", { alias: "off-new", message_id: taskId }, net2Tok);
    expect(crossAck.data.ok).toBe(false);

    // Worker (off-new) sees ONLY its own pre-rename task across plain, human_first, and message_id modes
    const plain = await mcpCall("get_inbox", { alias: "off-new" }, workerTok);
    expect(plain.data.ok).toBe(true);
    expect(plain.data.total_pending).toBe(1);
    expect(plain.data.messages.map((m: any) => m.id)).toEqual([taskId]);

    const humanFirst = await mcpCall("get_inbox", { alias: "off-new", human_first: true }, workerTok);
    expect(humanFirst.data.ok).toBe(true);
    expect(humanFirst.data.total_pending).toBe(1);
    expect(humanFirst.data.messages.map((m: any) => m.id)).toEqual([taskId]);

    const byId = await mcpCall("get_inbox", { alias: "off-new", message_id: taskId }, workerTok);
    expect(byId.data.ok).toBe(true);
    expect(byId.data.messages.map((m: any) => m.id)).toEqual([taskId]);

    // Worker cannot ACK reuser's inbox row at 'off-old'
    const badAck = await mcpCall("ack_inbox", { alias: "off-new", message_id: foreignTaskId }, workerTok);
    expect(badAck.data.ok).toBe(false);

    // Worker ACKs its own pre-rename task cleanly (inbox.acked=1 + tasks.status='acked')
    const goodAck = await mcpCall("ack_inbox", { alias: "off-new", message_id: taskId }, workerTok);
    expect(goodAck.data.ok).toBe(true);
    expect(db.get("SELECT acked FROM inbox WHERE id = ?1", taskId)).toEqual({ acked: 1 });
    expect(db.get("SELECT status FROM tasks WHERE task_id = ?1", taskId)).toEqual({ status: "acked" });

    const afterAck = await mcpCall("get_inbox", { alias: "off-new" }, workerTok);
    expect(afterAck.data.total_pending).toBe(0);
    expect(afterAck.data.messages).toHaveLength(0);
  });
});

describe("#6853 online concurrent rename in-flight reply & spoofing guards (HTTP MCP)", () => {
  test("allows in-flight send_reply with committed historical from_session and rejects all spoofing shapes", async () => {
    const senderTok = `ntok_rsnd_${randomUUID().slice(0, 8)}`;
    const liveId = `n_live_${randomUUID().slice(0, 8)}`;
    const liveTok = `ntok_live_${randomUUID().slice(0, 8)}`;
    const peerId = `n_peer_${randomUUID().slice(0, 8)}`;
    const peerTok = `ntok_peer_${randomUUID().slice(0, 8)}`;
    const net2Id = `n_n2_${randomUUID().slice(0, 8)}`;
    const net2Tok = `ntok_n2_${randomUUID().slice(0, 8)}`;

    seedNode({ nodeId: `n_rsnd_${randomUUID().slice(0, 8)}`, alias: "rep-sender", netId: NET1, ownerId: USR1, token: senderTok });
    seedNode({ nodeId: liveId, alias: "live-old", netId: NET1, ownerId: USR1, token: liveTok });
    seedNode({ nodeId: peerId, alias: "live-peer", netId: NET1, ownerId: USR1, token: peerTok });
    seedNode({ nodeId: net2Id, alias: "live-new", netId: NET2, ownerId: USR2, token: net2Tok });

    // Dispatch task to live-old while online
    const sent = await mcpCall("send_task", { alias: "live-old", task: "in-flight-work" }, senderTok);
    expect(sent.data.ok).toBe(true);
    const taskId = sent.data.message_id as string;
    expect(typeof taskId).toBe("string");

    // Aborted rename does NOT permit spoofing
    const prepAborted = prepareRename(USR1, NET1, "live-old", "live-aborted");
    expect(prepAborted.ok).toBe(true);
    expect(abortRename(USR1, prepAborted.txn_id!).ok).toBe(true);
    const abortedSpoof = await mcpCall(
      "send_reply",
      { alias: "rep-sender", text: "aborted-spoof", in_reply_to: taskId, from_session: "live-aborted" },
      liveTok,
    );
    expect(abortedSpoof.data.ok).toBe(false);
    expect(abortedSpoof.data.error).toBe("from_session_identity_mismatch");

    // Prepared (uncommitted) rename does NOT permit spoofing
    const prep = prepareRename(USR1, NET1, "live-old", "live-new");
    expect(prep.ok).toBe(true);
    const beforeCommitSpoof = await mcpCall(
      "send_reply",
      { alias: "rep-sender", text: "premature", in_reply_to: taskId, from_session: "live-new" },
      liveTok,
    );
    expect(beforeCommitSpoof.data.ok).toBe(false);
    expect(beforeCommitSpoof.data.error).toBe("from_session_identity_mismatch");

    // Commit online rename live-old → live-new while reply is in flight
    expect(commitRename(USR1, prep.txn_id!).ok).toBe(true);

    // Unrelated node in same network spoofing live-old → rejected
    const crossNodeSpoof = await mcpCall(
      "send_reply",
      { alias: "rep-sender", text: "spoof-same-net", in_reply_to: taskId, from_session: "live-old" },
      peerTok,
    );
    expect(crossNodeSpoof.data.ok).toBe(false);
    expect(crossNodeSpoof.data.error).toBe("from_session_identity_mismatch");

    // Cross-network node with alias live-new spoofing live-old → rejected
    const crossNetSpoof = await mcpCall(
      "send_message",
      { alias: "live-new", message: "spoof-cross-net", from_session: "live-old" },
      net2Tok,
    );
    expect(crossNetSpoof.data.ok).toBe(false);
    expect(crossNetSpoof.data.error).toBe("from_session_identity_mismatch");

    // Legitimate in-flight send_reply from liveId carrying stale from_session='live-old' → accepted & canonicalized to 'live-new'
    const inflight = await mcpCall(
      "send_reply",
      { alias: "rep-sender", text: "completed-in-flight", in_reply_to: taskId, from_session: "live-old" },
      liveTok,
    );
    expect(inflight.data.ok).toBe(true);
    expect(db.get("SELECT status, result FROM tasks WHERE task_id = ?1", taskId)).toEqual({
      status: "replied",
      result: "completed-in-flight",
    });
    expect(db.get("SELECT from_session FROM inbox WHERE id = ?1", inflight.data.message_id)).toEqual({
      from_session: "live-new",
    });

    // Once another node reclaims freed alias 'live-old', liveId ('live-new') can no longer use 'live-old'
    const newcomerId = `n_newc_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: newcomerId, alias: "live-old", netId: NET1, ownerId: USR1, token: `ntok_${newcomerId}` });
    const afterReclaim = await mcpCall(
      "send_message",
      { alias: "rep-sender", message: "stale-after-reclaim", from_session: "live-old" },
      liveTok,
    );
    expect(afterReclaim.data.ok).toBe(false);
    expect(afterReclaim.data.error).toBe("from_session_identity_mismatch");

    // Delete liveId + recreate squatter with same alias 'live-new' (new node_id) → cannot spoof 'live-old'
    db.run("DELETE FROM nodes WHERE node_id = ?1", [newcomerId]);
    db.run("DELETE FROM sessions WHERE node_id = ?1", [newcomerId]);
    db.run("DELETE FROM nodes WHERE node_id = ?1", [liveId]);
    db.run("DELETE FROM sessions WHERE node_id = ?1", [liveId]);
    const squatId = `n_sq_${randomUUID().slice(0, 8)}`;
    const squatTok = `ntok_sq_${randomUUID().slice(0, 8)}`;
    seedNode({ nodeId: squatId, alias: "live-new", netId: NET1, ownerId: USR1, token: squatTok });
    const squatterSpoof = await mcpCall(
      "send_message",
      { alias: "rep-sender", message: "squatter-spoof", from_session: "live-old" },
      squatTok,
    );
    expect(squatterSpoof.data.ok).toBe(false);
    expect(squatterSpoof.data.error).toBe("from_session_identity_mismatch");
  });
});
