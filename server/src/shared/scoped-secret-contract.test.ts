import { describe, expect, test } from "bun:test";
import {
  SCOPED_SECRET_DENIED_KEYS,
  SCOPED_SECRET_OWNER_POLICY_REVIEW_KEYS,
  validScopedSecretKey,
} from "./scoped-secret-contract.js";

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "FTP_PROXY"];
const CA_KEYS = ["SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"];
const INTERPRETER_KEYS = [
  "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME",
  "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB",
  "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "DOTNET_STARTUP_HOOKS",
  "NODE_OPTIONS",
];
const GIT_KEYS = [
  "GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT",
  "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_EXTERNAL_DIFF",
];

describe("#5883 Hub scoped-secret-contract env key denylist", () => {
  test("rejects all four high-risk categories in both uppercase and lowercase", () => {
    for (const key of [...PROXY_KEYS, ...CA_KEYS, ...INTERPRETER_KEYS, ...GIT_KEYS]) {
      expect(validScopedSecretKey(key)).toBe(false);
      expect(validScopedSecretKey(key.toLowerCase())).toBe(false);
    }
  });

  test("keeps gateway BASE_URL keys allowed pending network owner policy", () => {
    expect(SCOPED_SECRET_OWNER_POLICY_REVIEW_KEYS).toEqual(["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"]);
    for (const key of SCOPED_SECRET_OWNER_POLICY_REVIEW_KEYS) {
      expect(SCOPED_SECRET_DENIED_KEYS.has(key)).toBe(false);
      expect(validScopedSecretKey(key)).toBe(true);
    }
  });

  test("continues to allow legitimate API key & service token names", () => {
    for (const key of [
      "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "S2AGI_GITHUB_PAT",
      "HUB_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DEEPSEEK_API_KEY",
    ]) {
      expect(validScopedSecretKey(key)).toBe(true);
    }
  });

  test("filtering legacy key lists skips newly denied entries cleanly without throwing", () => {
    const legacy = ["OPENAI_API_KEY", "HTTPS_PROXY", "GIT_SSH_COMMAND", "SSL_CERT_FILE", "PYTHONPATH", "GITHUB_TOKEN", "OPENAI_BASE_URL"];
    expect(legacy.filter(validScopedSecretKey)).toEqual(["OPENAI_API_KEY", "GITHUB_TOKEN", "OPENAI_BASE_URL"]);
  });
});
