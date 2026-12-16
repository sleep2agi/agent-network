// #6381. The launch, thread and turn APIs use three different shapes.
// Resolve once per owned process. Never persist an override in CODEX_HOME.
import { validateCodexConfigFlag } from "../codex-config-flags";

export interface OwnedCodexFlags {
  dangerouslySkipPermissions?: boolean;
  approvalPolicy?: string;
  sandboxMode?: string;
}

export function resolveOwnedCodexPolicy(flags: OwnedCodexFlags) {
  let { approvalPolicy, sandboxMode } = flags;
  for (const [key, value] of Object.entries({ approvalPolicy, sandboxMode })) {
    if (value === undefined) continue;
    const error = validateCodexConfigFlag(key, value, "codex-app-server");
    if (error) throw new Error(`${error.field} ${error.reason}`);
  }
  // A native policy (even just one field) takes precedence over the legacy
  // shortcut. Never silently pair a restrictive setting with full access.
  if (approvalPolicy === undefined && sandboxMode === undefined && flags.dangerouslySkipPermissions === true) {
    approvalPolicy = "never";
    sandboxMode = "danger-full-access";
  }
  // Explicitly switching off must also revoke persisted per-thread grants.
  // Never expand a read-only node to workspace-write as a side effect.
  if (flags.dangerouslySkipPermissions === false) {
    approvalPolicy ??= "on-request";
    sandboxMode ??= "read-only";
  }
  const approval = approvalPolicy ? { approvalPolicy } : {};
  const sandboxPolicy = sandboxMode === "danger-full-access" ? { type: "dangerFullAccess" }
    : sandboxMode === "read-only" ? { type: "readOnly", networkAccess: false }
    : sandboxMode === "workspace-write" ? {
      type: "workspaceWrite", writableRoots: [], networkAccess: false,
      excludeTmpdirEnvVar: false, excludeSlashTmp: false,
    } : undefined;
  return {
    approvalPolicy, sandboxMode,
    thread: { ...approval, ...(sandboxMode ? { sandbox: sandboxMode } : {}) },
    turn: { ...approval, ...(sandboxPolicy ? { sandboxPolicy } : {}) },
    // "never" alone is not permission to grant exceptions.
    allowUnattended: flags.dangerouslySkipPermissions === true
      && approvalPolicy === "never" && sandboxMode === "danger-full-access",
  };
}

export type OwnedCodexPolicy = ReturnType<typeof resolveOwnedCodexPolicy>;

/** A managed or older server may not have accepted our requested policy. */
export function confirmedUnattendedPolicy(response: unknown): boolean {
  const effective = response as { approvalPolicy?: string; sandbox?: { type?: string } } | null;
  return effective?.approvalPolicy === "never" && effective.sandbox?.type === "dangerFullAccess";
}

const denied = "No human approver on this headless node. Use the configured workspace permissions.";

/**
 * No session grants, command allowlists, human terminal input or account
 * consent. A normal unrestricted turn should never need this fallback.
 * Legacy requests without a turn identity cannot prove ownership.
 */
export function headlessApprovalReply(method: string, params: unknown, allow: boolean) {
  const p = params as {
    kind?: string; itemId?: string; networkApprovalContext?: unknown;
    availableDecisions?: unknown; permissions?: { fileSystem?: unknown; network?: unknown };
  } | null;
  const eligible = allow && typeof p?.itemId === "string" && !!p.itemId
    && (p.availableDecisions == null || (Array.isArray(p.availableDecisions) && p.availableDecisions.includes("accept")));
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval": {
      const accept = eligible && (p?.kind === undefined || p.kind === "command") && !p?.networkApprovalContext;
      return { accepted: accept, result: { decision: accept ? "accept" : "decline" } };
    }
    case "item/permissions/requestApproval": {
      const { fileSystem, network } = p?.permissions ?? {};
      const permissions = eligible ? { ...(fileSystem ? { fileSystem } : {}), ...(network ? { network } : {}) } : {};
      return { accepted: Object.keys(permissions).length > 0, result: { permissions, scope: "turn" } };
    }
    case "execCommandApproval":
    case "applyPatchApproval":
      return { accepted: false, result: { decision: { denied: { rejection: denied } } } };
    case "item/tool/requestUserInput":
      // An empty response signals that no human supplied answers.
      return { accepted: false, result: { answers: {} } };
    case "mcpServer/elicitation/request":
      return { accepted: false, result: { action: "decline", content: null, _meta: null } };
    default:
      return undefined;
  }
}
