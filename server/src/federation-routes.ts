import { canonicalPeerName, delegatedTarget, FederationAudit, socketLimit } from "./federation-security";
// RFC-044 PR2. No delivery endpoints. A peer belongs to its inviting network.
import { createHash } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { LoginIpRateLimiter, normalizePeerIp } from "./auth_login_guard";
import type { DbAdapter } from "./db-adapter";
import { checkNetworkNotFrozen } from "./tenant-quotas";
import {
  consumeConnectionCode, decodeConnectionCode, federationFingerprint, issueConnectionCode,
  loadOrCreateHubIdentity, pruneFederationNonces, signFederationRequest, verifyFederationRequest,
} from "./federation-crypto";
import { federationOrigin, resolveFederationTarget } from "./federation-ssrf";

// Opt in with COMMHUB_FEDERATION_KEY (32 random bytes as hex) and a trusted
// COMMHUB_PUBLIC_URL. Never derive this origin from Host or forwarded headers.
// Administrators pass network_id in JSON or the query. Invites require
// peer_fingerprint and may set the local peer_name. Accept requires code, peer_name
// and an independently obtained fingerprint. Routes replace one direction.
export const directoryPath = "/api/federation/v1/directory";
const discovery = "/.well-known/anet-hub.json";
const claim = "/api/federation/handshake";
const peers = "/api/federation/peers";
const now = () => Math.floor(Date.now() / 1000);
const hash = (code: string) => createHash("sha256").update(code).digest("hex");
type Peer = { peer_hub_id: string; peer_name: string; management_network_id: string; public_key: string;
  key_id: string; status: string; base_url: string; requests_per_minute: number };
type Authenticate = (token: string) => { user: { user_id: string }; networkId: string | null; isNodeChild?: boolean } | null;
type Exchange = (origin: string, path: string, data?: object, headers?: Record<string, string>) => Promise<any>;

function json(body: object, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
function reject(status = 400, error = "invalid_federation_request"): never {
  throw json({ ok: false, error }, status);
}
function validName(name: unknown): string {
  if (typeof name !== "string" || !canonicalPeerName.test(name)) reject();
  return name;
}

// Exiting the async iterator early destroys the underlying HTTP response.
export async function readFederationResponse(res: AsyncIterable<Buffer>, path: string) {
  const max = path === directoryPath ? 65536 : 16384;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > max) throw new RangeError("federation_response_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

// Dial only the validated address. No global agent, automatic redirect or DNS retry.
export const exchangeHTTPS: Exchange = async (origin, path, data, headers) => {
  const directory = path === directoryPath;
  if (!directory && path !== discovery && path !== claim && path !== "/api/federation/v1/tasks" && path !== "/api/federation/v1/replies") reject();
  const deadline = performance.now() + 3000;
  const { address, hostname } = await Promise.race([
    resolveFederationTarget(origin),
    new Promise<never>((_, fail) => AbortSignal.timeout(directory ? 3000 : 5000).addEventListener("abort", () => fail())),
  ]);
  if (directory && performance.now() >= deadline) throw new DOMException("timeout","TimeoutError");
  const url = new URL(origin);
  return new Promise((resolve, fail) => {
    const req = request({
      hostname: address, port: url.port || 443, path, method: data ? "POST" : "GET",
      servername: isIP(hostname) ? undefined : hostname, agent: false, minVersion: "TLSv1.2",
      rejectUnauthorized: true, headers: { ...headers, Host: url.host, "Content-Type": "application/json" },
    }, res => {
      res.on("error", fail);
      // node:https.request never follows a Location header (redirect: "error").
      if (res.statusCode !== 200) { fail(new FederationHttpError(res.statusCode ?? 502)); res.destroy(); return; }
      readFederationResponse(res,path).then(raw => {
        if (path.startsWith("/api/federation/v1/")) {
          resolve({raw,key_id:res.headers["x-anet-key"],proof:{timestamp:Number(res.headers["x-anet-time"]),
            nonce:res.headers["x-anet-nonce"],signature:res.headers["x-anet-signature"]}});
          return;
        }
        resolve(JSON.parse(raw.toString()));
      }).catch(fail);
    });
    const timer = setTimeout(() => { fail(new DOMException("timeout","TimeoutError")); req.destroy(); },directory ? Math.max(0,deadline-performance.now()) : 8000);
    req.once("close", () => clearTimeout(timer));
    req.on("error", fail);
    req.end(Buffer.isBuffer(data) ? data : data ? JSON.stringify(data) : undefined);
  });
};

export class FederationHttpError extends Error {
  constructor(readonly status: number) { super("remote_rejected"); }
}

export async function readFederationBytes(req: Request, max: number) {
  if (Number(req.headers.get("content-length")) > max) reject(413, "payload_too_large");
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.byteLength) > max) { void reader.cancel().catch(() => {}); reject(413, "payload_too_large"); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function checked(p: Peer | null): Peer {
  if (!p) reject(404, "peer_not_found");
  if (federationFingerprint(p.public_key) !== p.key_id) reject(409, "peer_key_mismatch");
  return p;
}

export function activeFederationRoutes(db: DbAdapter, peerId: string, networkId: string) {
  return db.all<{ direction: string; exposed_aliases: string; allowed_senders: string; public_key: string; key_id: string }>(
    `SELECT r.direction, r.exposed_aliases, r.allowed_senders, p.public_key, p.key_id
     FROM federation_routes r JOIN hub_peers p ON p.peer_hub_id = r.peer_hub_id AND p.status = 'active'
     WHERE r.peer_hub_id = ?1 AND r.local_network_id = ?2 AND p.management_network_id = ?2`, peerId, networkId
  ).map(r => {
    if (federationFingerprint(r.public_key) !== r.key_id) reject(409, "peer_key_mismatch");
    return { direction: r.direction, exposed_aliases: JSON.parse(r.exposed_aliases), allowed_senders: JSON.parse(r.allowed_senders) };
  });
}

function message(path: string, data: unknown) {
  return { method: "POST", path, body: Buffer.from(JSON.stringify(data)) };
}

// Both signatures cover the destination, peer, old key, replacement and deadline.
// Callers produce separate fresh signFederationRequest proofs over this message.
export function rotationMessage(target: string, peer: string, oldKeyId: string, nextKey: string, until: number) {
  return message("/api/federation/rotate", [target, peer, oldKeyId, nextKey, until]);
}

function changePeer(db: DbAdapter, localId: string, p: Peer, method: string, routes: boolean, b: any) {
  const peer = p.peer_hub_id, network = p.management_network_id;
  const clear = () => {
    db.run("DELETE FROM federation_routes WHERE peer_hub_id = ?1", [peer]);
    db.run("DELETE FROM federation_deliveries WHERE peer_id = ?1", [peer]);
  };
  if (method === "DELETE" && !routes) {
    clear();
    db.run("DELETE FROM hub_peers WHERE peer_hub_id = ?1", [peer]);
    return;
  }
  if (p.status === "revoked") reject(409, "peer_revoked");
  if (method === "PUT" && routes) {
    if (p.status !== "active" || (b.local_network_id && b.local_network_id !== network)) reject(403);
    const { direction, exposed_aliases = [], allowed_senders = [] } = b;
    if (!["inbound", "outbound"].includes(direction)) reject();
    for (const list of [exposed_aliases, allowed_senders]) {
      if (!Array.isArray(list) || list.length > 256 || new Set(list).size !== list.length) reject();
      for (const alias of list) {
        if (typeof alias !== "string" || !alias || alias.length > 128 || /[@*\s\p{C}]/u.test(alias)) reject();
        if (direction === "inbound" && delegatedTarget(db, network, alias)) reject(400, "delegated_target");
        if (!db.get("SELECT 1 FROM nodes WHERE network_id = ?1 AND alias = ?2 AND COALESCE(lifecycle_state,'active') = 'active'", network, alias)) reject();
      }
    }
    if (direction === "inbound" ? allowed_senders.length : exposed_aliases.length) reject();
    db.run(`INSERT INTO federation_routes (peer_hub_id,direction,local_network_id,exposed_aliases,allowed_senders)
            VALUES (?1,?2,?3,?4,?5) ON CONFLICT(peer_hub_id,direction,local_network_id)
            DO UPDATE SET exposed_aliases=excluded.exposed_aliases, allowed_senders=excluded.allowed_senders`,
      [peer, direction, network, JSON.stringify(exposed_aliases), JSON.stringify(allowed_senders)]);
    return;
  }
  if (method !== "PATCH" || routes) reject(405);
  if (b.rotation) {
    if (Object.keys(b).some(k => !["network_id", "rotation"].includes(k))) reject();
    const { public_key, previous_key_expires_at: until, old_proof, new_proof } = b.rotation;
    const next = federationFingerprint(public_key);
    if (next === p.key_id || !Number.isSafeInteger(until) || until <= now() || until > now() + 86400) reject();
    if (db.get("SELECT 1 FROM hub_peers WHERE previous_public_key=?1 AND previous_key_expires_at>?2", public_key, now())) reject(409);
    const msg = rotationMessage(localId, peer, p.key_id, public_key, until);
    if (!verifyFederationRequest(db, { hubId: peer, publicKey: p.public_key }, msg, old_proof) ||
        !verifyFederationRequest(db, { hubId: peer, publicKey: public_key }, msg, new_proof)) reject(403);
    db.run(`UPDATE hub_peers SET previous_public_key=public_key, previous_key_expires_at=?1,
            public_key=?2, key_id=?3 WHERE peer_hub_id=?4`, [until, public_key, next, peer]);
    return;
  }
  if (!["active","suspended","revoked"].includes(b.status) || Object.keys(b).some(k => !["network_id","status"].includes(k))) reject();
  if (b.status === "revoked") clear();
  db.run("UPDATE hub_peers SET status=?1 WHERE peer_hub_id=?2", [b.status, peer]);
}

export function federationIdentity(db: DbAdapter, env: NodeJS.ProcessEnv) {
  const secret = env.COMMHUB_FEDERATION_KEY;
  let identity: ReturnType<typeof loadOrCreateHubIdentity> | undefined;
  if (secret && /^[a-f0-9]{64}$/i.test(secret) && db.atomicTransactions) {
    const key = Buffer.from(secret, "hex");
    try {
      // Legacy case collisions must disable federation only, not prevent Hub startup.
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_peer_name_ci ON hub_peers(lower(peer_name))");
      identity = loadOrCreateHubIdentity(db, key);
    } catch { /* disabled, never replace a broken key or silently rename a peer */ }
    finally { key.fill(0); }
  }
  return identity;
}

export function createFederationRouter(db: DbAdapter, authenticate: Authenticate,
  exchange: Exchange = exchangeHTTPS, env: NodeJS.ProcessEnv = process.env) {
  const id = federationIdentity(db, env);
  const publicUrl = env.COMMHUB_PUBLIC_URL;
  const origin = () => publicUrl ? federationOrigin(publicUrl) : reject(503, "federation_public_url_required");
  const authorize = (uid: string, network: string) => {
    if (!network || typeof network !== "string" || !db.get(`SELECT 1 FROM users u JOIN networks n ON n.network_id=?1
      LEFT JOIN network_members m ON m.network_id=n.network_id AND m.user_id=u.user_id
      WHERE u.user_id=?2 AND (u.role='admin' OR m.role IN ('owner','admin'))`, network, uid) ||
      !checkNetworkNotFrozen(db, network).ok) reject(403, "network_admin_required");
  };
  const enroll = (uid: string, network: string, name: string, hubId: string, url: string, key: string) => {
    authorize(uid, network);
    if (hubId === id!.hubId || key === id!.publicKey || url === origin()) reject();
    if (db.get("SELECT 1 FROM hub_peers WHERE previous_public_key=?1 AND previous_key_expires_at>?2", key, now())) reject(409);
    db.run(`INSERT INTO hub_peers (peer_hub_id,management_network_id,peer_name,base_url,public_key,key_id,status)
      VALUES (?1,?2,?3,?4,?5,?6,'active')`, [hubId, network, validName(name), url, key, federationFingerprint(key)]);
  };
  // Separate from login. Use the socket peer, never caller-supplied forwarding headers.
  const discoveryLimit = socketLimit(60);
  const claimLimit = new LoginIpRateLimiter(60_000, 20);
  let lastCleanup = 0;

  return async (req: Request, url: URL, peerIp?: string): Promise<Response> => {
    const path = url.pathname, method = req.method;
    const audit = new FederationAudit(db, path === claim ? "claim" : path === peers+"/accept" ? "accept"
      : path === "/api/federation/invites" ? "invite" : method === "GET" ? "list" : "manage");
    try {
      if (path === discovery && !discoveryLimit(peerIp)) reject(429,"discovery_rate_limited");
      const authorization = req.headers.get("authorization");
      const token = authorization?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
      if (path !== discovery && (token.startsWith("ntok_") || url.searchParams.has("token"))) reject(403);
      if (!id) reject(503, "federation_disabled");
      const self = { hub_id: id.hubId, public_key: id.publicKey, key_id: id.keyId, fingerprint: id.keyId, federation_version: 1 };
      if (path === discovery) return method === "GET" ? json(self) : reject(405);
      if (lastCleanup + 60 <= now()) { pruneFederationNonces(db); lastCleanup = now(); }
      const human = token.startsWith("utok_") ? authenticate(token) : null;
      if (path !== claim && (!human || human.networkId || human.isNodeChild)) reject(403, "human_required");
      if (path === claim && (authorization || method !== "POST" || url.search)) reject(403);
      if (path === claim && !claimLimit.check(normalizePeerIp(peerIp) || "unknown").allowed) reject(429, "handshake_rate_limited");
      const raw = await readFederationBytes(req, 32768);
      const b = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      if (!b || typeof b !== "object" || Array.isArray(b)) reject();

      // Hub-to-Hub callback only. An invitation is a capability issued by an
      // administrator, not authorization to select their network or aliases.
      if (path === claim) {
        const { code, hub_id, public_key, hub_url, proof } = b;
        const invitation = decodeConnectionCode(code, id.keyId);
        if (invitation.hubId !== id.hubId || invitation.origin !== origin()) reject(403);
        const record = db.get<{ enrollment: string }>(`SELECT enrollment FROM federation_nonces
          WHERE scope=?1 AND nonce_hash=?2 AND expires_at>?3`, "invite:" + id.hubId, hash(code), now());
        if (!record?.enrollment) reject(409, "invite_unavailable");
        const { uid, network, name, pin } = JSON.parse(record.enrollment);
        let fingerprint: string;
        try { fingerprint = federationFingerprint(public_key); } catch { return reject(403); }
        if (!pin || pin !== fingerprint) reject(403);
        authorize(uid, network);
        const remote = federationOrigin(hub_url);
        const transcript = [hash(code), id.hubId, hub_id, public_key, remote];
        if (!verifyFederationRequest(db, { hubId: hub_id, publicKey: public_key }, message(claim, transcript), proof)) reject(403);
        const info = await exchange(remote, discovery);
        if (info.federation_version !== 1 || info.hub_id !== hub_id || info.public_key !== public_key ||
            info.fingerprint !== info.key_id || info.key_id !== fingerprint) reject(403);
        return db.transaction(() => {
          if (!consumeConnectionCode(db, id, code)) reject(409, "invite_unavailable");
          const assigned = name ?? "peer_" + hub_id.slice(0, 12).toLowerCase();
          enroll(uid, network, assigned, hub_id, remote, public_key);
          audit.actor = uid; audit.network = network; audit.peer = hub_id;
          audit.name = assigned;
          audit.record("ok");
          return json({ proof: signFederationRequest(id, message(claim, [...transcript, proof.nonce])) });
        });
      }

      const uid = human!.user.user_id;
      audit.actor = uid;
      if (b.network_id !== undefined && url.searchParams.has("network_id") && b.network_id !== url.searchParams.get("network_id")) reject();
      const match = path === peers + "/accept" ? null : path.match(/^\/api\/federation\/peers\/([A-Za-z0-9_-]+)(\/routes)?$/);
      const network = b.network_id ?? url.searchParams.get("network_id") ?? (match
        ? db.get<{id:string}>(`SELECT p.management_network_id AS id FROM hub_peers p JOIN users u ON u.user_id=?1
          LEFT JOIN network_members m ON m.network_id=p.management_network_id AND m.user_id=u.user_id
          WHERE p.peer_hub_id=?2 AND (u.role='admin' OR m.role IN ('owner','admin'))`,uid,match[1])?.id
        : db.get<{ id: string }>("SELECT MIN(network_id) AS id FROM network_members WHERE user_id=?1 HAVING COUNT(*)=1", uid)?.id);
      if (!network && match) reject(404,"peer_not_found");
      authorize(uid, network);
      audit.network = network;
      if (path === "/api/federation/invites" && method === "POST") {
        if (b.peer_name !== undefined) validName(b.peer_name);
        if (typeof b.peer_fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(b.peer_fingerprint)) reject();
        return db.transaction(() => {
          const at = now();
          const code = issueConnectionCode(db, id, origin(), at);
          const context = JSON.stringify({ uid, network, name: b.peer_name, pin: b.peer_fingerprint });
          if (db.run("UPDATE federation_nonces SET enrollment=?1 WHERE scope=?2 AND nonce_hash=?3",
            [context, "invite:" + id.hubId, hash(code)]).changes !== 1) reject();
          audit.name = b.peer_name; audit.record("ok");
          return json({ code, fingerprint: id.keyId, expires_at: at + 900 });
        });
      }
      if (path === peers + "/accept" && method === "POST") {
        const name = validName(b.peer_name);
        const peer = decodeConnectionCode(b.code, b.fingerprint);
        if (peer.hubId === id.hubId || peer.origin === origin() || peer.publicKey === id.publicKey) reject();
        if (db.get("SELECT 1 FROM hub_peers WHERE peer_hub_id=?1 OR lower(peer_name)=?2 OR public_key=?3 OR base_url=?4",
          peer.hubId, name, peer.publicKey, peer.origin)) reject(409, "peer_conflict");
        if (db.get("SELECT 1 FROM federation_nonces WHERE scope='accepted' AND nonce_hash=?1", hash(b.code))) reject(409);
        const transcript = [hash(b.code), peer.hubId, id.hubId, id.publicKey, origin()];
        const proof = signFederationRequest(id, message(claim, transcript));
        audit.name = name; audit.record("pending");
        const ack = await exchange(peer.origin, claim, { code: b.code, hub_id: id.hubId, public_key: id.publicKey, hub_url: origin(), proof });
        return db.transaction(() => {
          if (!verifyFederationRequest(db, peer, message(claim, [...transcript, proof.nonce]), ack.proof)) reject(403);
          if (db.run(`INSERT INTO federation_nonces(scope,nonce_hash,expires_at) VALUES ('accepted',?1,?2)
            ON CONFLICT(scope,nonce_hash) DO NOTHING`, [hash(b.code), peer.expiresAt + 60]).changes !== 1) reject(409);
          enroll(uid, network, name, peer.hubId, peer.origin, peer.publicKey);
          audit.peer = peer.hubId; audit.name = name; audit.record("ok");
          return json({ ok: true, peer_id: peer.hubId, status: "active" });
        });
      }
      if (path === peers && method === "GET") {
        const rows = db.all<Peer>(`SELECT peer_hub_id, peer_name, management_network_id, base_url, public_key, key_id,
            previous_public_key, previous_key_expires_at, status, requests_per_minute
            FROM hub_peers WHERE management_network_id=?1 ORDER BY peer_name`, network)
          .map(row => ({ ...checked(row), peer_id: row.peer_hub_id, fingerprint: row.key_id,
            routes: activeFederationRoutes(db, row.peer_hub_id, network) }));
        audit.record("ok");
        return json({ peers:rows });
      }
      if (!match) reject(404);
      return db.transaction(() => {
        const peer = checked(db.get<Peer>("SELECT * FROM hub_peers WHERE peer_hub_id=?1 AND management_network_id=?2" +
          (db.dialect === "postgres" ? " FOR UPDATE" : ""), match[1],network));
        audit.peer = peer.peer_hub_id; audit.name = peer.peer_name;
        audit.action = match[2] ? "routes" : method === "DELETE" ? "delete" : b.rotation ? "rotate"
          : ["active","suspended","revoked"].includes(b.status) ? b.status : "manage";
        changePeer(db, id.hubId, peer, method, !!match[2], b);
        audit.record("ok");
        return json({ ok: true });
      });
    } catch (err) {
      if (path !== discovery) audit.failure(err instanceof Response ? err.status : 400);
      if (err instanceof Response) return err;
      return json({ ok: false, error: "federation_request_rejected" }, 400);
    }
  };
}
