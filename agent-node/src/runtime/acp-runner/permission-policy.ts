// Scope: ACP requests made to this client. An ACP program can also run
// internal tools without asking the client; this is not OS isolation.
export interface AcpPermissionPolicy {
  readonly tools?: readonly string[];
  readonly autoApprove: boolean;
}

export function grokAcpPolicy(tools: unknown, skip: unknown): AcpPermissionPolicy {
  // Missing settings preserve legacy behaviour. An explicitly empty list
  // means no tools. Do not reuse the Claude preset or its injected Read.
  const list = tools === undefined || tools === "all" ? undefined
    : Array.isArray(tools) ? tools : typeof tools === "string" ? tools.split(",") : [];
  return {
    tools: list?.filter((t): t is string => typeof t === "string")
      .map(t => t.trim()).filter(Boolean).sort(),
    autoApprove: skip === undefined || skip === true,
  };
}

function permits(policy: AcpPermissionPolicy | undefined, tool: string): boolean {
  return !policy?.tools || policy.tools.includes(tool);
}

export function acpFileCapabilities(policy?: AcpPermissionPolicy) {
  return {
    readTextFile: permits(policy, "Read"),
    writeTextFile: policy?.autoApprove !== false && permits(policy, "Write"),
  };
}

function mayApprove(policy: AcpPermissionPolicy, kind: unknown): boolean {
  if (!policy.autoApprove) return false;
  if (!policy.tools) return true;
  switch (kind) {
    case "read": return permits(policy, "Read");
    case "execute": return permits(policy, "Bash");
    case "fetch": return permits(policy, "WebFetch");
    // A coarse kind cannot distinguish the individual tools in the pair.
    case "edit": return permits(policy, "Write") && permits(policy, "Edit");
    case "search": return permits(policy, "Grep") && permits(policy, "Glob");
    default: return false;
  }
}

export function acpPermissionDecision(
  policy: AcpPermissionPolicy,
  kind: unknown,
  options: ReadonlyArray<Record<string, unknown>>,
) {
  const select = (wanted: string) => options.find(option => option.kind === wanted
    && typeof option.optionId === "string" && option.optionId.length > 0
    && !options.some(other => other.optionId === option.optionId && other.kind !== wanted));
  const once = mayApprove(policy, kind) ? select("allow_once") : undefined;
  const selected = once ?? select("reject_once");
  return selected
    ? { outcome: { outcome: "selected", optionId: selected.optionId } }
    : { outcome: { outcome: "cancelled" } };
}
