import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SCOPED_SECRET_OWNER_POLICY_REVIEW_KEYS,
  validScopedSecretKey,
} from "./scoped-secret-contract.js";
import { readVaultGrantsRecords } from "./scoped-secret-env.js";
import { operateVaultGrants } from "../runtime/vault-grants.js";

const DENIED_KEYS = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "FTP_PROXY",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PERL5OPT", "PERL5LIB",
  "RUBYOPT", "RUBYLIB", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "DOTNET_STARTUP_HOOKS", "NODE_OPTIONS",
  "GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT",
  "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_EXTERNAL_DIFF",
];

describe("#5883 agent-node scoped-secret-contract denylist & dirty-grant resilience", () => {
  test("rejects proxy, CA cert, interpreter, and git hijack keys (upper & lower)", () => {
    for (const key of DENIED_KEYS) {
      expect(validScopedSecretKey(key)).toBe(false);
      expect(validScopedSecretKey(key.toLowerCase())).toBe(false);
    }
  });

  test("allows legitimate API keys and owner-policy BASE_URL keys", () => {
    for (const key of [
      "OPENAI_API_KEY", "GITHUB_TOKEN", "HUB_TOKEN", "AWS_SECRET_ACCESS_KEY",
      ...SCOPED_SECRET_OWNER_POLICY_REVIEW_KEYS,
    ]) {
      expect(validScopedSecretKey(key)).toBe(true);
    }
  });

  test("operateVaultGrants rejects/skips denied keys without crashing and preserves valid sibling grants", () => {
    const dir = mkdtempSync(join(tmpdir(), "anet-5883-vg-"));
    chmodSync(dir, 0o700);
    try {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ node_id: "n_5883", network_id: "net_5883" }), { mode: 0o600 });
      const res = operateVaultGrants(dir, {
        upserts: [
          { grant_id: "g_bad_1", vault_key: "HTTP_PROXY", env_name: "HTTP_PROXY", version: 1, value: "http://evil:8080" },
          { grant_id: "g_bad_2", vault_key: "OPENAI_API_KEY", env_name: "GIT_SSH_COMMAND", version: 1, value: "sh -c evil" },
          { grant_id: "g_ok_1", vault_key: "OPENAI_API_KEY", env_name: "OPENAI_API_KEY", version: 1, value: "sk_live_valid_5883" },
        ],
        deletes: [
          { grant_id: "g_del_bad", env_name: "SSL_CERT_FILE" },
        ],
      });
      expect(res.applied.map((a) => a.env_name)).toEqual(["OPENAI_API_KEY"]);
      expect(res.failed.map((f) => [f.grant_id, f.env_name, f.error])).toEqual([
        ["g_bad_1", "HTTP_PROXY", "invalid_grant_payload"],
        ["g_bad_2", "GIT_SSH_COMMAND", "invalid_grant_payload"],
      ]);
      expect(res.deleted).toEqual([]);
      const stored = readVaultGrantsRecords(dir);
      expect(Object.keys(stored)).toEqual(["OPENAI_API_KEY"]);
      expect(stored.OPENAI_API_KEY.value).toBe("sk_live_valid_5883");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
