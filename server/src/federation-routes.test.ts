import "./require-explicit-test-db";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { SQLiteAdapter } from "./db-adapter";
import { db, FEDERATION_SCHEMA_SQL } from "./db";
import { addNetworkMember, register, resolveToken } from "./auth";
import { generateHubIdentity, loadOrCreateHubIdentity, signFederationRequest } from "./federation-crypto";
import { createFederationRouter, rotationMessage } from "./federation-routes";

const left = "https://left.example", right = "https://right.example";
const discover = "/.well-known/anet-hub.json", peers = "/api/federation/peers", invites = "/api/federation/invites";
const rightDb = new SQLiteAdapter(new Database(":memory:"));
const leftKey = randomBytes(32), rightKey = randomBytes(32);
const originalKey = process.env.COMMHUB_FEDERATION_KEY, originalUrl = process.env.COMMHUB_PUBLIC_URL;
const servers: ReturnType<typeof Bun.serve>[] = [];
let port = 0, a = 0, b = 0;
let owner: string, admin: string, member: string, node: string, hubAdmin: string, other: string, network: string;
let discoveryCalls = 0, claimStatus = 0;
let replay: any, corruptAck = false, corruptDiscovery = false;

async function api(p: number, path: string, token = "", method = "GET", body?: object) {
  const response = await fetch(`http://127.0.0.1:${p}${path}`, {
    method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() as any };
}

// Two real HTTP listeners and independent stores. The only test substitution
// maps the two fixture HTTPS origins to their isolated loopback listeners.
async function exchange(origin: string, path: string, data?: object) {
  if (origin !== left && origin !== right) throw Error("unexpected destination");
  if (data) replay = data;
  else discoveryCalls++;
  const r = await api(origin === left ? a : b, path, "", data ? "POST" : "GET", data);
  if (data) claimStatus = r.status;
  if (r.status !== 200) throw Error("peer rejected");
  if (corruptDiscovery && !data) return { ...r.data, hub_id: "mismatch" };
  if (corruptAck && data) return { proof: { ...r.data.proof, signature: "bad" } };
  return r.data;
}
function listen(handler: ReturnType<typeof createFederationRouter>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => handler(req, new URL(req.url)) });
  servers.push(server);
  return server.port!;
}

beforeAll(async () => {
  const pw = randomBytes(24).toString("hex");
  hubAdmin = register("federation_root", pw).token!;
  const account = register("federation_owner", pw);
  owner = account.token!;
  node = account.network_token!;
  network = account.network_id!;
  const elevated = register("federation_admin", pw), user = register("federation_member", pw);
  admin = elevated.token!;
  member = user.token!;
  other = user.network_id!;
  expect(addNetworkMember(network, elevated.user!.user_id, "admin").ok).toBe(true);
  expect(addNetworkMember(network, user.user!.user_id, "member").ok).toBe(true);
  for (const [alias, net] of [["local", network], ["foreign", other]]) {
    db.run("INSERT INTO nodes(node_id,node_name,alias,network_id) VALUES (?1,?1,?1,?2)", [alias, net]);
  }
  const { bootServer } = await import("./server");
  delete process.env.COMMHUB_FEDERATION_KEY;
  const disabled = bootServer({ hostname: "127.0.0.1", port: 0 });
  try {
    const r = await api(disabled.port!, discover);
    expect(r.status).toBe(503);
    expect(r.data.error).toBe("federation_disabled");
    expect(db.get("SELECT 1 FROM hub_identity")).toBeNull();
  } finally { disabled.stop(true); }
  process.env.COMMHUB_FEDERATION_KEY = leftKey.toString("hex");
  process.env.COMMHUB_PUBLIC_URL = left;
  const hub = bootServer({ hostname: "127.0.0.1", port: 0 });
  servers.push(hub);
  port = hub.port!;
  rightDb.exec(FEDERATION_SCHEMA_SQL);
  rightDb.exec(`CREATE TABLE audit_log(action TEXT,target_type TEXT,target_id TEXT,detail TEXT,network_id TEXT);
    CREATE TABLE networks(network_id TEXT PRIMARY KEY);
    CREATE TABLE users(user_id TEXT, role TEXT);
    CREATE TABLE network_members(user_id TEXT, network_id TEXT, role TEXT);`);
  rightDb.run("INSERT INTO users VALUES (?1,'user')", [account.user!.user_id]);
  rightDb.run("INSERT INTO networks VALUES (?1)", [network]);
  rightDb.run("INSERT INTO network_members VALUES (?1,?2,'owner')", [account.user!.user_id, network]);
  a = listen(createFederationRouter(db, resolveToken, exchange));
  b = listen(createFederationRouter(rightDb, resolveToken, exchange, {
    COMMHUB_FEDERATION_KEY: rightKey.toString("hex"), COMMHUB_PUBLIC_URL: right,
  }));
}, 30000);

beforeEach(() => {
  for (const store of [db, rightDb]) {
    store.exec("DELETE FROM federation_routes; DELETE FROM hub_peers; DELETE FROM federation_nonces;");
  }
  corruptDiscovery = corruptAck = false;
});

afterAll(() => {
  for (const s of servers) s.stop(true);
  rightDb.close();
  if (originalKey === undefined) delete process.env.COMMHUB_FEDERATION_KEY;
  else process.env.COMMHUB_FEDERATION_KEY = originalKey;
  if (originalUrl === undefined) delete process.env.COMMHUB_PUBLIC_URL;
  else process.env.COMMHUB_PUBLIC_URL = originalUrl;
});

test("discovery returns only the public identity and management requires a human network administrator", async () => {
  const info = await api(port, discover);
  expect(info.status).toBe(200);
  expect(Object.keys(info.data).sort()).toEqual(["federation_version","fingerprint","hub_id","key_id","public_key"]);
  expect(info.data.fingerprint).toBe(info.data.key_id);
  expect(info.data.federation_version).toBe(1);
  expect((await api(port, invites, owner, "POST", { payload: "x".repeat(32769) })).status).toBe(413);
  expect((await api(port, "/api/federation/handshake", node, "POST", {})).status).toBe(403);
  const scope = "?network_id=" + network;
  for (const [path, method] of [[invites,"POST"],[peers,"GET"],[peers + "/accept","POST"],
    [peers + "/x","PATCH"],[peers + "/x","DELETE"],[peers + "/x/routes","PUT"]]) {
    for (const token of [node, member, "ntok_invalid"]) {
      expect((await api(port, path + scope, token, method)).status).toBe(403);
    }
  }
  const peer_fingerprint = (await api(b, discover)).data.fingerprint;
  for (const token of [owner, admin, hubAdmin]) {
    expect((await api(port, peers + scope, token)).status).toBe(200);
    expect((await api(port, invites, token, "POST", { network_id: network, peer_fingerprint })).status).toBe(200);
  }
});

async function invite() {
  const r = await api(b, invites, owner, "POST", { peer_name: "left", peer_fingerprint: (await api(a, discover)).data.fingerprint });
  expect(r.status).toBe(200);
  return { code: r.data.code, fingerprint: r.data.fingerprint, peer_name: "right" };
}
const accept = (body: object) => api(a, peers + "/accept", owner, "POST", body);
const list = async () => (await api(port, peers, owner)).data.peers;

test("bilateral challenge, independent pin, single use, route scoping and explicit revocation cleanup", async () => {
  const data = await invite();
  for (const peer_name of ["x@y", "a b", "a\tb", "a\u0000", ""]) {
    expect((await accept({ ...data, peer_name })).status).toBe(400);
  }
  expect((await accept({ ...data, fingerprint: "0".repeat(64) })).status).toBe(400);
  corruptDiscovery = true;
  expect((await accept(data)).status).toBe(400);
  corruptDiscovery = false;
  expect((await list()).length).toBe(0);
  const attempts = await Promise.all([accept(data), accept(data)]);
  expect(attempts.filter(x => x.status === 200).length).toBe(1);
  const r = attempts.find(x => x.status === 200)!;
  expect((await list())[0].routes).toEqual([]);
  expect((await api(b, peers, owner)).data.peers[0].peer_name).toBe("left");
  expect((await accept(data)).status).toBe(409);
  expect((await api(b, "/api/federation/handshake", "", "POST", replay)).status).toBe(409);
  const path = peers + "/" + r.data.peer_id;
  const permit = { direction: "inbound", exposed_aliases: ["local"] };
  const hidden = await api(port, path, member, "DELETE");
  expect(hidden.status).toBe(404);
  expect(hidden).toEqual(await api(port, peers+"/unknown", member, "DELETE"));
  expect((await api(port, path + "/routes", member, "PUT", { ...permit, network_id: other })).status).toBe(404);
  expect((await api(port, path + "/routes", admin, "PUT", { ...permit, exposed_aliases: ["foreign"] })).status).toBe(400);
  expect((await api(port, path + "/routes", admin, "PUT", permit)).status).toBe(200);
  expect((await api(port, path + "/routes", owner, "PUT", { direction: "outbound", allowed_senders: ["local"] })).status).toBe(200);
  expect((await list())[0].routes.length).toBe(2);
  db.run("INSERT INTO federation_deliveries(task_id,peer_id,network_id,direction,origin_task_id,request_hash,visited) VALUES ('cleanup',?1,?2,'inbound','id','hash','[]')",[r.data.peer_id,network]);
  for (const status of ["suspended","active","revoked"]) {
    expect((await api(port, path, owner, "PATCH", { status })).status).toBe(200);
    expect((await list())[0].routes.length).toBe(status === "active" ? 2 : 0);
  }
  expect(db.get("SELECT 1 FROM federation_routes")).toBeNull();
  expect(db.get("SELECT 1 FROM federation_deliveries")).toBeNull();
  expect((await api(port, path, owner, "PATCH", { status: "active" })).status).toBe(409);
  expect((await api(port, path, owner, "DELETE")).status).toBe(200);
  const logs = db.all<{action:string;detail:string}>("SELECT action,detail FROM audit_log WHERE target_type='federation'");
  for (const op of ["accept","routes","suspended","active","revoked","delete"]) {
    expect(logs.some(l=>l.action==="federation."+op && JSON.parse(l.detail).result==="ok")).toBe(true);
  }
  expect(JSON.stringify(logs).includes(data.code)).toBe(false);
  expect((await accept(data)).status).not.toBe(200);
  expect((await list()).length).toBe(0);
  expect((await api(b, peers + "/" + (await api(a, discover)).data.hub_id, owner, "DELETE")).status).toBe(200);
});

test("rotation requires two fresh proofs over the same deadline, keys are unique and deletion clears ACLs", async () => {
  const r = await accept(await invite());
  expect(r.status).toBe(200);
  const path = peers + "/" + r.data.peer_id;
  const old = loadOrCreateHubIdentity(rightDb, rightKey), next = generateHubIdentity();
  const local = (await api(port, discover)).data.hub_id;
  const until = Math.floor(Date.now()/1000) + 600;
  const msg = rotationMessage(local, old.hubId, old.keyId, next.publicKey, until);
  const rotation = { public_key: next.publicKey, previous_key_expires_at: until,
    old_proof: signFederationRequest(old, msg), new_proof: signFederationRequest(next, msg) };
  const patch = (change: object) => api(port, path, owner, "PATCH", { rotation: { ...rotation, ...change } });
  for (const change of [{ old_proof: null }, { new_proof: null }, { previous_key_expires_at: until + 1 },
    { previous_key_expires_at: 0 }, { new_proof: signFederationRequest(old, msg) }]) {
    expect((await patch(change)).status).not.toBe(200);
  }
  expect((await patch({})).status).toBe(200);
  const rotations = db.all<{detail:string}>("SELECT detail FROM audit_log WHERE action='federation.rotate'");
  expect(rotations.some(r=>JSON.parse(r.detail).result==="ok")).toBe(true);
  expect(rotations.some(r=>r.detail.includes(next.publicKey) || r.detail.includes(rotation.old_proof.signature))).toBe(false);
  expect((await patch({})).status).not.toBe(200);
  expect((await list())[0].key_id).toBe(next.keyId);
  expect((await list())[0].previous_public_key).toBe(old.publicKey);
  expect(() => db.run(`INSERT INTO hub_peers (peer_hub_id,peer_name,base_url,public_key,key_id)
    VALUES ('dup','dup','https://dup.example',?1,?2)`, [next.publicKey, next.keyId])).toThrow();
  db.run("UPDATE hub_peers SET key_id='wrong'");
  expect((await api(port, peers, owner)).status).toBe(409);
  db.run("UPDATE hub_peers SET key_id=?1", [next.keyId]);
  expect((await api(port, path + "/routes", owner, "PUT", { direction: "inbound", exposed_aliases: ["local"] })).status).toBe(200);
  expect((await api(port, path, owner, "DELETE")).status).toBe(200);
  expect(db.get("SELECT 1 FROM federation_routes")).toBeNull();
  expect((await api(b, peers + "/" + local, owner, "DELETE")).status).toBe(200);
});

test("a forged receipt cannot commit the accepting side", async () => {
  corruptAck = true;
  try {
    expect((await accept(await invite())).status).toBe(403);
    expect((await list()).length).toBe(0);
  } finally { corruptAck = false; }
});

test("issuance requires an independent lowercase SHA-256 fingerprint", async () => {
  for (const peer_fingerprint of [undefined, null, "", "a".repeat(63), "A".repeat(64), "g".repeat(64)]) {
    expect((await api(b, invites, owner, "POST", { peer_fingerprint })).status).toBe(400);
  }
  expect(rightDb.get("SELECT 1 FROM federation_nonces")).toBeNull();
});

test("missing legacy or mismatched pin rejects before discovery and leaves the invitation intact", async () => {
  const data = await invite();
  const original = rightDb.get<{ enrollment: string }>("SELECT enrollment FROM federation_nonces")!.enrollment;
  const before = discoveryCalls;
  for (const pin of [undefined, "0".repeat(64)]) {
    rightDb.run("UPDATE federation_nonces SET enrollment=?1", [JSON.stringify({ ...JSON.parse(original), pin })]);
    claimStatus = 0;
    expect((await accept(data)).status).not.toBe(200);
    expect(claimStatus).toBe(403);
    expect(discoveryCalls).toBe(before);
    expect(rightDb.get("SELECT 1 FROM hub_peers")).toBeNull();
  }
  rightDb.run("UPDATE federation_nonces SET enrollment=?1", [original]);
  expect((await accept(data)).status).toBe(200);
});

test("handshake limits requests before decoding and ignores spoofed forwarding headers", async () => {
  for (let i = 0; i <= 20; i++) {
    const r = await fetch(`http://127.0.0.1:${port}/api/federation/handshake`, {
      method: "POST", body: "{}", headers: { "X-Forwarded-For": `192.0.2.${i + 1}` },
    });
    expect(r.status).toBe(i < 20 ? 400 : 429);
    await r.text();
  }
});

test("handshake buckets isolate addresses and normalize IPv4-mapped peers", async () => {
  const route = createFederationRouter(db, resolveToken, exchange);
  const url = new URL("/api/federation/handshake", left);
  const send = (ip: string) => route(new Request(url, { method: "POST" }), url, ip);
  for (let i = 0; i < 20; i++) await send("192.0.2.1");
  expect((await send("::ffff:192.0.2.1")).status).toBe(429);
  expect((await send("192.0.2.2")).status).toBe(400);
});

test("withdrawn manager authority cannot redeem an outstanding invitation", async () => {
  const data = await invite();
  rightDb.run("UPDATE network_members SET role='member'");
  try {
    expect((await accept(data)).status).not.toBe(200);
    expect(rightDb.get("SELECT 1 FROM hub_peers")).toBeNull();
  } finally { rightDb.run("UPDATE network_members SET role='owner'"); }
  expect((await accept(data)).status).toBe(200);
});

test("discovery has its own socket bucket and never caches", async () => {
  const handler = createFederationRouter(db,resolveToken,exchange);
  const url = new URL(left+discover);
  for(let i=0;i<=60;i++) {
    const r = await handler(new Request(url,{headers:{"X-Forwarded-For":"192.0.2."+i}}),url,"192.0.2.1");
    expect(r.status).toBe(i===60 ? 429 : 200);
    expect(r.headers.get("cache-control")).toBe("no-store");
  }
  expect((await handler(new Request(url),url,"192.0.2.2")).status).toBe(200);
});

test("canonical ASCII names and database uniqueness apply on both sides",async () => {
  const data = await invite();
  const peer_fingerprint = data.fingerprint;
  for (const peer_name of ["Hub","аbc","_bad","a@b","a b","a".repeat(64)]) {
    expect((await api(port,invites,owner,"POST",{peer_name,peer_fingerprint})).status).toBe(400);
    expect((await accept({...data,peer_name})).status).toBe(400);
  }
  const accepted = await accept({...data,peer_name:"right.1-x_y"});
  expect(accepted.status).toBe(200);
  const k = generateHubIdentity();
  expect(()=>db.run(`INSERT INTO hub_peers(peer_hub_id,peer_name,base_url,public_key,key_id)
    VALUES (?1,'RIGHT.1-X_Y','https://unique.example',?2,?3)`,[k.hubId,k.publicKey,k.keyId])).toThrow();
  const id = accepted.data.peer_id;
  db.run("INSERT INTO federation_deliveries(task_id,peer_id,network_id,direction,origin_task_id,request_hash,visited) VALUES ('del',?1,?2,'outbound','id','hash','[]')",[id,network]);
  expect((await api(port,peers+"/"+id,owner,"DELETE")).status).toBe(200);
  expect(db.get("SELECT 1 FROM federation_deliveries WHERE task_id='del'")).toBeNull();
  for (const [store,action] of [[db,"invite"],[rightDb,"claim"]] as const) {
    const rows = store.all<{detail:string}>("SELECT detail FROM audit_log WHERE action=?1", "federation."+action);
    expect(rows.some(r=>JSON.parse(r.detail).result==="ok")).toBe(true);
    expect(rows.some(r=>r.detail.includes(data.code) || r.detail.includes(data.fingerprint))).toBe(false);
  }
});

test("federation headers never authorize local management or MCP calls",async () => {
  for (const path of ["/api/providers","/api/secrets","/api/federation/invites","/api/nodes/local/rules","/mcp"]) {
    const r = await fetch("http://127.0.0.1:"+port+path,{method:"POST",headers:{"X-Anet-Hub":"external",
      "X-Anet-Signature":"invalid",Authorization:"Bearer "+owner},body:"{}"});
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ok:false,error:"federation_denied"});
  }
});

test("inbound routes reject delegated credentials without mistaking the parent for the child", async () => {
  const paired = await accept(await invite());
  expect(paired.status).toBe(200);
  const path = peers+"/"+paired.data.peer_id+"/routes";
  const expose = () => api(port,path,owner,"PUT",{direction:"inbound",exposed_aliases:["local"]});
  const uid = resolveToken(owner)!.user.user_id;
  const id = randomBytes(16).toString("hex");
  db.run(`INSERT INTO api_tokens(token_id,token_hash,user_id,network_id,name,scope,role,bound_node_id)
    VALUES (?1,?2,?3,?4,'node:previous','network','node_child','local')`,[id,randomBytes(32).toString("hex"),uid,network]);
  try {
    const denied = await expose();
    expect(denied.status).toBe(400);
    expect(denied.data.error).toBe("delegated_target");
    db.run("UPDATE api_tokens SET role=NULL,delegated_from_node_id='parent',bound_node_id=NULL,name='node:local' WHERE token_id=?1",[id]);
    expect((await expose()).status).toBe(400);
    expect((await list())[0].routes).toEqual([]);
    db.run("UPDATE api_tokens SET delegated_from_node_id='local',bound_node_id='another' WHERE token_id=?1",[id]);
    expect((await expose()).status).toBe(200);
  } finally { db.run("DELETE FROM api_tokens WHERE token_id=?1",[id]); }
});
