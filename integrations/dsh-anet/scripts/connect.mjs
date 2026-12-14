#!/usr/bin/env node
// Mint a node token for this DSH node and write the DSH-commhub config file.
//
//   ANET_USER_TOKEN=utok_... node scripts/connect.mjs \
//     --hub https://your-hub.example --alias my-dsh-node --network net_xxxx
//
// The user token is used once to call POST /api/auth/node-token and is never
// written to disk. The minted ntok_ and the connection settings go into
// ~/.anet/dsh/config.json (mode 0600), which the plugin reads at boot.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createHubClient } from "../src/hub-client.mjs";

const USAGE = `usage: connect.mjs --hub <url> --alias <name> [--network <network_id>]
                    [--user-token-file <path>] [--config <path>] [--no-verify]

The user token comes from ANET_USER_TOKEN or --user-token-file (0600).`;

function parseArgs(argv) {
  const out = { config: join(homedir(), ".anet", "dsh", "config.json"), verify: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--no-verify") out.verify = false;
    else if (arg.startsWith("--")) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      out[key] = value;
    } else throw new Error(`unexpected argument "${arg}"`);
  }
  return out;
}

async function readUserToken(args) {
  if (process.env.ANET_USER_TOKEN) return process.env.ANET_USER_TOKEN.trim();
  if (!args.userTokenFile) return "";
  const { readFileSync, statSync } = await import("node:fs");
  const st = statSync(args.userTokenFile);
  if ((st.mode & 0o077) !== 0) throw new Error(`user token file ${args.userTokenFile} is readable by group/others; chmod 600 it`);
  return readFileSync(args.userTokenFile, "utf8").trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); return; }
  const hub = String(args.hub ?? "").replace(/\/+$/, "");
  const alias = String(args.alias ?? "");
  const networkId = args.network ? String(args.network) : undefined;
  if (!/^https?:\/\//.test(hub)) throw new Error("--hub must be an http(s) URL");
  if (!alias) throw new Error("--alias is required");
  const userToken = await readUserToken(args);
  if (!userToken) throw new Error("user token is required (ANET_USER_TOKEN or --user-token-file)");
  if (!/^(utok_|atok_)/.test(userToken)) throw new Error("user token must be a utok_/atok_ token");

  const res = await fetch(`${hub}/api/auth/node-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
    body: JSON.stringify({ node_name: alias, ...(networkId ? { network_id: networkId } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false || !body.token) {
    throw new Error(`mint failed (HTTP ${res.status}): ${body.error ?? "no token returned"}`);
  }
  if (!String(body.token).startsWith("ntok_")) throw new Error("hub returned a non-ntok token");

  const config = { hub, alias, ...(networkId ? { networkId } : {}), token: String(body.token) };
  if (args.verify) {
    const client = createHubClient({ hub, token: config.token, networkId });
    const status = await client.call("report_status", { resume_id: `dsh-connect-${Date.now()}`, alias, status: "idle", agent: "dsh", version: "dsh-commhub-connect" });
    if (status?.ok === false) throw new Error(`hub rejected the minted token: ${status.error ?? status.text ?? "unknown"}`);
  }

  const path = args.config.startsWith("~/") ? join(homedir(), args.config.slice(2)) : args.config;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  console.log(`node "${alias}" configured for ${hub}`);
  console.log(`wrote ${path} (0600)${args.verify ? "; hub accepted the token" : ""}`);
}

main().catch((error) => { console.error(`connect: ${error.message}`); process.exit(1); });
