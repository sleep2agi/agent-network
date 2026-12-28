export type TaskAuthOrigin = "user" | "node" | "legacy";

export interface TaskAuthStampOptions {
  /**
   * Server-verified fact: whether the authenticated human user owns the target node
   * (`nodes.owner_user_id === senderUserId`). Never accepted from client input.
   */
  senderIsNodeOwner?: boolean;
}

/** Stamp task metadata from server authentication facts, overriding spoofed input. */
export function stampTaskAuthOrigin(
  meta: unknown,
  origin: TaskAuthOrigin,
  opts?: TaskAuthStampOptions,
): unknown {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return meta;
  const {
    sender_is_node_owner: _spoofedOwner,
    voice_call: _spoofedVoiceCall,
    command_mode: _spoofedCommandMode,
    high_risk_confirmed: _spoofedHighRiskConfirmed,
    ...rest
  } = meta as Record<string, unknown>;
  return {
    ...rest,
    auth_origin: origin,
    ...(typeof opts?.senderIsNodeOwner === "boolean"
      ? { sender_is_node_owner: origin === "user" && opts.senderIsNodeOwner }
      : {}),
  };
}
