// ANet Hub Phase 3 — zero-dependency X25519 + HKDF-SHA256 + AES-256-GCM envelope encryption.
//
// Purpose: even when TLS terminates at a reverse proxy / load balancer, synced vault secret
// values remain end-to-end encrypted to the exact running target node process's ephemeral
// in-memory X25519 keypair, bound via HKDF info + GCM AAD to (networkId|nodeId|grantId|version).
import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

export const SECRET_ENVELOPE_ALG = "x25519-hkdf-aes256gcm-v1" as const;
const HKDF_INFO_PREFIX = "anet-secret-envelope-v1|";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface SealedSecretEnvelope {
  alg: typeof SECRET_ENVELOPE_ALG;
  /** Ephemeral sender X25519 SPKI DER public key (base64). */
  epk: string;
  /** 12-byte GCM IV (base64). */
  iv: string;
  /** 16-byte GCM auth tag (base64). */
  tag: string;
  /** Ciphertext (base64). */
  ct: string;
}

export interface NodeEnvelopeKeypair {
  publicKeyB64: string;
  privateKey: KeyObject;
}

export function generateNodeEnvelopeKeypair(): NodeEnvelopeKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return {
    publicKeyB64: Buffer.from(der).toString("base64"),
    privateKey,
  };
}

export function parseX25519PublicKey(publicKeyB64: string): KeyObject | null {
  if (typeof publicKeyB64 !== "string" || !publicKeyB64 || publicKeyB64.length > 256) return null;
  try {
    const der = Buffer.from(publicKeyB64, "base64");
    if (der.length < 32 || der.length > 128) return null;
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "x25519") return null;
    return key;
  } catch {
    return null;
  }
}

export function isValidEnvelopePublicKey(publicKeyB64: unknown): publicKeyB64 is string {
  return typeof publicKeyB64 === "string" && parseX25519PublicKey(publicKeyB64) !== null;
}

function deriveEnvelopeKey(sharedSecret: Buffer, salt: Buffer, context: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", sharedSecret, salt, Buffer.from(`${HKDF_INFO_PREFIX}${context}`, "utf8"), 32),
  );
}

export function sealSecretForNode(
  plaintext: string,
  recipientPublicKeyB64: string,
  context: string,
): SealedSecretEnvelope {
  const recipientKey = parseX25519PublicKey(recipientPublicKeyB64);
  if (!recipientKey) throw new Error("invalid_recipient_public_key");
  const ephemeral = generateKeyPairSync("x25519");
  const epkDer = Buffer.from(ephemeral.publicKey.export({ format: "der", type: "spki" }));
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipientKey });
  const key = deriveEnvelopeKey(shared, epkDer, context);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: SECRET_ENVELOPE_ALG,
    epk: epkDer.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
}

export function openSecretEnvelope(
  envelope: SealedSecretEnvelope,
  recipientPrivateKey: KeyObject,
  context: string,
): string {
  if (!envelope || envelope.alg !== SECRET_ENVELOPE_ALG) {
    throw new Error("unsupported_envelope_alg");
  }
  const epkKey = parseX25519PublicKey(envelope.epk);
  if (!epkKey) throw new Error("invalid_ephemeral_public_key");
  const epkDer = Buffer.from(envelope.epk, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ct = Buffer.from(envelope.ct, "base64");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("invalid_envelope_params");
  }
  const shared = diffieHellman({ privateKey: recipientPrivateKey, publicKey: epkKey });
  const key = deriveEnvelopeKey(shared, epkDer, context);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return pt.toString("utf8");
}
