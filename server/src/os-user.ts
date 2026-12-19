/** Only an explicit process identity belongs in node details. Existing rows
 * may predate input validation. Never infer from a path, config or env. */
export function reportedOsUser(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return null;
  return value.trim() || null;
}
