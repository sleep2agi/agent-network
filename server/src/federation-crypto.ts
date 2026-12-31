// RFC-044. No logging, startup side effects, network access or implicit trust
// in keys supplied by a request. All timestamps are integer Unix seconds.
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes,
  sign, verify, type KeyObject,
} from "node:crypto";
import type { DbAdapter } from "./db-adapter";
import { federationOrigin } from "./federation-ssrf";

const seconds = () => Math.floor(Date.now() / 1000);
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const random = () => randomBytes(32).toString("base64url");
function invalid(): never { throw new Error("invalid federation data"); }

function decode(text: string, length?: number): Buffer {
  if (typeof text !== "string" || !text || text.length > 8192) invalid();
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text || (length != null && bytes.length !== length)) invalid();
  return bytes;
}

function encodePublic(key: KeyObject): string {
  if (key.asymmetricKeyType !== "ed25519") invalid();
  return key.export({ type: "spki", format: "der" }).toString("base64url");
}

function parsePublic(text: string): KeyObject {
  const der = decode(text, 44);
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (encodePublic(key) !== text) invalid();
  return key;
}

export function federationFingerprint(publicKey: string): string {
  return sha(parsePublic(publicKey).export({ type: "spki", format: "der" }));
}

type Identity = { hubId: string; publicKey: string; keyId: string; privateKey: KeyObject };
type Peer = Pick<Identity, "hubId" | "publicKey">;

export function generateHubIdentity(): Identity {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = encodePublic(pair.publicKey);
  return { hubId: random(), publicKey, keyId: federationFingerprint(publicKey), privateKey: pair.privateKey };
}

/** Supply a high-entropy 32-byte wrapping secret from outside the database. */
export function loadOrCreateHubIdentity(db: DbAdapter, wrappingKey: Buffer): Identity {
  if (!Buffer.isBuffer(wrappingKey) || wrappingKey.length !== 32) invalid();
  const read = () => db.get<{
    hub_id: string; public_key: string; key_id: string; encrypted_private_key: string;
  }>("SELECT hub_id, public_key, key_id, encrypted_private_key FROM hub_identity WHERE singleton = 1");
  let row = read();
  if (!row) {
    const id = generateHubIdentity();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", wrappingKey, iv);
    cipher.setAAD(Buffer.from(id.hubId + "." + id.keyId));
    const der = id.privateKey.export({ format: "der", type: "pkcs8" });
    let encrypted: string;
    try {
      encrypted = Buffer.concat([iv, cipher.update(der), cipher.final(), cipher.getAuthTag()]).toString("base64url");
    } finally { der.fill(0); }
    db.run(`INSERT INTO hub_identity (singleton, hub_id, public_key, key_id, encrypted_private_key)
      VALUES (1, ?1, ?2, ?3, ?4) ON CONFLICT(singleton) DO NOTHING`,
      [id.hubId, id.publicKey, id.keyId, encrypted]);
    row = read();
  }
  if (!row) invalid();
  try {
    decode(row.hub_id, 32);
    const data = decode(row.encrypted_private_key);
    const decipher = createDecipheriv("aes-256-gcm", wrappingKey, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(row.hub_id + "." + row.key_id));
    decipher.setAuthTag(data.subarray(-16));
    const der = decipher.update(data.subarray(12, -16));
    let privateKey: KeyObject;
    try {
      decipher.final(); // Authenticate before importing the PKCS#8 bytes.
      privateKey = createPrivateKey({ key: der, type: "pkcs8", format: "der" });
    } finally { der.fill(0); }
    const publicKey = encodePublic(createPublicKey(privateKey));
    if (row.public_key !== publicKey || row.key_id !== federationFingerprint(publicKey)) invalid();
    return { hubId: row.hub_id, publicKey, keyId: row.key_id, privateKey };
  } catch { return invalid(); }
}

type Message = { method: string; path: string; body: Uint8Array };
type Proof = { timestamp: number; nonce: string; signature: string };

function canonical({ method, path, body }: Message, timestamp: number, nonce: string): Buffer {
  // Literal wire path only. No percent escapes, query parameters or dot segments in v1.
  if (typeof method !== "string" || typeof path !== "string" || !/^[A-Z]+$/.test(method) || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path) ||
      !Number.isSafeInteger(timestamp) || !(body instanceof Uint8Array) || body.length > 65536) invalid();
  decode(nonce, 32);
  return Buffer.from([method, path, timestamp, nonce, sha(body)].join("\n"));
}

export function signFederationRequest(id: Identity, message: Message, timestamp = seconds()): Proof {
  const nonce = random();
  const signature = sign(null, canonical(message, timestamp, nonce), id.privateKey);
  return { timestamp, nonce, signature: signature.toString("base64url") };
}

export function pruneFederationNonces(db: DbAdapter, now = seconds()): number {
  if (!Number.isSafeInteger(now)) invalid();
  return db.run("DELETE FROM federation_nonces WHERE expires_at <= ?1", [now]).changes;
}

function reserve(db: DbAdapter, scope: string, value: string, expiry: number): boolean {
  return db.run(`INSERT INTO federation_nonces (scope, nonce_hash, expires_at)
    VALUES (?1, ?2, ?3) ON CONFLICT(scope, nonce_hash) DO NOTHING`, [scope, sha(value), expiry]).changes === 1;
}

/** peer must be loaded from the local active trust record, never from the wire. */
export function verifyFederationRequest(db: DbAdapter, peer: Peer, message: Message, proof: Proof, now = seconds()): boolean {
  try {
    decode(peer.hubId, 32);
    if (!Number.isSafeInteger(now) || Math.abs(now - proof.timestamp) > 60) return false;
    const bytes = canonical(message, proof.timestamp, proof.nonce);
    if (!verify(null, bytes, parsePublic(peer.publicKey), decode(proof.signature, 64))) return false;
    return reserve(db, "request:" + peer.hubId, proof.nonce, now + 180);
  } catch { return false; }
}

const invitePrefix = "anet-invite-v1.";
const inviteTTL = 900;
export function issueConnectionCode(db: DbAdapter, id: Identity, url: string, now = seconds()): string {
  if (!Number.isSafeInteger(now)) invalid();
  const data = {
    hub_url: federationOrigin(url), hub_id: id.hubId, pub_key: id.publicKey,
    invite_token: random(), expires_at: now + inviteTTL,
  };
  const payload = invitePrefix + Buffer.from(JSON.stringify(data)).toString("base64url");
  const code = payload + "." + sign(null, Buffer.from(payload), id.privateKey).toString("base64url");
  if (!reserve(db, "invite:" + id.hubId, code, data.expires_at)) invalid();
  return code;
}

/** Check against an independently authenticated fingerprint. This does not redeem the code. */
export function decodeConnectionCode(code: string, expectedFingerprint: string, now = seconds()): Peer & { origin: string; expiresAt: number } {
  try {
    if (typeof code !== "string" || code.length > 8400 || !code.startsWith(invitePrefix)) invalid();
    const [payload, signature, ...extra] = code.slice(invitePrefix.length).split(".");
    if (extra.length || !Number.isSafeInteger(now)) invalid();
    const data = JSON.parse(decode(payload).toString("utf8"));
    decode(data.hub_id, 32);
    decode(data.invite_token, 32);
    if (!Number.isSafeInteger(data.expires_at) || data.expires_at <= now - 60 || data.expires_at > now + inviteTTL + 60 ||
        federationFingerprint(data.pub_key) !== expectedFingerprint ||
        !verify(null, Buffer.from(invitePrefix + payload), parsePublic(data.pub_key), decode(signature, 64))) invalid();
    return { origin: federationOrigin(data.hub_url), hubId: data.hub_id, publicKey: data.pub_key, expiresAt: data.expires_at };
  } catch { return invalid(); }
}

/** Issuer only. Call inside the same transaction as peer enrollment. */
export function consumeConnectionCode(db: DbAdapter, id: Identity, code: string, now = seconds()): boolean {
  try {
    if (decodeConnectionCode(code, id.keyId, now).hubId !== id.hubId) return false;
  } catch { return false; }
  return db.run(`DELETE FROM federation_nonces WHERE scope = ?1 AND nonce_hash = ?2 AND expires_at > ?3`,
    ["invite:" + id.hubId, sha(code), now]).changes === 1;
}
