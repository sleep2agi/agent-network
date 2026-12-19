// Some agy versions report a provider rejection as an ordinary ACP end_turn.
// Require a complete standalone notice. Never scan the body of a real answer.
const PREFIXES = ["individual quota reached", "quota reached", "quota exceeded", "rate limit exceeded"];
const MAX_NOTICE = 384;

export function possibleAgyNotice(text: string): boolean {
  if (text.length > MAX_NOTICE) return false;
  const start = text.trimStart().toLowerCase();
  return start.startsWith("⚠") || PREFIXES.some(p => p.startsWith(start) || start.startsWith(p));
}

const guidance = {
  PROVIDER_QUOTA_EXHAUSTED: "本轮未完成，模型配额已用尽。",
  PROVIDER_RATE_LIMITED: "本轮未完成，请求过于频繁。",
  PROVIDER_AUTH_FAILED: "本轮未完成，请检查模型账号的登录状态和访问权限。",
  PROVIDER_UNREACHABLE: "本轮未完成，无法连接模型服务，请检查节点网络。",
  PROVIDER_UNAVAILABLE: "本轮未完成，模型服务暂时不可用，请稍后重试。",
};

export class AgyProviderFailure extends Error {
  readonly userReplyText: string;
  constructor(readonly code: keyof typeof guidance, hint = "") {
    super(`[${code}] ${guidance[code]}${hint}`);
    this.name = "AgyProviderFailure";
    this.userReplyText = this.message;
  }
}

export function agyProviderFailure(text: string, toolCalls: number): AgyProviderFailure | undefined {
  if (toolCalls !== 0 || !possibleAgyNotice(text)) return;
  const line = text.trim().replace(/\s+/gu, " ");
  const notice = line.replace(/^⚠\uFE0F?\s*/u, "");
  const reset = / Resets in ((?:\d{1,3}h)?(?:\d{1,3}m)?(?:\d{1,3}s)?)\.?$/i.exec(notice);
  const body = reset?.[1] ? notice.slice(0, reset.index) : notice;
  const hint = reset ? `预计 ${reset[1]} 后恢复，请届时重试。` : "";
  if (/^(?:Individual )?quota (?:reached|exceeded)\.?(?: Please upgrade your subscription to increase your limits\.)?$/i.test(body)) {
    return new AgyProviderFailure("PROVIDER_QUOTA_EXHAUSTED", hint);
  }
  if (/^Rate limit exceeded\.?(?: Please try again later\.)?$/i.test(body)) {
    return new AgyProviderFailure("PROVIDER_RATE_LIMITED", hint || "请稍后重试。");
  }
  // Other HTTP status strings are common in normal technical replies.
  if (notice === line) return;
  if (/^(?:(?:HTTP )?(?:401 Unauthorized|403 Forbidden)|Authentication failed|Not logged in)\.?$/i.test(notice)) {
    return new AgyProviderFailure("PROVIDER_AUTH_FAILED");
  }
  if (/^(?:HTTP )?429 Too Many Requests\.?$/i.test(notice)) return new AgyProviderFailure("PROVIDER_RATE_LIMITED", "请稍后重试。");
  if (/^(?:Network is unreachable|Unable to connect to (?:the )?(?:server|provider)|Connection refused)\.?$/i.test(notice)) {
    return new AgyProviderFailure("PROVIDER_UNREACHABLE");
  }
  if (/^(?:HTTP )?5\d\d (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\.?$/i.test(notice)) {
    return new AgyProviderFailure("PROVIDER_UNAVAILABLE");
  }
}
