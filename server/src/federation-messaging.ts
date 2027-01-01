import { canonicalPeerName, delegatedTarget, externalText, FederationAudit, socketLimit } from "./federation-security";
// RFC-044 PR3. The wire carries text, never arbitrary local metadata or credentials.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { db } from "./db";
import { isMetaRecalled } from "./task-recall";
import { federationFingerprint, pruneFederationNonces, signFederationRequest, verifyFederationRequest } from "./federation-crypto";
import { isAgentRestricted } from "./agent-access";
import { resolveToken } from "./auth";
import { directoryPath, activeFederationRoutes, exchangeHTTPS, federationIdentity, FederationHttpError, readFederationBytes } from "./federation-routes";
import { pushNetworkObserverEvent } from "./push";
import { pushInboxEvent } from "./inbox-count";
import { dispatchVerdict, inboxDenied, nodeIdentity } from "./node-permissions";
import { checkNetworkNotFrozen, consumeDailyTaskQuotaInTx } from "./tenant-quotas";
import { clientRequestIdFromMeta, idempotentTaskId } from "./task-idempotency";

const tasks = "/api/federation/v1/tasks", replies = "/api/federation/v1/replies";
const maxBytes = 65536;
const digest = (body: Buffer | string) => createHash("sha256").update(body).digest("hex");
const alias = z.string().min(1).max(128).regex(/^[^@*\s\p{C}]+$/u);
const envelope = z.object({
  origin_hub_id: z.string(), target_hub_id: z.string(), origin_alias: alias, target: alias,
  remote_task_id: z.string().regex(/^fed_out_[A-Za-z0-9_-]{1,100}$/), text: z.string().min(1),
  hop_count: z.number().int(), visited_hubs: z.array(z.string().min(1).max(64)),
  priority: z.enum(["normal","high","low"]).optional(), context: z.string().max(10000).optional(),
  ttl_seconds: z.number().int().min(1).max(86400).optional(),
  status: z.enum(["replied","failed","cancelled"]).optional(),
}).strict();
type Wire = z.infer<typeof envelope>;
type Peer = { peer_hub_id: string; management_network_id: string; peer_name: string; base_url: string;
  public_key: string; key_id: string; previous_public_key: string | null; previous_key_expires_at: number; requests_per_minute: number };
type Link = { task_id: string; peer_id: string; network_id: string; origin_task_id: string; direction: string;
  acknowledged: number; request_hash: string; reply_hash: string | null; visited: string; from_name: string; from_node_id: string | null;
  to_name: string; to_node_id: string | null; status: string; meta_json: string | null };
type Human = { userId: string; username: string };
type Input = { alias: string; task: string; from?: string; priority?: Wire["priority"]; context?: string;
  ttl_seconds?: number; parent_task_id?: string; meta?: any; attachments?: unknown };
class Denial extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
function deny(status = 403, reason = "federation_denied"): never { throw new Denial(status, reason); }
function failure(e: unknown) {
  if (e instanceof FederationHttpError) return { ok: false, error: "peer_rejected", status: e.status >= 400 && e.status < 500 ? e.status : 502, peer_status: e.status };
  if (e instanceof Denial) return { ok: false, error: e.message, status: e.status };
  return { ok: false, error: "federation_storage_error", status: 500 };
}
function peer(value: string, byName = false, lock = false): Peer {
  const row = db.get<Peer>(`SELECT * FROM hub_peers WHERE ${byName ? "peer_name" : "peer_hub_id"}=?1 AND status='active'` +
    (lock && db.dialect === "postgres" ? " FOR UPDATE" : ""), value);
  if (!row || !canonicalPeerName.test(row.peer_name) || federationFingerprint(row.public_key) !== row.key_id || !checkNetworkNotFrozen(db, row.management_network_id).ok) deny();
  return row;
}
function authorize(p: Peer, local: string, inbound: boolean) {
  const net = p.management_network_id;
  const route = activeFederationRoutes(db, p.peer_hub_id, net).find(r => r.direction === (inbound ? "inbound" : "outbound"));
  const allow = inbound ? route?.exposed_aliases : route?.allowed_senders;
  if (!Array.isArray(allow) || !allow.includes(local)) deny();
  const nodes = db.all<{ node_id: string }>("SELECT node_id FROM nodes WHERE network_id=?1 AND alias=?2 AND COALESCE(lifecycle_state,'active')='active' LIMIT 2", net, local);
  if (nodes.length !== 1 || (inbound && delegatedTarget(db, net, local))) deny();
  return nodes[0].node_id;
}
function key(p: Peer, kid: string | null) {
  if (kid === p.key_id) return p.public_key;
  if (p.previous_public_key && p.previous_key_expires_at > Date.now()/1000 && federationFingerprint(p.previous_public_key) === kid) return p.previous_public_key;
  return deny();
}
function link(id: string) {
  return db.get<Link>(`SELECT d.*,t.from_name,t.from_node_id,t.to_name,t.to_node_id,t.status,t.meta_json FROM federation_deliveries d
    JOIN tasks t ON t.task_id=d.task_id AND t.network_id=d.network_id WHERE d.task_id=?1`, id);
}
function write(sql: string, args: any[]) {
  if (db.run(sql, args).changes !== 1) deny(500, "federation_storage_error");
}
function saveTask(p: Peer, w: Wire, id: string, node: string | null, inbound: boolean, hash: string, human?: Human) {
  const net = p.management_network_id;
  if (!consumeDailyTaskQuotaInTx(db, { networkId: net }).ok) deny(429, "task_quota");
  const from = inbound ? w.origin_alias + "@" + p.peer_name : w.origin_alias;
  const to = inbound ? w.target : w.target + "@" + p.peer_name;
  const meta = JSON.stringify({ origin_type: human ? "human" : inbound ? "federated" : "node",
    origin_user_id:human?.userId, federated_peer_name:human ? p.peer_name : undefined, origin_hub_id: w.origin_hub_id,
    origin_peer_name: inbound ? p.peer_name : undefined, origin_alias: w.origin_alias, remote_task_id: w.remote_task_id });
  write(`INSERT INTO tasks(task_id,network_id,from_node_id,from_name,to_node_id,to_name,content,meta_json,status,priority,delivered_at,expires_at)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,CASE WHEN ?9='delivered' THEN datetime('now') END,datetime('now',?11))`,
    [id, net, inbound ? null : node, from, inbound ? node : null, to, w.text, meta, inbound ? "delivered" : "created", w.priority ?? "normal", "+" + (w.ttl_seconds ?? 3600) + " seconds"]);
  write(`INSERT INTO federation_deliveries(task_id,peer_id,network_id,direction,origin_task_id,request_hash,visited)
    VALUES (?1,?2,?3,?4,?5,?6,?7)`, [id,p.peer_hub_id,net,inbound ? "inbound" : "outbound",w.remote_task_id,hash,JSON.stringify(w.visited_hubs)]);
  if (inbound) write(`INSERT INTO inbox(id,task_id,network_id,node_id,session_name,type,from_session,content,context,priority,requires_response,meta_json)
    VALUES (?1,?1,?2,?3,?4,'task',?5,?6,?7,?8,'reply',?9)`, [id,net,node,to,from,w.text,w.context ?? null,w.priority ?? "normal",meta]);
}

function finish(id: string, w: Wire, hash: string) {
  if (!db.run(`UPDATE tasks SET status=?1,result=?2,completed_at=datetime('now') WHERE task_id=?3
    AND status IN ('created','delivered','acked','running')`, [w.status, w.text, id]).changes) deny(409, "task_terminal");
  write("UPDATE federation_deliveries SET reply_hash=?1 WHERE task_id=?2", [hash,id]);
}

// Unique stable inbox ID per peer + source task. A fresh proof for the same
// request can recover a lost ACK, but cannot replace content or enqueue twice.
function receive(p: Peer, w: Wire, reply: boolean, hash: string) {
  const net = p.management_network_id, id = reply ? w.remote_task_id : "fed_in_" + digest(p.peer_hub_id + ":" + w.remote_task_id);
  const from = w.origin_alias + "@" + p.peer_name;
  const prior = link(id);
  if (reply) {
    if (!prior || prior.direction !== "outbound" || prior.peer_id !== p.peer_hub_id || prior.network_id !== net ||
        prior.from_name !== w.target || prior.to_name !== from) deny();
    const node = prior.from_node_id;
    const meta = node === null ? JSON.parse(prior.meta_json ?? "null") : null;
    if (node === null ? meta?.origin_type !== "human" || !meta.origin_user_id : authorize(p,w.target,false) !== node) deny();
    if (prior.reply_hash === hash) return null;
    if (isMetaRecalled(prior.meta_json).recalled) deny(409, "task_terminal");
    if (node === null) {
      finish(id,{...w,text:w.text.replace(/[\p{Cf}\u2028\u2029]/gu,"")},hash);
      write("UPDATE tasks SET meta_json=?1 WHERE task_id=?2",[
        JSON.stringify({...meta,reply_origin_type:"federated",origin_peer_name:p.peer_name}),id]);
      return {type:"new_reply" as const,task_id:id,from,to:w.target,status:w.status,reply_attachment_count:0};
    }
    w = {...w,text:externalText(w.text)};
    finish(id, w, hash);
    const messageId = randomUUID();
    write(`INSERT INTO inbox(id,network_id,node_id,session_name,type,from_session,content,in_reply_to,requires_response,meta_json)
      VALUES (?1,?2,?3,?4,'reply',?5,?6,?7,'none',?8)`, [messageId,net,node,w.target,from,w.text,id,
      JSON.stringify({origin_type:"federated",origin_hub_id:p.peer_hub_id,origin_peer_name:p.peer_name,origin_alias:w.origin_alias,remote_task_id:id})]);
    return { type: "new_reply" as const, message_id: messageId, from, in_reply_to: id, status: w.status };
  }
  const node = authorize(p,w.target,true);
  w = {...w,text:externalText(w.text),context:w.context === undefined ? undefined : externalText(w.context)};
  if (prior) {
    if (prior.request_hash !== hash || prior.network_id !== net || prior.to_node_id !== node) deny(409, "task_conflict");
    return null;
  }
  // Re-pairing does not revive a delivery purged on revocation.
  if (db.get("SELECT 1 FROM tasks WHERE task_id=?1",id)) deny(409,"task_conflict");
  if (inboxDenied(net, { alias:w.target, nodeId:node }, {kind:"node",nodeId:null,aliases:[from]}, "federation")) deny();
  saveTask(p, w, id, node, true, hash);
  return { type: "new_task" as const, message_id: id, from, priority: w.priority ?? "normal" };
}

// Shared wire/client allowlist. Internal node profiles never cross the Hub boundary.
const entry = z.object({ alias,
  status:z.enum(["idle","working","offline","error"]).catch("offline") });
type Snapshot = { fetched_at: string; nodes: z.infer<typeof entry>[] };

function exposedNodes(p: Peer) {
  const net = p.management_network_id;
  const names = activeFederationRoutes(db,p.peer_hub_id,net).find(r => r.direction === "inbound")?.exposed_aliases;
  if (!Array.isArray(names)) return [];
  const nodes = [];
  for (const name of names) {
    if (!alias.safeParse(name).success) continue;
    const rows = db.all(`SELECT n.alias,
      (SELECT s.status FROM sessions s WHERE s.network_id=n.network_id AND s.node_id=n.node_id
       ORDER BY s.last_seen_at DESC NULLS LAST, s.updated_at DESC LIMIT 1) AS status
      FROM nodes n WHERE n.network_id=?1 AND n.alias=?2 AND COALESCE(n.lifecycle_state,'active')='active' LIMIT 2`,net,name);
    if (rows.length === 1 && !delegatedTarget(db,net,name)) nodes.push(entry.parse(rows[0]));
  }
  return nodes;
}

export async function clientDirectory(req: Request, url: URL, service?: FederationMessaging) {
  const json = (value: object, status = 200) => Response.json(value,{status,headers:{"Cache-Control":"private, no-store"}});
  if (req.method !== "GET") return json({ok:false,error:"method_not_allowed"},405);
  const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
  if (token.startsWith("ntok_")) return json({ok:false,error:"user_token_required"},403);
  const auth = token.startsWith("utok_") ? resolveToken(token) : null;
  if (!auth || auth.networkId || auth.isNodeChild) return json({ok:false,error:"unauthorized"},401);
  const uid = auth.user.user_id;
  const net = url.searchParams.get("network_id") ?? db.get<{id:string}>(
    "SELECT MIN(network_id) AS id FROM network_members WHERE user_id=?1 HAVING COUNT(*)=1",uid)?.id;
  const allowed = () => net && db.get(`SELECT 1 FROM networks n JOIN users u ON u.user_id=?1
    LEFT JOIN network_members m ON m.user_id=u.user_id AND m.network_id=n.network_id
    WHERE n.network_id=?2 AND (u.role='admin' OR m.user_id IS NOT NULL)`,uid,net) && checkNetworkNotFrozen(db,net).ok;
  if (!net || !allowed()) return json({ok:false,error:"network_access_denied"},403);
  if (!service || isAgentRestricted(uid,net)) return json({ok:true,enabled:!!service,peers:[]});
  const peers = await service.directory(net,url.searchParams.get("refresh")==="1");
  if (!allowed() || !resolveToken(token)) return json({ok:false,error:"network_access_denied"},403);
  return json({ok:true,enabled:true,peers:isAgentRestricted(uid,net) ? [] : peers});
}

export class FederationMessaging {
  private windows = new Map<string, { reset: number; count: number }>();
  private cleanup = 0;
  private directoryLimit = socketLimit(120);
  private taskLimit = socketLimit(120);
  private replyLimit = socketLimit(120);
  constructor(private readonly identity: NonNullable<ReturnType<typeof federationIdentity>>, private readonly exchange = exchangeHTTPS) {}
  private maintain() {
    const at = Date.now();
    if (this.cleanup <= at) {
      pruneFederationNonces(db);
      for (const [k,v] of this.windows) if (v.reset <= at) this.windows.delete(k);
      this.cleanup = at + 60000;
    }
    return at;
  }
  async inbound(req: Request, url: URL, ip?: string) {
    const path = url.pathname, h = req.headers;
    const headers = {"Cache-Control":"no-store"};
    const directory = path === directoryPath;
    const limit = directory ? this.directoryLimit : path === replies ? this.replyLimit : this.taskLimit;
    if (!limit(ip)) return Response.json({ok:false,error:"socket_rate_limited"},{status:429,headers});
    const audit = new FederationAudit(db,directory ? "directory" : path === replies ? "receive_reply" : "receive_task");
    let authenticating = false;
    try {
      if (url.search || (directory ? req.method !== "GET" : req.method !== "POST" || (path !== tasks && path !== replies))) deny(405, "invalid_endpoint");
      const body = await readFederationBytes(req, directory ? 0 : maxBytes);
      authenticating = true;
      const p = peer(h.get("x-anet-hub") ?? "");
      const proof = { timestamp:Number(h.get("x-anet-time")), nonce:h.get("x-anet-nonce") ?? "", signature:h.get("x-anet-signature") ?? "" };
      const publicKey = key(p, h.get("x-anet-key"));
      const at = this.maintain();
      if (!verifyFederationRequest(db, { hubId:p.peer_hub_id, publicKey }, { method:req.method, path, body }, proof)) deny(401,"invalid_proof");
      authenticating = false;
      audit.actor = audit.peer = p.peer_hub_id; audit.network = p.management_network_id; audit.name = p.peer_name;
      let window = this.windows.get(p.peer_hub_id);
      if (!window || window.reset <= at) this.windows.set(p.peer_hub_id, window = {reset:at+60000,count:0});
      if (++window.count > p.requests_per_minute) deny(429,"peer_rate_limited");
      const respond = (data: object) => {
        const raw = Buffer.from(JSON.stringify({ok:true,...data,nonce:proof.nonce}));
        if (raw.length > maxBytes) deny(413,"directory_too_large");
        const signed = signFederationRequest(this.identity,{method:req.method,path,body:raw});
        return new Response(raw,{headers:{...headers,"Content-Type":"application/json","X-Anet-Key":this.identity.keyId,
          "X-Anet-Time":String(signed.timestamp),"X-Anet-Nonce":signed.nonce,"X-Anet-Signature":signed.signature}});
      };
      if (directory) {
        const response = respond({nodes:exposedNodes(p)});
        audit.record("ok");
        return response;
      }
      let w: Wire;
      try { w = envelope.parse(JSON.parse(body.toString("utf8"))); } catch { return deny(400,"invalid_message"); }
      if (w.origin_hub_id !== p.peer_hub_id || w.target_hub_id !== this.identity.hubId || !!w.status !== (path === replies)) deny();
      if (w.hop_count < 1 || w.hop_count > 2 || w.hop_count !== w.visited_hubs.length || w.visited_hubs.includes(this.identity.hubId) ||
          w.visited_hubs.at(-1) !== p.peer_hub_id || new Set(w.visited_hubs).size !== w.hop_count) deny(409, "federation_loop");
      const event = db.transaction(() => {
        const current = peer(p.peer_hub_id, false, true);
        if (current.management_network_id !== p.management_network_id || key(current,h.get("x-anet-key")) !== publicKey) deny();
        const event = receive(current, w, path === replies, digest(body));
        audit.task = path === replies ? w.remote_task_id : "fed_in_" + digest(p.peer_hub_id + ":" + w.remote_task_id);
        audit.record("ok");
        return event;
      });
      if (event) {
        try {
          if ("reply_attachment_count" in event) pushNetworkObserverEvent(p.management_network_id,event);
          else pushInboxEvent(w.target, event, p.management_network_id);
        } catch { /* durable inbox already committed */ }
      }
      return respond({task_id:w.remote_task_id});
    } catch (e) {
      if (!authenticating && e instanceof Response) { audit.failure(e.status); return e; }
      const result = authenticating ? failure(new Denial(401,"invalid_proof")) : failure(e);
      audit.failure(result.status);
      return Response.json(result, { status:result.status,headers });
    }
  }

  private async signedExchange(p: Peer, path: string, body?: Buffer, taskId?: string) {
    this.maintain();
    const msg = {method:body ? "POST" : "GET",path,body:body ?? Buffer.alloc(0)};
    const proof = signFederationRequest(this.identity, msg);
    let result;
    try {
      result = await this.exchange(p.base_url,path,body,{ "X-Anet-Hub":this.identity.hubId,"X-Anet-Key":this.identity.keyId,
        "X-Anet-Time":String(proof.timestamp),"X-Anet-Nonce":proof.nonce,"X-Anet-Signature":proof.signature });
    } catch (err) {
      if (err instanceof FederationHttpError) throw err;
      if (err instanceof Error && ["TimeoutError","AbortError"].includes(err.name)) deny(504,"peer_timeout");
      deny(502,"peer_unreachable");
    }
    let publicKey;
    try { publicKey = key(p,result?.key_id); } catch { return deny(502,"invalid_peer_ack"); }
    if (!Buffer.isBuffer(result?.raw) || result.raw.length > (path === directoryPath ? maxBytes : 16384) ||
        !verifyFederationRequest(db,
        {hubId:p.peer_hub_id,publicKey},{...msg,body:result.raw},result.proof)) deny(502,"invalid_peer_ack");
    let ack;
    try { ack = JSON.parse(result.raw.toString("utf8")); } catch { return deny(502,"invalid_peer_ack"); }
    if (ack?.ok !== true || ack.task_id !== taskId || ack.nonce !== proof.nonce) deny(502,"invalid_peer_ack");
    return ack.nodes;
  }

  private cache = new Map<string,{expires:number; request:Promise<Snapshot>}>();
  async directory(net: string, refresh: boolean) {
    const now = Date.now();
    for (const [id,v] of this.cache) if (v.expires <= now) this.cache.delete(id);
    const rows = db.all<Peer>("SELECT * FROM hub_peers WHERE management_network_id=?1 AND status='active' ORDER BY peer_name",net);
    const results = await Promise.all(rows.map(async p => {
      const {peer_hub_id,peer_name} = p;
      const base = {peer_hub_id,peer_name,status:"enabled"};
      const id = JSON.stringify([net,peer_hub_id,p.key_id,p.base_url]);
      try {
        peer(peer_hub_id);
        let hit = this.cache.get(id);
        if (!hit || (refresh && hit.expires !== Infinity)) {
          const request = this.signedExchange(p,directoryPath).then(value => ({
            nodes:z.array(entry).max(256).parse(value), fetched_at:new Date().toISOString()
          }));
          hit = {request,expires:Infinity};
          this.cache.set(id,hit);
          try { await request; hit.expires = Date.now()+15000; }
          catch (err) { this.cache.delete(id); throw err; }
        }
        const snapshot = await hit.request;
        return {...base,fetched_at:snapshot.fetched_at,error:null,
          nodes:snapshot.nodes.map(({alias,status}) => ({alias,status,qualified_alias:alias+"@"+peer_name}))};
      } catch {
        return {...base,fetched_at:null,error:"directory_unavailable",nodes:[]};
      }
    }));
    // A peer may have been suspended, removed or re-keyed during another peer's request.
    return results.filter((_,i) => db.get(`SELECT 1 FROM hub_peers WHERE peer_hub_id=?1 AND management_network_id=?2
      AND status='active' AND key_id=?3 AND peer_name=?4`,rows[i].peer_hub_id,net,rows[i].key_id,rows[i].peer_name));
  }

  private async outbound<T>(action: string, operation: (audit: FederationAudit) => Promise<T>) {
    const audit = new FederationAudit(db,action);
    try {
      const result = await operation(audit);
      audit.record("ok");
      return result;
    } catch (e) { audit.failure(failure(e).status); throw e; }
  }

  send(net: string, token: string, input: Input) {
    return this.outbound("send_task",audit => this.dispatch(net,token,input,audit));
  }
  sendHuman(net: string, human: Human, input: Input) {
    return this.outbound("send_human_task", async audit => {
      audit.actor = "user:"+human.userId;
      audit.network = net;
      if (input.attachments !== undefined || input.meta?.attachments !== undefined) deny(400,"federation_text_only");
      if (input.parent_task_id !== undefined) deny(400,"parent_task_forbidden");
      const [target,name,...extra] = input.alias.split("@");
      if (!human.userId || !alias.safeParse(human.username).success ||
          (input.from !== undefined && input.from !== human.username) || !target || !name || extra.length) deny();
      const p = peer(name,true);
      if (p.management_network_id !== net) deny();
      return this.deliver(net,input,audit,p,target,human.username,null,[this.identity.hubId],human);
    });
  }

  private async dispatch(net: string, token: string, input: Input, audit: FederationAudit) {
    if (input.attachments !== undefined || input.meta?.attachments !== undefined) deny(400,"federation_text_only");
    const actor = nodeIdentity(token,net);
    const [target,name,...extra] = input.alias.split("@");
    if (!actor?.nodeId || !actor.aliases[0] || (input.from && input.from !== actor.aliases[0]) ||
        !target || !name || extra.length || dispatchVerdict(actor,{alias:input.alias,nodeId:null})) deny();

    const sender = actor.aliases[0], p = peer(name,true);
    if (p.management_network_id !== net || authorize(p,sender,false) !== actor.nodeId) deny();
    const parents = input.parent_task_id ? [] : db.all<{task_id:string}>(
      `SELECT t.task_id FROM tasks t JOIN federation_deliveries d ON d.task_id=t.task_id
       WHERE t.network_id=?1 AND t.to_node_id=?2 AND d.direction='inbound'
       AND t.status IN ('delivered','acked','running') LIMIT 2`,net,actor.nodeId);
    if (parents.length > 1) deny(409,"parent_task_required");
    const parentId = input.parent_task_id || parents[0]?.task_id;
    const parent = parentId && link(parentId);
    if (parentId && !parent && !db.get("SELECT 1 FROM tasks WHERE task_id=?1 AND network_id=?2 AND to_node_id=?3",parentId,net,actor.nodeId)) deny();
    let visited: string[] = [];
    if (parent) {
      if (parent.network_id !== net || parent.to_node_id !== actor.nodeId || parent.direction !== "inbound") deny();
      visited = JSON.parse(parent.visited);
    }
    if (visited.length >= 2 || visited.includes(p.peer_hub_id)) deny(409,"federation_loop");
    visited.push(this.identity.hubId);
    return this.deliver(net,input,audit,p,target,sender,actor.nodeId,visited);
  }

  private async deliver(net: string, input: Input, audit: FederationAudit, p: Peer, target: string,
      sender: string, node: string | null, visited: string[], human?: Human) {
    const actorId = human ? "user:"+human.userId : node!;
    const request = clientRequestIdFromMeta(input.meta);
    const id = "fed_out_" + (request ? idempotentTaskId(net,actorId,request) : randomUUID());
    audit.actor = actorId; audit.network = net; audit.name = p.peer_name; audit.peer = p.peer_hub_id; audit.task = id;
    const w = envelope.safeParse({origin_hub_id:this.identity.hubId,target_hub_id:p.peer_hub_id,origin_alias:sender,target,
      text:input.task,remote_task_id:id,visited_hubs:visited,hop_count:visited.length,priority:input.priority ?? "normal",
      context:input.context,ttl_seconds:input.ttl_seconds});
    if (!w.success) deny(400,"invalid_message");
    const body = Buffer.from(JSON.stringify(w.data));
    if (body.length > maxBytes) deny(413,"payload_too_large");
    const prior = link(id);
    const hash = digest(body);
    if (prior && (prior.from_node_id !== node || prior.request_hash !== hash)) deny(409,"task_conflict");
    if (prior && human) {
      const meta = JSON.parse(prior.meta_json ?? "null");
      if (meta?.origin_type !== "human" || meta.origin_user_id !== human.userId || prior.network_id !== net ||
          prior.direction !== "outbound" || prior.peer_id !== p.peer_hub_id || prior.to_name !== input.alias) deny(409,"task_conflict");
      if (meta.recalled === true) deny(409,"task_terminal");
    }
    if (!prior && db.get("SELECT 1 FROM tasks WHERE task_id=?1",id)) deny(409,"task_conflict");
    // Persist the attempt before crossing the network. An unavailable audit
    // store must stop the send, including retries of a previously lost ACK.
    if (!prior?.acknowledged) db.transaction(() => {
      if (!prior) saveTask(p,w.data,id,node,false,hash,human);
      audit.record("pending");
    });
    if (!prior?.acknowledged) {
      if (prior && prior.status !== "created" && !prior.reply_hash) deny(409,"task_terminal");
      await this.signedExchange(p,tasks,body,id);
      const delivered = db.transaction(() => {
        write("UPDATE federation_deliveries SET acknowledged=1 WHERE task_id=?1", [id]);
        return db.run("UPDATE tasks SET status='delivered',delivered_at=datetime('now') WHERE task_id=?1 AND status='created'", [id]);
      });
      if (human && delivered.changes) {
        try {
          pushNetworkObserverEvent(net,{type:"new_task",task_id:id,from:sender,to:input.alias,status:"delivered",
            priority:w.data.priority,request_attachment_count:0});
        } catch { /* already committed */ }
      }
    }
    return {ok:true,task_id:id,message_id:id,alias:input.alias,queued:true,status:"delivered"};
  }

  reply(net: string, token: string, id: string, text: string, status: Wire["status"], target?: string) {
    return this.outbound("send_reply",audit => this.respond(audit,net,token,id,text,status,target));
  }
  private async respond(audit: FederationAudit,net: string, token: string, id: string, text: string, status: Wire["status"], target?: string) {
    const row = link(id), actor = nodeIdentity(token,net);
    if (!row || row.direction !== "inbound" || row.network_id !== net || !actor?.nodeId || row.to_node_id !== actor.nodeId ||
        (target && target !== row.from_name)) deny();
    if (isMetaRecalled(row.meta_json).recalled) deny(409, "task_terminal");
    const p = peer(row.peer_id);
    if (p.management_network_id !== net || authorize(p,row.to_name,true) !== actor.nodeId) deny();
    audit.actor = actor.nodeId; audit.network = net; audit.name = p.peer_name; audit.peer = p.peer_hub_id; audit.task = id;
    const w: Wire = { origin_hub_id:this.identity.hubId,target_hub_id:p.peer_hub_id,origin_alias:row.to_name,
      target:row.from_name.split("@")[0],remote_task_id:row.origin_task_id,text,status,visited_hubs:[this.identity.hubId],hop_count:1 };
    const body = Buffer.from(JSON.stringify(w));
    if (body.length > maxBytes) deny(413,"payload_too_large");
    const hash = digest(body);
    if (row.reply_hash !== hash) {
      if (!["delivered","acked","running"].includes(row.status)) deny(409,"task_terminal");
      audit.record("pending");
      await this.signedExchange(p,replies,body,row.origin_task_id);
      db.transaction(() => {
        finish(id,w,hash);
        db.run("UPDATE inbox SET acked=1 WHERE task_id=?1 AND network_id=?2", [id,net]);
      });
    }
    return {ok:true,task_id:id,reply_queued:true,status};
  }
}

let gateway: FederationMessaging | undefined;
export function startFederationMessaging() {
  const id = process.env.COMMHUB_FEDERATION_MESSAGING === "1" && federationIdentity(db,process.env);
  gateway = id ? new FederationMessaging(id) : undefined;
  return gateway;
}
export async function federatedSend(net: string | null | undefined, token: string | null | undefined, input: Input) {
  try {
    if (!gateway) deny(503,"federation_messaging_disabled");
    if (!net || !token) deny();
    return await gateway.send(net,token,input);
  } catch(e) { return failure(e); }
}
export async function federatedSendHuman(net: string, human: Human, input: Input) {
  try {
    if (!gateway) deny(503,"federation_messaging_disabled");
    return await gateway.sendHuman(net,human,input);
  } catch(e) { return failure(e); }
}
export async function federatedReply(net: string | null | undefined, token: string | null | undefined,
  id: string, text: string, status: Wire["status"], target?: string) {
  try {
    if (!gateway) deny(503,"federation_messaging_disabled");
    if (!net || !token) deny();
    return await gateway.reply(net,token,id,text,status,target);
  } catch(e) { return failure(e); }
}
