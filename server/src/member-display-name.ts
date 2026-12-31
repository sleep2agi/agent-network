import { db } from "./db.js";
import { validateScalarAttr, type ScalarAttrResult } from "./node-attrs-validate.js";

// NULL inherits the account profile. An explicit clear stores '' so that the
// network displays no nickname even when the account has a global name.
// Removing a membership automatically removes its override.
try {
  db.exec("ALTER TABLE network_members ADD COLUMN display_name_override TEXT");
} catch (error) {
  if (!/duplicate column|already exists/i.test(String(error))) throw error;
}

export function validateHumanDisplayName(raw: unknown): ScalarAttrResult {
  // Check before trimming: even a trailing newline is not a valid name.
  if (typeof raw === "string" && /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(raw)) {
    return { ok: false, reason: "display_name contains control characters" };
  }
  if (raw === undefined) return { ok: false, reason: "display_name required" };
  return validateScalarAttr(raw, "display_name");
}

export function scopedProfileName(networkId: string, userId: string, fallback: string | null) {
  const row = db.get<{ display_name_override: string | null }>(
    "SELECT display_name_override FROM network_members WHERE network_id = ?1 AND user_id = ?2", networkId, userId,
  );
  return row?.display_name_override == null ? fallback : row.display_name_override || null;
}

// Recheck membership and authority in the write itself, after awaiting the body.
export function setMemberDisplayName(networkId: string, actor: string, target: string, name: string | null) {
  return db.run(
    `UPDATE network_members SET display_name_override = ?1
     WHERE network_id = ?2 AND user_id = ?3 AND EXISTS (
       SELECT 1 FROM network_members caller WHERE caller.network_id = ?2 AND caller.user_id = ?4
       AND (caller.user_id = ?3 OR caller.role IN ('owner', 'admin'))
     )`, [name ?? "", networkId, target, actor],
  ).changes > 0;
}
