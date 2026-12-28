// #6919 (parent #6893) — Reusable high-risk command classifier & 120s one-time confirmation gate.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const COMMAND_CONFIRM_TTL_MS = 120_000;
const CONFIRM_PREFIX = "cmdc_";

export type HighRiskCategory =
  | "npm_publish"
  | "production_change"
  | "node_destructive_or_mass_upgrade"
  | "destructive_db_or_git"
  | "billing_or_secret_mutation";

export interface HighRiskReason { category: HighRiskCategory; label: string; }
export interface HighRiskAssessment { high_risk: boolean; reasons: HighRiskReason[]; }
export interface CommandConfirmBinding {
  userId: string;
  tokenId: string;
  networkId: string;
  commanderNodeId: string;
  textSha256: string;
}
export type ConsumeConfirmationResult =
  | { ok: true }
  | { ok: false; reason: "invalid_token" | "not_found_or_used" | "expired" | "binding_mismatch" };

const HIGH_RISK_RULES: ReadonlyArray<{ category: HighRiskCategory; label: string; patterns: ReadonlyArray<RegExp> }> = [
  {
    category: "npm_publish",
    label: "npm 发包 / 撤包 / dist-tag 变更",
    patterns: [
      /(?:^|[\s"'`])npm\s+(?:publish|unpublish|dist-tag)\b/i,
      /(?:发布|发|推|推送|撤回|撤销)\s*(?:npm|新包|npm\s*包|正式包|版本到\s*npm)|npm\s*(?:发包|撤包|发版)|(?:修改|变更|切换)\s*dist-?tag/i,
    ],
  },
  {
    category: "production_change",
    label: "生产环境切换 / 配置变更 / 重启部署",
    patterns: [
      /(?:切|切换|部署|上线|重启|发布到|改|修改|变更|调整)\s*(?:生产|线上|prod(?:uction)?)\s*(?:环境|服务|配置|hub|集群|流量)?/i,
      /(?:生产|线上)\s*(?:环境|服务|配置|hub)\s*(?:切换|重启|修改|变更|发布|部署|升级)/i,
      /\b(?:switch|deploy|restart|modify|update|change)\s+(?:to\s+)?prod(?:uction)?(?:\s+(?:config|hub|env|environment|service))?\b/i,
    ],
  },
  {
    category: "node_destructive_or_mass_upgrade",
    label: "删除节点 / 全量或批量升级节点",
    patterns: [
      /(?:删|删除|销毁|注销|移除)\s*(?:线上|生产|全部|所有)?\s*节点|(?:全量|批量)\s*(?:升级|更新|重启)\s*(?:节点|线上节点|所有节点)?|(?:升级|更新)\s*(?:全部|所有|线上)\s*节点/i,
      /\b(?:delete|destroy|remove)\s+(?:all\s+)?nodes?\b|\b(?:mass|full|all[- ]node)\s+upgrade\b|\bupgrade\s+all\s+nodes\b/i,
    ],
  },
  {
    category: "destructive_db_or_git",
    label: "删库 / 毁坏性 SQL / 强推主分支",
    patterns: [
      /删库|清库|清空\s*(?:数据库|数据表|生产库)|\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
      /(?:强推|强制推送)\s*(?:到\s*)?(?:main|master)\b|\bgit\s+push\s+(?:[^\n]*\s)?(?:-f|--force(?:-with-lease)?)\b[^\n]*\b(?:main|master)\b|\bgit\s+push\b[^\n]*\b(?:main|master)\b[^\n]*(?:-f|--force(?:-with-lease)?)\b/i,
    ],
  },
  {
    category: "billing_or_secret_mutation",
    label: "外部付费调用 / 密钥凭据变更",
    patterns: [
      /外部付费|付费调用|开通付费|充值|购买额度|买额度|扣费|产生费用|(?:修改|更换|轮换|删除|清除|重置|覆盖|写入|导出)\s*(?:密钥|秘钥|token|凭据|secret|api\s*key)/i,
      /\b(?:paid\s+(?:api|call|tier)|billing|charge|purchase\s+credits)\b|\b(?:rotate|delete|remove|modify|update|overwrite|export)\s+(?:secrets?|api[_ -]?keys?|credentials?)\b/i,
    ],
  },
];

export function detectHighRiskCommand(text: string): HighRiskAssessment {
  const normalized = text.trim();
  if (!normalized) return { high_risk: false, reasons: [] };
  const reasons = HIGH_RISK_RULES
    .filter((rule) => rule.patterns.some((re) => re.test(normalized)))
    .map(({ category, label }) => ({ category, label }));
  return { high_risk: reasons.length > 0, reasons };
}

export function hashCommandText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function equalUtf8(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function createCommandConfirmationStore(ttlMs = COMMAND_CONFIRM_TTL_MS, maxEntries = 2048) {
  const entries = new Map<string, { binding: CommandConfirmBinding; expiresAt: number }>();
  const prune = (now: number) => {
    for (const [k, v] of entries) if (v.expiresAt <= now) entries.delete(k);
  };
  return {
    issue(binding: CommandConfirmBinding, now = Date.now()) {
      prune(now);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (!oldest) break;
        entries.delete(oldest);
      }
      const confirm_token = `${CONFIRM_PREFIX}${randomBytes(24).toString("hex")}`;
      const expiresAt = now + ttlMs;
      entries.set(confirm_token, { binding: { ...binding }, expiresAt });
      return { confirm_token, expires_at: new Date(expiresAt).toISOString(), ttl_seconds: Math.max(1, Math.floor(ttlMs / 1000)) };
    },
    consume(token: string, expected: CommandConfirmBinding, now = Date.now()): ConsumeConfirmationResult {
      if (typeof token !== "string" || !token.startsWith(CONFIRM_PREFIX)) return { ok: false, reason: "invalid_token" };
      const entry = entries.get(token);
      if (!entry) return { ok: false, reason: "not_found_or_used" };
      if (entry.expiresAt <= now) { entries.delete(token); return { ok: false, reason: "expired" }; }
      const b = entry.binding;
      if (!equalUtf8(b.userId, expected.userId) || !equalUtf8(b.tokenId, expected.tokenId) ||
          !equalUtf8(b.networkId, expected.networkId) || !equalUtf8(b.commanderNodeId, expected.commanderNodeId) ||
          !equalUtf8(b.textSha256, expected.textSha256)) {
        return { ok: false, reason: "binding_mismatch" };
      }
      entries.delete(token);
      return { ok: true };
    },
    clear: () => entries.clear(),
    size: () => entries.size,
  };
}

export type CommandConfirmationStore = ReturnType<typeof createCommandConfirmationStore>;
export const commandConfirmations = createCommandConfirmationStore();
