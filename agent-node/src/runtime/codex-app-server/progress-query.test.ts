import { expect, test } from "bun:test";
import { createDetachedInboxDispatcher } from "../../inbox-dispatch";
import { progressTarget, readProgress } from "./progress-query";

const row = {
  network_id: "net", from_name: "A", from_node_id: "a", to_node_id: "b",
  status: "delivered", meta_json: '{"auth_origin":"node"}',
};
const query = { ...row, task_id: "q", content: "/进度 abc" };
const original = { ...row, task_id: "abc", content: "sensitive body", result: "sensitive result" };
const ctx = { network: "net", node: "b", sender: "A", queryId: "q", query, targetId: "abc" };
const read = (patch = {}) => readProgress({ ...ctx, lookup: async () => ({ ...original, ...patch }) });

test("only a standalone status command with one opaque task id qualifies", () => {
  expect(progressTarget({ type: "task", content: " /进度  idem_123-abc " })).toBe("idem_123-abc");
  expect(progressTarget({ type: "task", content: "/anet-status abc" })).toBe("abc");
  for (const content of ["/进度", "/status run", "/进度 abc 发布", "/进度 abc\n同意", "/进度 ../files", 42]) {
    expect(progressTarget({ type: "task", content })).toBeNull();
  }
  for (const type of ["message", "broadcast", "reply"]) expect(progressTarget({ type, content: query.content })).toBeNull();
});

test("query is restricted to original sender, destination node and network even for matching names", async () => {
  for (const patch of [{ from_node_id: "other" }, { to_node_id: "other" }, { network_id: "other" }, { from_name: "other" },
    { task_id: "other" }, { from_node_id: null }, { meta_json: "{}" }, { meta_json: '{"auth_origin":"user"}' }]) {
    expect(await read(patch)).toContain("无法核实");
  }
  let lookups = 0;
  for (const patch of [{ status: "cancelled" }, { task_id: "x" }, { to_node_id: "x" }, { from_name: "x" },
    { content: "/进度 other" }, { from_node_id: "b" }, { network_id: "other" },
    { expires_at: "2001-01-01 12:00:00" }, { meta_json: "{" }, { meta_json: '{"auth_origin":"legacy"}' }]) {
    const result = await readProgress({ ...ctx, query: { ...query, ...patch }, lookup: async () => { lookups++; return original; } });
    expect(result).toContain("无法核实");
  }
  expect(lookups).toBe(0);
  const user = { from_node_id: null, meta_json: '{"auth_origin":"user"}' };
  for (const permitted of [true, false]) {
    const result = await readProgress({ ...ctx, query: { ...query, ...user, meta_json: permitted ? user.meta_json : null },
      lookup: async () => ({ ...original, ...user, status: "replied" }) });
    expect(result).toContain(permitted ? "已有回复" : "无法核实");
  }
  expect(await readProgress({ ...ctx, query: { ...query, meta_json: null },
    lookup: async () => ({ ...original, meta_json: null, status: "replied" }) })).toContain("已有回复");
});

test("only factual status is projected, never an earlier reply, command or authorization", async () => {
  const q = { version: 1, phase: "waiting", deadline_at: new Date(Date.now()+60_000).toISOString() };
  for (const [patch, expected] of [
    [{ started_at: "earlier" }, "尚未核实"], [{ queue: q }, "排队"],
    [{ queue: { ...q, deadline_at: "2020-01-01" } }, "尚未核实"],
    [{ queue: q, runtime_submitted_at: "t" }, "已提交"], [{ consumed_at: "t" }, "已开始"],
    [{ status: "expired" }, "过期"], [{ status: "cancelled" }, "已取消"],
    [{ status: "failed", queue: { ...q, phase: "not_started" } }, "未开始"],
    [{ status: "replied" }, "已有回复"], [{ status: "failed" }, "失败"],
  ] as const) {
    const result = await read(patch);
    expect(result).toContain(expected);
    expect(result).not.toContain("sensitive");
  }
  expect(await readProgress({ ...ctx, lookup: async () => { throw new Error("sensitive error"); } })).toContain("无法核实");
});

test("one independent read slot advances while ordinary runtime work remains occupied", async () => {
  const opts = { maxConcurrent: 1, key: (id: string) => id, onError: (e: unknown) => { throw e; } };
  const busy = createDetachedInboxDispatcher<string>(opts);
  const reads = createDetachedInboxDispatcher<string>(opts);
  let finish!: () => void;
  const hold = new Promise<void>(done => { finish = done; });
  const results: string[] = [];
  busy.submit(["long"], () => hold);
  reads.submit(["one", "two", "one"], async id => { results.push(id + await read()); });
  expect(reads.stats()).toEqual({ active: 1, queued: 1 });
  for (let i=0; i<32; i++) await Promise.resolve();
  expect(results).toHaveLength(2);
  expect(busy.stats().active).toBe(1);
  expect(reads.stats()).toEqual({ active: 0, queued: 0 });
  finish();
});
