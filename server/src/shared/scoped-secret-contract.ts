import { isReservedEnvKey } from './reserved-env';

/**
 * #5883 — High-risk target env names rejected by the vault/scoped-secret contract
 * in addition to `RESERVED_ENV_KEYS_EXACT` / `RESERVED_ENV_PREFIXES`:
 *   - Proxy hijack / traffic blackhole
 *   - TLS/CA trust store override (`NODE_EXTRA_CA_CERTS` is already blocked by `NODE_` prefix)
 *   - Interpreter / runtime code-injection hooks (`NODE_OPTIONS` is already blocked in reserved-env)
 *   - Git command / askpass / global-config execution hijack
 */
export const SCOPED_SECRET_DENIED_KEYS = new Set<string>([
  // Runtime/session control dirs & terminal vars
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'TMUX', 'TMUX_PANE', 'TEMP', 'TMP',
  // Proxy hijack / traffic blackhole (#5883)
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'FTP_PROXY',
  // CA certificate trust store replacement (#5883)
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
  // Interpreter / runtime code injection (#5883)
  'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME',
  'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', 'DOTNET_STARTUP_HOOKS',
  // Git command & global config execution hijack (#5883)
  'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_ASKPASS', 'SSH_ASKPASS',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT',
  'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_EXTERNAL_DIFF',
]);

export const SCOPED_SECRET_DENIED_PREFIXES: ReadonlyArray<string> = [
  'COMMHUB_', 'ANET_', 'CLAUDE_CODE_',
];

/**
 * #5883 — Gateway base-URL override keys intentionally kept allowed for now so
 * legitimate custom-gateway grants keep working; further restriction is left to
 * network owner policy.
 */
export const SCOPED_SECRET_OWNER_POLICY_REVIEW_KEYS: ReadonlyArray<string> = [
  'OPENAI_BASE_URL',
  'ANTHROPIC_BASE_URL',
];

export const validScopedSecretKey = (key: unknown): key is string => typeof key === 'string'
  && /^[A-Z_][A-Z0-9_]{0,127}$/.test(key) && !isReservedEnvKey(key)
  && !SCOPED_SECRET_DENIED_KEYS.has(key)
  && !SCOPED_SECRET_DENIED_PREFIXES.some(p => key.startsWith(p));
