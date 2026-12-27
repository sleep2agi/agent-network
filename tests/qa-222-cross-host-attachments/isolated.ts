// #1205. Run with run-isolated.sh or native.ts. All users and credentials live in
// the throwaway Hub. Never print response bodies or credentialed requests.
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createDeliveryAckTracker, deliveryAckKey } from "../../agent-node/src/runtime/inbox-ack";
import { resolveAttachmentToLocalPath, type AttachmentDescriptor } from "../../agent-node/src/runtime/fetch-attachment";

const port = process.env.QA222_LOCAL_PORT;
if (port && !/^[1-9][0-9]{0,4}$/.test(port)) throw new Error("Invalid test port");
const hub = port ? `http://127.0.0.1:${port}` : "http://isolated-hub:9238";
const scratch = port ? process.cwd() : "/tmp";
const cacheDir = join(scratch, "node-cache");
function checkPrivateFile(path: string) {
  const stat = statSync(path);
  check(stat.isFile(), "missing regular file");
  // Windows grants access through ACLs, not POSIX mode bits.
  if (process.platform !== "win32") check((stat.mode & 0o777) === 0o600, "file permissions");
}
let stage = "start";
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}
async function api(path: string, auth?: string, data?: object) {
  stage = path;
  const multipart = data instanceof FormData;
  const res = await fetch(hub + path, {
    method: data ? "POST" : "GET",
    headers: {
      ...(auth && { Authorization: "Bearer " + auth }),
      ...(data && !multipart && { "Content-Type": "application/json" }),
    },
    body: multipart ? data : data ? JSON.stringify(data) : undefined,
  });
  check(res.ok, "http " + res.status);
  return await res.json();
}

async function mcp(auth: string, name: string, args: Record<string, unknown>) {
  stage = name;
  const res = await fetch(hub + "/mcp", {
    method: "POST", headers: {
      Authorization: "Bearer " + auth, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  check(res.ok, "http " + res.status);
  const raw = await res.text();
  const event = raw.split("\n").filter(line => line.startsWith("data:")).at(-1);
  const result = JSON.parse(event ? event.slice(5) : raw);
  const body = JSON.parse(result.result.content[0].text);
  check(body.ok, "unexpected tool rejection");
  return body;
}

const alias = "remote1205";
const persistPath = join(scratch, "pending-acks.json");
type Receipt = { auth: string; network: string; task: string };

async function pending(receipt: Receipt) {
  const { messages } = await mcp(receipt.auth, "get_inbox", { alias, message_id: receipt.task });
  check(messages.length === 1 && messages[0].task_id === receipt.task, "pending transport");
  return messages[0];
}

async function recoverAck(receipt: Receipt) {
  const row = await pending(receipt);
  const key = deliveryAckKey(receipt.network, alias, row, receipt.task);
  const tracker = createDeliveryAckTracker({ persistPath });
  // Exercise the production admission predicate before any file or model work.
  check(tracker.needsAck(key), "delivery must be ACK-only after restart");
  await tracker.acknowledge(key, async () => {
    await mcp(receipt.auth, "ack_inbox", { alias, message_id: row.id });
  });
  check(!createDeliveryAckTracker({ persistPath }).needsAck(key), "pending receipt removed");
}

type Input = { auth: string; network: string; descriptor: AttachmentDescriptor };
async function readFile(input: Input, interrupt: boolean) {
  let probes = 0, downloads = 0;
  const observed = async (url: string, options: RequestInit) => {
    check(url.startsWith(hub + "/api/files/") && !url.includes("?"), "unexpected URL");
    check(new Headers(options.headers).get("authorization") === "Bearer " + input.auth, "missing header");
    const response = await fetch(url, options);
    if (url.endsWith("/direct")) {
      probes++;
    } else {
      downloads++;
      if (interrupt && downloads === 1 && response.ok) {
        const raw = new Uint8Array(await response.arrayBuffer());
        let first = true;
        // Inject a read error at the resolver boundary, after one chunk.
        return new Response(new ReadableStream({
          pull(controller) {
            if (first) {
              first = false;
              controller.enqueue(raw.subarray(0, 2));
            } else controller.error(new Error("interrupted"));
          },
        }));
      }
    }
    return response;
  };
  const result = await resolveAttachmentToLocalPath(input.descriptor, {
    hubUrl: hub, authToken: input.auth, networkId: input.network, nodeId: alias,
    cacheDir, fetch: observed as unknown as typeof fetch,
  });
  return { result, probes, downloads };
}
async function register(username: string, nodeAlias = username) {
  const user = await api("/api/auth/register", undefined, {
    username, password: randomUUID() + "X!3", email: username + "@test.local",
  });
  const network = (await api("/api/auth/me", user.token)).networks[0].network_id;
  const node = await api("/api/auth/node-token", user.token, { network_id: network, node_name: nodeAlias, node_id: nodeAlias });
  check(node.token && network, "register");
  return { user: user.token as string, auth: node.token as string, network: network as string };
}
async function run() {
  if (!port) check(!existsSync("/tmp/hub-only"), "shared uploads");
  const sender = await register("owner1205", alias);
  await mcp(sender.auth, "report_status", { alias, node_id: alias, resume_id: "remote-session", status: "idle" });
  const stranger = await register("other1205");
  const fixtures: [string, string, Buffer][] = [
    ["note.txt", "text/plain", Buffer.from("hello, 跨容器\n")],
    ["pixel.png", "image/png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")],
    ["env", "application/octet-stream", Buffer.from("COLOR=blue\n")],
  ];
  for (const [name, mime, bytes] of fixtures) {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mime }), name);
    const uploaded = await api("/api/upload", sender.user, form);
    check(uploaded.file_id && uploaded.size === bytes.length, "upload metadata");
    const descriptor = { file_id: uploaded.file_id, name, mime, size: uploaded.size };
    const dispatched = await mcp(sender.user, "send_task", {
      alias, task: "Verify " + name, network_id: sender.network, meta: { attachments: [descriptor] },
    });
    const receipt = { auth: sender.auth, network: sender.network, task: dispatched.task_id ?? dispatched.message_id };
    const row = await pending(receipt);
    const received = row.meta.attachments[0];
    check(received.file_id === uploaded.file_id && received.name === name, "attachment routing");
    const input = { auth: sender.auth, network: sender.network, descriptor: received };
    stage = name + " interrupted read";
    const { result, probes, downloads } = await readFile(input, true);
    check(result.ok && !result.cached && probes === 2 && downloads === 2, "retry count");
    const local = result.localPath;
    checkPrivateFile(local);
    check(readFileSync(local).equals(bytes), "byte comparison");
    stage = name + " cache after reader restart";
    // A fresh process receives the session on stdin only, never on argv.
    const child = Bun.spawn([process.execPath, import.meta.path, "again"], {
      stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "ignore",
    });
    check(await child.exited === 0, "restarted process");
    const reused = JSON.parse(await new Response(child.stdout).text());
    check(reused.probes === 1 && reused.downloads === 0 && reused.result.cached && reused.result.localPath === local, "cache");
    stage = name + " authorization and integrity";
    const foreign = await readFile({ ...input, auth: stranger.auth }, false);
    check(!foreign.result.ok && ["auth_failed", "not_found"].includes(foreign.result.code), "other network");
    const changed = await readFile({ ...input, descriptor: { ...descriptor, sha256: createHash("sha256").update("wrong").digest("hex") } }, false);
    check(!changed.result.ok && changed.result.code === "integrity_failed" && changed.downloads === 0, "digest");
    check(readFileSync(local).equals(bytes), "intact original");
    // Drop the first ACK before it reaches the Hub. Only a durable receipt
    // may prevent this still-unread transport from becoming a second turn.
    stage = name + " lost ACK";
    const key = deliveryAckKey(receipt.network, alias, row, receipt.task);
    const tracker = createDeliveryAckTracker({ persistPath });
    const lost = new Error("offline");
    try {
      await tracker.acknowledge(key, async () => { throw lost; });
      throw new Error("ACK did not fail");
    } catch (error) { if (error !== lost) throw error; }
    check(tracker.needsAck(key), "ACK persistence");
    checkPrivateFile(persistPath);
    const worker = Bun.spawn([process.execPath, import.meta.path, "ack"], {
      stdin: new Blob([JSON.stringify(receipt)]), stdout: "ignore", stderr: "ignore",
    });
    check(await worker.exited === 0, "ACK after restart");
    const after = await mcp(sender.auth, "get_inbox", { alias, message_id: receipt.task });
    check(after.messages.length === 0, "ACK was not applied");
    await mcp(sender.auth, "send_reply", { in_reply_to: receipt.task, text: "Verified " + name });
    const detail = await mcp(sender.user, "get_task", { task_id: receipt.task });
    check(detail.task.status === "replied" && detail.task.result === "Verified " + name, "sender receipt");
    console.log("PASS", name, "exact bytes, one retry, authorized restart, foreign denial, digest mismatch, ACK-only recovery");
  }
  stage = "cache cleanup";
  check(readdirSync(cacheDir).length === fixtures.length, "unexpected copies");
  check(!readdirSync(cacheDir).some(p => p.includes(".tmp-")), "partial files");
  console.log("PASS", "three cache objects, no partial downloads");
}
try {
  if (process.argv[2] === "again") console.log(JSON.stringify(await readFile(await Bun.stdin.json(), false)));
  else if (process.argv[2] === "ack") await recoverAck(await Bun.stdin.json());
  else await run();
} catch (e) {
  // Allow only known labels and response codes, never untrusted exception text.
  console.error("FAIL at", stage, e instanceof Error && /^http \d{3}$/.test(e.message) ? e.message : "");
  process.exitCode = 1;
}
