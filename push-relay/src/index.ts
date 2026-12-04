import { readFileSync } from "node:fs";
import { createPushRelay, DEFAULT_BUNDLE_ID } from "./relay.js";
import type { ApnsConfig } from "./apns-client.js";

function loadApnsConfigFromEnv(): ApnsConfig | null {
  const keyId = process.env.APNS_KEY_ID?.trim() ?? "";
  const teamId = process.env.APNS_TEAM_ID?.trim() ?? "";
  const bundleId = process.env.APNS_BUNDLE_ID?.trim() || DEFAULT_BUNDLE_ID;
  let keyP8 = process.env.APNS_KEY_P8?.trim() ?? "";
  if (!keyP8 && process.env.APNS_KEY_P8_PATH?.trim()) {
    try {
      keyP8 = readFileSync(process.env.APNS_KEY_P8_PATH.trim(), "utf8").trim();
    } catch {
      console.error("[push-relay] Failed to read APNS_KEY_P8_PATH; relay running in unconfigured mode.");
      return null;
    }
  }
  // Support escaped newlines from secret managers
  if (keyP8.includes("\\n")) keyP8 = keyP8.replace(/\\n/g, "\n");
  if (!keyP8 || !keyId || !teamId) return null;
  return { keyP8, keyId, teamId, bundleId };
}

const port = Number(process.env.PORT || 8790);
const apnsConfig = loadApnsConfigFromEnv();
const privilegedRelayKeys = (process.env.PUSH_RELAY_ADMIN_KEYS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const relay = createPushRelay({
  apnsConfig,
  privilegedRelayKeys,
  dbPath: process.env.PUSH_RELAY_DB?.trim() || undefined,
});

const server = Bun.serve({
  port,
  fetch: (req) => relay.fetch(req),
});

console.log(
  `[push-relay] listening on :${server.port} (configured=${relay.isConfigured()})`,
);
