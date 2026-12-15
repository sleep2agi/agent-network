import { randomUUID } from "node:crypto";
import { db } from "../db.js";
import { decryptSecret, encryptSecret } from "../vault.js";
import { DecisionError, scenes, type Engine, type Scene } from "./engines.js";

// Only installed instances have a row. Do not create model bindings, grant node
// access to the credentials, or alter the Hub provider protocol enum.
db.exec("CREATE TABLE IF NOT EXISTS network_decision_plugins (network_id TEXT PRIMARY KEY, revision TEXT NOT NULL, settings TEXT NOT NULL, credentials TEXT NOT NULL)");

type Settings = { enabled: boolean; features: Record<Scene, boolean>; engine: Engine; project: string };
type Row = { revision: string; settings: string; credentials: string };
type Credentials = Partial<Record<"jev" | "gemini", string>>;
const defaults = (): Settings => ({
  enabled: false, features: { assignment: false, group: false, skill: false, review: false }, engine: "local", project: "",
});

export function readInstance(networkId: string) {
  const row = db.get<Row>("SELECT revision, settings, credentials FROM network_decision_plugins WHERE network_id = ?1", networkId);
  const settings: Settings = row ? JSON.parse(row.settings) : defaults();
  const credentials: Credentials = row ? JSON.parse(row.credentials) : {};
  return { revision: row?.revision ?? null, settings, credentials };
}
export type Instance = ReturnType<typeof readInstance>;

export function publicState(instance: Instance) {
  const { settings, revision } = instance;
  return settings.enabled && revision ? { revision, engine: settings.engine, features: settings.features } : null;
}

export function adminState(instance: Instance) {
  const { revision, settings, credentials } = instance;
  return { revision, ...settings, installed: revision !== null, configured: { jev: !!credentials.jev, gemini: !!credentials.gemini } };
}

// Reuse the existing Hub vault master key without creating a distributable
// network secret. Bind ciphertext to the network AND vendor to prevent reuse.
function seal(networkId: string, engine: Engine, key: string) {
  try {
    const enc = encryptSecret(JSON.stringify([networkId, engine, key]));
    return [enc.iv, enc.tag, enc.ciphertext].map(x => x.toString("base64")).join(".");
  } catch { throw new DecisionError("vault_unavailable", 503); }
}
export function credential(networkId: string, instance: Instance) {
  const { engine } = instance.settings;
  if (engine === "local") return "";
  const blob = instance.credentials[engine];
  if (!blob) throw new DecisionError("missing_credential");
  try {
    const [iv, tag, ciphertext] = blob.split(".").map(x => Buffer.from(x, "base64"));
    const [net, vendor, value] = JSON.parse(decryptSecret({ iv, tag, ciphertext }));
    if (net === networkId && vendor === engine && typeof value === "string" && value) return value;
  } catch { /* never echo crypto or vendor details */ }
  throw new DecisionError("vault_unavailable", 503);
}

function invalid(): never { throw new DecisionError("invalid_settings"); }
function conflict(): never { throw new DecisionError("plugin_changed", 409); }
export function saveInstance(networkId: string, change: Record<string, unknown>): Instance {
  const { revision, settings, credentials } = readInstance(networkId);
  if (change.revision !== revision) conflict();
  const next = randomUUID();
  if (change.action === "install" && !revision) {
    const result = db.run("INSERT INTO network_decision_plugins (network_id,revision,settings,credentials) VALUES(?1,?2,?3,?4) ON CONFLICT(network_id) DO NOTHING",
      [networkId, next, JSON.stringify(defaults()), "{}"]);
    if (!result.changes) conflict();
  } else if (change.action === "uninstall" && revision) {
    if (!db.run("DELETE FROM network_decision_plugins WHERE network_id=?1 AND revision=?2", [networkId, revision]).changes) conflict();
  } else if (revision) {
    if (change.action === "toggle") {
      if (typeof change.enabled !== "boolean") invalid();
      if (change.scene === undefined) settings.enabled = change.enabled;
      else if (scenes.includes(change.scene as Scene)) settings.features[change.scene as Scene] = change.enabled;
      else invalid();
    } else if (change.action === "configure") {
      const engine = change.engine;
      if (engine !== "jev" && engine !== "gemini" && engine !== "local") invalid();
      settings.engine = engine;
      if (engine === "gemini") {
        if (typeof change.project !== "string" || !/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{6,20})$/.test(change.project)) invalid();
        settings.project = change.project;
      }
      if (change.credential !== undefined) {
        if (engine === "local" || typeof change.credential !== "string" || !/^[!-~]{8,8192}$/.test(change.credential)) invalid();
        credentials[engine] = seal(networkId, engine, change.credential);
      }
      if (engine !== "local" && !credentials[engine]) throw new DecisionError("missing_credential");
    } else invalid();
    if (!db.run("UPDATE network_decision_plugins SET revision=?1,settings=?2,credentials=?3 WHERE network_id=?4 AND revision=?5",
      [next, JSON.stringify(settings), JSON.stringify(credentials), networkId, revision]).changes) conflict();
  } else invalid();
  return readInstance(networkId);
}
