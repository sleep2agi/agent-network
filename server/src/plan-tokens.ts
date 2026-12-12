// #6148 (PR 1) — ANet Token Plan virtual token lifecycle (`anet_plan_...`).
//
// Security invariants:
//   - Plaintext tokens are returned ONCE at mint/rotation time and NEVER persisted
//     in `plan_tokens` (only SHA-256 hex digest + short readable prefix).
//   - Verification checks exact `anet_plan_` prefix, SHA-256 hash lookup, token
//     revocation state, and parent `plan_accounts.status === 'active'`.
//   - Rotation atomically revokes active token(s) and issues a replacement inside one
//     DB transaction.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db } from "./db.js";
import { getOrCreatePlanAccount } from "./plan-ledger.js";
import { ensurePlanSchema, PLAN_TOKEN_PREFIX } from "./plan-schema.js";

const PLAN_TOKEN_FORMAT_RE = /^anet_plan_[A-Za-z0-9_-]{16,128}$/;

export interface PlanTokenSummary {
  token_id: string;
  account_id: string;
  network_id: string;
  token_prefix: string;
  label: string | null;
  status: "active" | "revoked";
  last_used_at: string | null;
  created_by: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface MintPlanTokenResult {
  ok: true;
  token: string;
  summary: PlanTokenSummary;
}

export type VerifyPlanTokenResult =
  | {
      ok: true;
      token_id: string;
      account_id: string;
      network_id: string;
      tier_id: string;
      token_prefix: string;
    }
  | {
      ok: false;
      error: "invalid_plan_token" | "plan_token_revoked" | "account_suspended";
    };

export function hashPlanToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function generatePlaintextPlanToken(): { plaintext: string; prefix: string } {
  const hint = randomBytes(4).toString("hex");           // 8 hex chars
  const secret = randomBytes(24).toString("base64url");  // 32 url-safe chars
  const plaintext = `${PLAN_TOKEN_PREFIX}${hint}_${secret}`;
  const prefix = `${PLAN_TOKEN_PREFIX}${hint}`;
  return { plaintext, prefix };
}

function sanitizeLabel(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80);
  return clean || null;
}

interface RawPlanTokenRow {
  token_id: string;
  account_id: string;
  network_id: string;
  token_prefix: string;
  label: string | null;
  status: string;
  last_used_at: string | null;
  created_by: string | null;
  created_at: string;
  revoked_at: string | null;
}

function mapTokenRow(r: RawPlanTokenRow): PlanTokenSummary {
  return {
    token_id: r.token_id,
    account_id: r.account_id,
    network_id: r.network_id,
    token_prefix: r.token_prefix,
    label: r.label ?? null,
    status: r.status === "revoked" ? "revoked" : "active",
    last_used_at: r.last_used_at ?? null,
    created_by: r.created_by ?? null,
    created_at: r.created_at,
    revoked_at: r.revoked_at ?? null,
  };
}

/** Mint a new virtual `anet_plan_...` token (stores only SHA-256 hash; returns plaintext once). */
export function mintPlanToken(input: {
  networkId: string;
  ownerUserId: string;
  label?: string | null;
  createdBy?: string | null;
  nowMs?: number;
}): MintPlanTokenResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  const acc = getOrCreatePlanAccount({
    networkId: input.networkId,
    ownerUserId: input.ownerUserId,
    nowMs,
  });

  const { plaintext, prefix } = generatePlaintextPlanToken();
  const tokenHash = hashPlanToken(plaintext);
  const tokenId = `pt_${randomUUID()}`;
  const label = sanitizeLabel(input.label);

  db.run(
    `INSERT INTO plan_tokens (
       token_id, account_id, network_id, token_prefix, token_hash,
       label, status, last_used_at, created_by, created_at, revoked_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', NULL, ?7, ?8, NULL)`,
    [tokenId, acc.account_id, acc.network_id, prefix, tokenHash, label, input.createdBy ?? input.ownerUserId, nowIso],
  );

  return {
    ok: true,
    token: plaintext,
    summary: {
      token_id: tokenId,
      account_id: acc.account_id,
      network_id: acc.network_id,
      token_prefix: prefix,
      label,
      status: "active",
      last_used_at: null,
      created_by: input.createdBy ?? input.ownerUserId,
      created_at: nowIso,
      revoked_at: null,
    },
  };
}

/** Verify a presented `anet_plan_...` virtual token by SHA-256 digest lookup. */
export function verifyPlanToken(
  rawToken: string | null | undefined,
  opts: { touchLastUsed?: boolean; nowMs?: number } = {},
): VerifyPlanTokenResult {
  if (typeof rawToken !== "string") return { ok: false, error: "invalid_plan_token" };
  const trimmed = rawToken.trim();
  if (!PLAN_TOKEN_FORMAT_RE.test(trimmed)) {
    return { ok: false, error: "invalid_plan_token" };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  const tokenHash = hashPlanToken(trimmed);
  const row = db.get<{
    token_id: string;
    account_id: string;
    network_id: string;
    token_prefix: string;
    token_status: string;
    account_status: string;
    tier_id: string;
  }>(
    `SELECT t.token_id, t.account_id, t.network_id, t.token_prefix,
            t.status AS token_status, a.status AS account_status, a.tier_id
       FROM plan_tokens t
       JOIN plan_accounts a ON a.account_id = t.account_id
      WHERE t.token_hash = ?1`,
    tokenHash,
  );
  if (!row) return { ok: false, error: "invalid_plan_token" };
  if (row.token_status !== "active") return { ok: false, error: "plan_token_revoked" };
  if (row.account_status !== "active") return { ok: false, error: "account_suspended" };

  if (opts.touchLastUsed !== false) {
    db.run(
      "UPDATE plan_tokens SET last_used_at = ?1 WHERE token_id = ?2",
      [nowIso, row.token_id],
    );
  }

  return {
    ok: true,
    token_id: row.token_id,
    account_id: row.account_id,
    network_id: row.network_id,
    tier_id: row.tier_id,
    token_prefix: row.token_prefix,
  };
}

/** Atomically revoke a specific token belonging to `networkId`. */
export function revokePlanToken(input: {
  networkId: string;
  tokenId: string;
  nowMs?: number;
}): { ok: true; revoked: boolean } | { ok: false; error: "plan_token_not_found" } {
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  ensurePlanSchema(nowIso);
  const existing = db.get<{ token_id: string; status: string }>(
    "SELECT token_id, status FROM plan_tokens WHERE network_id = ?1 AND token_id = ?2",
    input.networkId,
    input.tokenId,
  );
  if (!existing) return { ok: false, error: "plan_token_not_found" };
  if (existing.status === "revoked") return { ok: true, revoked: false };

  db.run(
    "UPDATE plan_tokens SET status = 'revoked', revoked_at = ?1 WHERE network_id = ?2 AND token_id = ?3 AND status = 'active'",
    [nowIso, input.networkId, input.tokenId],
  );
  return { ok: true, revoked: true };
}

/** Atomically revoke active tokens for the network (or a specific tokenId) and mint a new token. */
export function rotatePlanToken(input: {
  networkId: string;
  ownerUserId: string;
  revokeTokenId?: string | null;
  label?: string | null;
  actorUserId?: string | null;
  nowMs?: number;
}): { ok: true; token: string; summary: PlanTokenSummary; revoked_count: number } {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  return db.transaction(() => {
    let revokedCount = 0;
    if (input.revokeTokenId) {
      revokedCount = db.run(
        `UPDATE plan_tokens
            SET status = 'revoked', revoked_at = ?1
          WHERE network_id = ?2 AND token_id = ?3 AND status = 'active'`,
        [nowIso, input.networkId, input.revokeTokenId],
      ).changes;
    } else {
      revokedCount = db.run(
        `UPDATE plan_tokens
            SET status = 'revoked', revoked_at = ?1
          WHERE network_id = ?2 AND status = 'active'`,
        [nowIso, input.networkId],
      ).changes;
    }

    const minted = mintPlanToken({
      networkId: input.networkId,
      ownerUserId: input.ownerUserId,
      label: input.label ?? "default",
      createdBy: input.actorUserId ?? input.ownerUserId,
      nowMs,
    });
    return {
      ok: true,
      token: minted.token,
      summary: minted.summary,
      revoked_count: revokedCount,
    };
  });
}

/** List all virtual token summaries for a network (never returns hashes or plaintext). */
export function listPlanTokens(networkId: string): PlanTokenSummary[] {
  ensurePlanSchema();
  return db.all<RawPlanTokenRow>(
    `SELECT token_id, account_id, network_id, token_prefix, label,
            status, last_used_at, created_by, created_at, revoked_at
       FROM plan_tokens
      WHERE network_id = ?1
      ORDER BY created_at DESC, token_id DESC`,
    networkId,
  ).map(mapTokenRow);
}
