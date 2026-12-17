export interface ExplicitDelegation {
  alias: string;
  childTask: string;
}

export type ExplicitDelegationBypassReason =
  | "attachment_or_upload_intent"
  | "file_path_or_extension"
  | "local_file_or_artifact_delivery"
  | "prerequisite_local_work";

export type ExplicitDelegationInspection =
  | { kind: "matched"; delegation: ExplicitDelegation }
  | { kind: "bypassed_local_work"; reason: ExplicitDelegationBypassReason }
  | { kind: "no_match" };

const SELF_REFERENCES = new Set([
  "你", "我", "他", "她", "它", "对方", "大家", "我们", "你们", "他们",
  "帮我", "帮忙", "自己", "所有人", "本地", "先", "把", "将", "给", "和", "跟", "不要", "别",
]);

const NON_ALIAS_PREFIX_RE = /^(?:把|将|不要|别)/;

/**
 * #6395 (parent #6378) — Hard safety boundary for natural-language wrapper interception.
 *
 * The explicit-delegation wrapper short-circuits a turn into a bare text-only `send_task`
 * call BEFORE the LLM runs. It MUST NEVER intercept compound tasks that require this node
 * to read/organize local files, perform research/analysis/summarization first, or upload
 * attachments via `commhub_upload` (`upload_file`) — doing so would silently drop file
 * contents/work-product and forward a hollow literal string (e.g. "本地调研素材").
 */
const ATTACHMENT_OR_UPLOAD_RE =
  /\[飞书附件|\[飞书 outbound\]|\[附件(?:\s|：|:|—|-)|\bfile_id=|commhub_upload|\bupload_file\b|本地附件|上传(?:附件|文件|图片|文档)|附带?附件|带上附件|作为附件|以附件形式/i;

const LOCAL_FILE_PATH_RE =
  /(?:^|[\s「『“"'（(：:，,])(?:\.{1,2}[\\/]|~[\\/]|\/[A-Za-z0-9_.\-\u4e00-\u9fff]+[\\/]|[A-Za-z]:[\\/]|[A-Za-z0-9_.\-\u4e00-\u9fff]+[\\/][A-Za-z0-9_.\-\u4e00-\u9fff/\\-]+\.[A-Za-z0-9]{1,8})/;

const FILE_EXT_RE =
  /[A-Za-z0-9_\-\u4e00-\u9fff]\.(?:md|markdown|txt|pdf|docx?|xlsx?|pptx?|csv|json|ya?ml|png|jpe?g|gif|webp|svg|bmp|mp4|mov|webm|mp3|wav|zip|tar|gz|tgz|log|html?|xml|sql|tsx?|jsx?|mjs|cjs|py|rs|go|sh)(?=$|[\s」』”"'）),，。！？!?：:])/i;

const LOCAL_MATERIAL_RE =
  /(?:本地(?:文件|调研|素材|资料|文档|报告|笔记|图片|截图|附件|目录|产物|日志|数据|代码|草稿|内容)|工作区(?:文件|目录|产物|文档|素材))/i;

const ARTIFACT_DELIVERY_RE =
  /(?:(?:把|将)[^「『“"'\n]{0,40}(?:文件|附件|文档|报告|素材|资料|截图|图片|笔记|草稿|纪要|PPT|PDF|表格|清单|目录|产物|日志|调研|分析结果|总结|汇总|结论|稿件|文章|代码|diff)[^「『“"'\n]{0,16}(?:发|转|交|传|寄|送|同步))|(?:(?:发|发送|转|转发|转交|交|传|同步)(?:一?[个份批张段条]?|一下)?(?:本地|这个|那个|这些|那些|刚才|上面|最新|完整)?(?:文件|附件|文档|报告|素材|资料|截图|图片|PPT|PDF|调研素材|调研报告|分析报告))/i;

const PREREQUISITE_LOCAL_WORK_RE =
  /(?:先[\s\S]{0,60}?(?:读取|读一下|读|查阅|查一下|查找|搜索|搜集|收集|调研|研究|分析|整理|汇总|总结|梳理|编写|撰写|起草|写|生成|制作|修改|修复|运行|执行|跑|处理|上传|打包|检查|对比|核查|提取)[\s\S]{0,80}?(?:再|然后|之后|后再|后|接着|并|再去|再把|再将|再给|再发|再转|再交|再让|再请))|(?:(?:读取|整理|汇总|总结|分析|调研|梳理|生成|编写|写|改|跑|处理|上传|打包)完[\s\S]{0,40}?(?:再|然后|之后|后|就)?\s*(?:给|派给|转给|转交给|交给|发给|把|将|让|请|麻烦|告诉|转告|通知))/i;

export function detectLocalWorkOrFileDeliveryBypass(text: string): ExplicitDelegationBypassReason | null {
  if (ATTACHMENT_OR_UPLOAD_RE.test(text)) return "attachment_or_upload_intent";
  if (LOCAL_FILE_PATH_RE.test(text) || FILE_EXT_RE.test(text)) return "file_path_or_extension";
  if (LOCAL_MATERIAL_RE.test(text) || ARTIFACT_DELIVERY_RE.test(text)) return "local_file_or_artifact_delivery";
  if (PREREQUISITE_LOCAL_WORK_RE.test(text)) return "prerequisite_local_work";
  return null;
}

export function normalizeDelegationAlias(alias: string): string {
  return alias
    .trim()
    .replace(/^[@＠]+/, "")
    .replace(/^[「『“"'【\[]+|[」』”"'】\]]+$/g, "")
    .replace(/[：:，,。.!?！？]+$/g, "")
    .trim();
}

function finalizeDelegation(text: string, rawAlias: string, rawChildTask: string): ExplicitDelegation | null {
  const alias = normalizeDelegationAlias(rawAlias);
  if (!alias || SELF_REFERENCES.has(alias) || NON_ALIAS_PREFIX_RE.test(alias)) return null;

  let childTask = rawChildTask.trim();
  if (!childTask) {
    const afterColon = text.match(/(?:发任务|派任务|send_task)\s*[：:]\s*([\s\S]+)$/i);
    if (afterColon?.[1]) {
      childTask = afterColon[1].trim();
    } else {
      const sentence = text.match(/(?:让|请)\s*(?:他|她|它|对方|该节点)?\s*([\s\S]+?)(?:。|$)/);
      childTask = sentence?.[1]?.trim() || text;
    }
  }

  childTask = childTask
    .replace(/必须.*?(?:总结回|回复)\s*(?:admin|我).*$/i, "")
    .replace(/并?用\s*commhub_get_task[\s\S]*$/i, "")
    .replace(/^[：:，,\s]+/, "")
    .trim();
  if (!childTask) childTask = text;
  return { alias, childTask };
}

/**
 * Inspect whether an inbound task should be short-circuited by the CommHub wrapper,
 * explicitly bypassed for local-work/file-delivery safety, or left unmatched for the LLM.
 */
export function inspectExplicitDelegation(task: string): ExplicitDelegationInspection {
  const text = task.trim();
  if (!text) return { kind: "no_match" };
  // #201 + #6395 — cheap gate before full pattern matching.
  if (!/\b(?:mcp_commhub__send_task|commhub_send_task|send_task)\b|发任务|派任务|派给|转给|转交给|交给|发给|转告|告诉|通知|沟通一下|让|请|麻烦|和|你去给|给\s*\S+\s*(?:发|说|沟通|打)/.test(text)) {
    return { kind: "no_match" };
  }

  // Tier 1: explicit RPC/tool-call syntax (never short-circuit if inbound attachment block is attached).
  if (!ATTACHMENT_OR_UPLOAD_RE.test(text)) {
    const toolPatterns: RegExp[] = [
      /\b(?:mcp_commhub__send_task|commhub_send_task|send_task)\s*\(\s*alias\s*=\s*["']([^"']+)["']\s*,\s*task\s*=\s*["']([\s\S]+?)["']\s*\)/i,
      /\b(?:mcp_commhub__send_task|commhub_send_task|send_task)\s*\(\s*["']([^"']+)["']\s*,\s*["']([\s\S]+?)["']\s*\)/i,
      // #201 Layer 2-① — bare `send_task <alias> <task>` MCP-like syntax anchored to start.
      /^send_task\s+(\S+)\s+([\s\S]+)$/i,
    ];
    for (const pattern of toolPatterns) {
      const m = text.match(pattern);
      if (!m?.[1]) continue;
      const delegation = finalizeDelegation(text, m[1], m[2] ?? "");
      if (delegation) return { kind: "matched", delegation };
    }
  }

  // Safety boundary (#6395): any natural-language task mentioning local files/paths,
  // attachment upload, artifact delivery (e.g. "把本地调研素材发给 X"), or prerequisite
  // local work ("先汇总再发给 X") MUST fall through to the LLM so it can read/summarize/upload.
  const bypassReason = detectLocalWorkOrFileDeliveryBypass(text);
  if (bypassReason) {
    return { kind: "bypassed_local_work", reason: bypassReason };
  }

  // Tier 2: pure-text quoted object-fronted `把`/`将` literal relay (`childTask` first, `alias` second).
  const quotedRelay = text.match(
    /^(?:(?:请|麻烦|帮我|帮忙|你)\s*){0,2}(?:把|将)\s*[「『“"']([\s\S]+?)[」』”"']\s*(?:发给|转给|转交给|转告给?|告诉|派给|交给)\s*[@＠]?([^\s，,：:。.!?！？]+)\s*[。!！]?$/i,
  );
  if (quotedRelay?.[1] && quotedRelay?.[2]) {
    const delegation = finalizeDelegation(text, quotedRelay[2], quotedRelay[1]);
    if (delegation) return { kind: "matched", delegation };
  }

  // Tier 3: anchored natural-language direct delegation / pure-text relay (`alias` first, `childTask` second).
  const nlPatterns: RegExp[] = [
    // Pure-text colon-introduced `把`/`将` literal message/notice/task relay (never unquoted arbitrary nouns).
    /^(?:(?:请|麻烦|帮我|帮忙|你)\s*){0,2}(?:把|将)\s*(?:以下|下面|这句|这条|这段|如下)?(?:消息|话|内容|通知|文字|文本|任务|指令)\s*(?:发给|转给|转交给|转告给?|派给|交给)\s*[@＠]?([^\s，,：:。.!?！？]+)\s*[：:]\s*([\s\S]+)$/i,
    // Polite-prefixed direct text notification / relay.
    /^(?:(?:请|麻烦|帮我|帮忙|你)\s*){0,2}(?:告诉|转告给?|通知)\s*[@＠]?([^\s，,：:。.!?！？]+)\s*[：:，,]\s*([\s\S]+)$/i,
    // Specific `给 X 发任务|派任务|send_task` (takes precedence over generic `给 X 发/说/沟通/打`).
    /^(?:(?:请|麻烦|帮我|帮忙|你去?|去)\s*){0,2}给\s*[@＠「『"'’“]?([^\s，,：:。.!?！？「『"'’“」』”]+?)[」』"'’“]?\s*(?:发任务|派任务|send_task)(?:\s*[：:]\s*([\s\S]+))?$/i,
    // #201 Layer 2-③ — `给 X 发/说/沟通/打 [个|消息|一下|...] BODY` (supports space or colon separator).
    /^(?:(?:请|麻烦|帮我|帮忙|你去?|去)\s*){0,2}给\s*[@＠「『"'’“]?([^\s，,：:。.!?！？「『"'’“」』”]+?)[」』"'’“]?\s*(?:发(?:个?消息|条消息|一下|个)?|说(?:一下)?|沟通(?:一下)?|打(?:个?招呼)?)\s*(?:[：:]\s*|\s+)([\s\S]+)$/i,
    // Direct target-first dispatch (`派给/转给/转交给/交给/发给 X：BODY`), anchored to prevent mid-sentence slicing.
    /^(?:(?:请|麻烦|帮我|帮忙|你)\s*){0,2}(?:派给|转给|转交给|交给|发给)\s*[@＠「『"'’“]?([^\s，,：:。.!?！？「『"'’“」』”]+?)[」』"'’“]?\s*[：:，,]\s*([\s\S]+)$/i,
    // #201 Layer 2-② — `你去给 X BODY` colloquial form.
    /^(?:请|麻烦|帮我)?你去给\s+[「『"'’“@＠]?(\S+?)[」』"'’“]?\s+([\s\S]+)$/i,
    /^(?:(?:请|麻烦|帮我|帮忙)\s*)?(?:你\s*)?和\s*(@?[^\s，,：:。.!?！？]+)\s*(?:沟通一下|send_task(?:\s*一下)?)(?:\s*(?:[，,：:]\s*)?([\s\S]+))?$/i,
    /^(?:(?:请|麻烦|帮我|帮忙)\s*)?(?:你\s*)?和\s*(@?[\s\S]+?)\s*沟通一下\s*[，,]\s*([\s\S]+)$/i,
    // #1104 — line-start imperative `让/请/麻烦 X BODY` (mid-prose mentions never match).
    /^(?:(?:请|麻烦|帮我|帮忙)\s*)?(?:让|请|麻烦)\s+(@?[^\s，,：:。.!?！？]+)(?:\s*[：:]\s*|\s+)([\s\S]+)$/im,
  ];

  for (const pattern of nlPatterns) {
    const m = text.match(pattern);
    if (!m?.[1]) continue;
    const delegation = finalizeDelegation(text, m[1], m[2] ?? "");
    if (delegation) return { kind: "matched", delegation };
  }
  return { kind: "no_match" };
}

export function extractExplicitDelegation(task: string): ExplicitDelegation | null {
  const inspected = inspectExplicitDelegation(task);
  return inspected.kind === "matched" ? inspected.delegation : null;
}
