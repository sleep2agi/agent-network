import "./require-explicit-test-db";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, verify } from "node:crypto";
import { SQLiteAdapter, sqliteToPostgres } from "./db-adapter";
import { FEDERATION_SCHEMA_SQL } from "./db";
import {
  consumeConnectionCode, decodeConnectionCode, federationFingerprint, generateHubIdentity,
  issueConnectionCode, loadOrCreateHubIdentity, pruneFederationNonces,
  signFederationRequest, verifyFederationRequest,
} from "./federation-crypto";

function store() {
  const db = new SQLiteAdapter(new Database(":memory:"));
  db.exec("CREATE TABLE networks (network_id TEXT PRIMARY KEY)");
  db.exec(FEDERATION_SCHEMA_SQL);
  return db;
}
const now = 1_800_000_000;
const message = { method: "POST", path: "/api/federation/v1/tasks", body: Buffer.from('{"task":"你好"}') };

test("schema is idempotent, peers start suspended and routes default to empty permissions", () => {
  const db = store();
  try {
    db.exec(FEDERATION_SCHEMA_SQL);
    expect(sqliteToPostgres(FEDERATION_SCHEMA_SQL)).toContain("federation_nonces");
    expect(db.get("SELECT 1 FROM hub_identity")).toBeNull();
    db.run("INSERT INTO networks VALUES ('local')");
    db.run("INSERT INTO hub_peers (peer_hub_id,peer_name,base_url,public_key,key_id) VALUES ('id','peer','https://example.org','public','kid')");
    expect(db.get("SELECT status FROM hub_peers")?.status).toBe("suspended");
    db.run("INSERT INTO federation_routes (peer_hub_id,direction,local_network_id) VALUES ('id','inbound','local')");
    expect(db.get<{ exposed_aliases: string; allowed_senders: string }>("SELECT exposed_aliases,allowed_senders FROM federation_routes"))
      .toEqual({ exposed_aliases: "[]", allowed_senders: "[]" });
    expect(() => db.run("UPDATE federation_routes SET direction = 'both'")).toThrow();
    expect(() => db.run("UPDATE hub_peers SET status = 'unknown'")).toThrow();
  } finally { db.close(); }
});

test("identity persists encrypted and rejects wrong wrapping keys and substituted metadata", () => {
  const db = store();
  try {
    const wrapping = randomBytes(32);
    const id = loadOrCreateHubIdentity(db, wrapping);
    const loaded = loadOrCreateHubIdentity(db, wrapping);
    expect(loaded.keyId).toBe(federationFingerprint(id.publicKey));
    expect(loaded.hubId).toBe(id.hubId);
    expect(verifyFederationRequest(db, id, message, signFederationRequest(loaded, message, now), now)).toBe(true);
    expect(() => loadOrCreateHubIdentity(db, randomBytes(32))).toThrow("invalid federation data");
    db.run("UPDATE hub_identity SET hub_id = ?1", [generateHubIdentity().hubId]);
    expect(() => loadOrCreateHubIdentity(db, wrapping)).toThrow("invalid federation data");
    expect(db.get("SELECT count(*) AS n FROM hub_identity")?.n).toBe(1);
  } finally { db.close(); }
});

test("canonical request signs exact bytes, rejects tampering before claiming a nonce and rejects replay", () => {
  const db = store();
  try {
    const id = generateHubIdentity();
    const proof = signFederationRequest(id, message, now);
    const digest = createHash("sha256").update(message.body).digest("hex");
    const bytes = Buffer.from(["POST", message.path, now, proof.nonce, digest].join("\n"));
    expect(verify(null, bytes, id.privateKey, Buffer.from(proof.signature, "base64url"))).toBe(true);
    for (const change of [{ method: "PUT" }, { path: "/replies" }, { body: Buffer.from("changed") }]) {
      expect(verifyFederationRequest(db, id, { ...message, ...change }, proof, now)).toBe(false);
    }
    for (const change of [{ timestamp: now + 1 }, { nonce: randomBytes(32).toString("base64url") },
      { signature: proof.signature + "=" }, { nonce: proof.nonce + "\n" }]) {
      expect(verifyFederationRequest(db, id, message, { ...proof, ...change }, now)).toBe(false);
    }
    expect(verifyFederationRequest(db, generateHubIdentity(), message, proof, now)).toBe(false);
    expect(verifyFederationRequest(db, { ...id, publicKey: "malformed" }, message, proof, now)).toBe(false);
    expect(verifyFederationRequest(db, id, message, proof, now)).toBe(true);
    expect(verifyFederationRequest(db, id, message, proof, now)).toBe(false);
    expect(pruneFederationNonces(db, now + 179)).toBe(0);
    expect(pruneFederationNonces(db, now + 180)).toBe(1);
    expect(verifyFederationRequest(db, id, message, proof, now + 180)).toBe(false);
  } finally { db.close(); }
});

test("clock bounds are inclusive, paths unambiguous and payload capped", () => {
  const db = store();
  try {
    const id = generateHubIdentity();
    for (const offset of [-61, -60, 60, 61]) {
      const proof = signFederationRequest(id, message, now + offset);
      expect(verifyFederationRequest(db, id, message, proof, now)).toBe(Math.abs(offset) <= 60);
    }
    for (const path of ["/a\nb", "//x", "/a?b", "/../x", "/%2e"]) {
      expect(() => signFederationRequest(id, { ...message, path })).toThrow();
    }
    expect(() => signFederationRequest(id, { ...message, body: Buffer.alloc(65537) })).toThrow();
  } finally { db.close(); }
});

test("code is pinned independently, signed, valid for 15 minutes and only the issuer can redeem once", () => {
  const db = store();
  try {
    const id = generateHubIdentity(), other = generateHubIdentity();
    const code = issueConnectionCode(db, id, "https://hub.example/", now);
    const peer = decodeConnectionCode(code, id.keyId, now + 899);
    expect(peer.origin).toBe("https://hub.example");
    expect(peer.hubId).toBe(id.hubId);
    expect("invite_token" in peer).toBe(false);
    expect(() => decodeConnectionCode(code, other.keyId, now)).toThrow("invalid federation data");
    // Only the remote decoder tolerates clock skew. Redemption uses issuer time.
    for (const delta of [-60, -10, 10, 959]) {
      expect(decodeConnectionCode(code, id.keyId, now + delta).hubId).toBe(id.hubId);
    }
    expect(() => decodeConnectionCode(code, id.keyId, now - 61)).toThrow("invalid federation data");
    expect(() => decodeConnectionCode(code, id.keyId, now + 960)).toThrow("invalid federation data");
    const [tag, payload, sig] = code.split(".");
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    for (const change of [{ hub_url: "https://wrong.example" }, { pub_key: other.publicKey }, { expires_at: now + 800 }]) {
      const forged = [tag, Buffer.from(JSON.stringify({ ...data, ...change })).toString("base64url"), sig].join(".");
      expect(() => decodeConnectionCode(forged, id.keyId, now)).toThrow("invalid federation data");
    }
    expect(consumeConnectionCode(db, other, code, now)).toBe(false);
    expect(consumeConnectionCode(db, id, code, now + 899)).toBe(true);
    expect(consumeConnectionCode(db, id, code, now + 899)).toBe(false);
    const expired = issueConnectionCode(db, id, "https://hub.example", now);
    expect(consumeConnectionCode(db, id, expired, now + 900)).toBe(false);
    expect(pruneFederationNonces(db, now + 900)).toBe(1);
  } finally { db.close(); }
});

test("two SQLite connections share replay state and a failed enrollment rolls back redemption", () => {
  const dir = mkdtempSync(join(tmpdir(), "federation-"));
  const path = join(dir, "hub.sqlite");
  const a = new SQLiteAdapter(new Database(path));
  const b = new SQLiteAdapter(new Database(path));
  try {
    a.exec(FEDERATION_SCHEMA_SQL);
    const key = randomBytes(32);
    const id = loadOrCreateHubIdentity(a, key);
    const other = loadOrCreateHubIdentity(b, key);
    expect(other.hubId).toBe(id.hubId);
    const proof = signFederationRequest(id, message, now);
    expect(verifyFederationRequest(a, id, message, proof, now)).toBe(true);
    expect(verifyFederationRequest(b, other, message, proof, now)).toBe(false);
    const code = issueConnectionCode(a, id, "https://peer.example", now);
    expect(() => a.transaction(() => {
      if (!consumeConnectionCode(a, id, code, now)) throw Error("unexpected denial");
      throw Error("enrollment failed");
    })).toThrow("enrollment failed");
    expect(consumeConnectionCode(b, other, code, now)).toBe(true);
    expect(consumeConnectionCode(a, id, code, now)).toBe(false);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replay-store failure rejects an otherwise valid request", () => {
  const db = store();
  try {
    const id = generateHubIdentity();
    db.exec("DROP TABLE federation_nonces");
    expect(verifyFederationRequest(db, id, message, signFederationRequest(id, message, now), now)).toBe(false);
  } finally { db.close(); }
});
