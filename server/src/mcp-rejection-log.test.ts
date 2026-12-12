// #5401 — unit tests for MCP tool rejection & HTTP 401 auth rejection log formatting,
// redaction, branch classification, and single-line/UTF-8 safety.

import { describe, expect, test } from "bun:test";
import {
  classifyMcpRejectionBranch,
  extractMcpToolRejection,
  formatAuthRejection,
  formatMcpToolRejection,
  maskRawTokenHint,
  maskTokenId,
  sanitizeAuthPath,
} from "./mcp-rejection-log.js";

describe("#5401 mcp-rejection-log unit", () => {
  test("maskTokenId masks DB token IDs and aggressively redacts accidental secret tokens", () => {
    expect(maskTokenId(null)).toBe("-");
    expect(maskTokenId("")).toBe("-");
    expect(maskTokenId("tok_a1b2c3d4e5f6")).toBe("tok_a1b***f6");
    expect(maskTokenId("tok_a1b2c3d4e5f6")).not.toContain("a1b2c3d4e5f6");
    expect(maskTokenId("ntok_supersecretvalue123456")).toBe("ntok_***redacted***");
    expect(maskTokenId("utok_supersecretvalue123456")).toBe("utok_***redacted***");
    expect(maskTokenId("github_pat_1234567890abcdefghij")).toBe("github_pat_***redacted***");
    expect(maskTokenId("abcd")).toBe("***");
    expect(maskTokenId("abcdef")).toBe("ab***");
  });

  test("maskRawTokenHint never leaks any secret characters", () => {
    const rawNtok = "ntok_ABCDEF1234567890XYZ";
    const rawUtok = "utok_SecretUserToken987654";
    const rawCustom = "legacy-master-secret-value-999";
    expect(maskRawTokenHint(null)).toBe("-");
    expect(maskRawTokenHint("")).toBe("-");
    expect(maskRawTokenHint(rawNtok)).toBe("ntok_***");
    expect(maskRawTokenHint(rawUtok)).toBe("utok_***");
    expect(maskRawTokenHint("atok_12345678")).toBe("atok_***");
    expect(maskRawTokenHint(rawCustom)).toBe("present");
    expect(maskRawTokenHint(rawNtok)).not.toContain("ABCDEF");
    expect(maskRawTokenHint(rawUtok)).not.toContain("Secret");
    expect(maskRawTokenHint(rawCustom)).not.toContain("legacy");
  });

  test("sanitizeAuthPath drops query string (?token=...) and masks dynamic/token segments", () => {
    expect(sanitizeAuthPath(new URL("http://localhost/mcp?token=ntok_SECRET987654321"))).toBe("/mcp");
    expect(sanitizeAuthPath(new URL("http://localhost/api/tasks/task_123456/stage?token=utok_SECRET987654"))).toBe("/api/tasks/:id/stage");
    expect(sanitizeAuthPath(new URL("http://localhost/api/nodes/ntok_SECRET987654321/config"))).toBe("/api/nodes/:id/config");
    expect(sanitizeAuthPath(new URL("http://localhost/api/task"))).toBe("/api/task");
  });

  test("classifyMcpRejectionBranch distinguishes tool_missing, identity, audience, auth, policy, validation, business", () => {
    expect(classifyMcpRejectionBranch("tool_not_found")).toBe("tool_missing");
    expect(classifyMcpRejectionBranch("tool_disabled")).toBe("tool_missing");
    expect(classifyMcpRejectionBranch("from_session_identity_mismatch")).toBe("identity");
    expect(classifyMcpRejectionBranch("node_identity_unbound")).toBe("identity");
    expect(classifyMcpRejectionBranch("user_token_required")).toBe("audience");
    expect(classifyMcpRejectionBranch("network_token_required")).toBe("audience");
    expect(classifyMcpRejectionBranch("node_token_cannot_read_logs")).toBe("audience");
    expect(classifyMcpRejectionBranch("node_permission_denied", { toolHiddenByAudience: true })).toBe("audience");
    expect(classifyMcpRejectionBranch("node_permission_denied", { toolHiddenByAudience: false })).toBe("policy");
    expect(classifyMcpRejectionBranch("agent_not_granted")).toBe("policy");
    expect(classifyMcpRejectionBranch("access_denied")).toBe("policy");
    expect(classifyMcpRejectionBranch("permission_denied")).toBe("policy");
    expect(classifyMcpRejectionBranch("not_network_member")).toBe("auth");
    expect(classifyMcpRejectionBranch("invalid_arguments")).toBe("validation");
    expect(classifyMcpRejectionBranch("network_id_required")).toBe("validation");
    expect(classifyMcpRejectionBranch("alias_not_found")).toBe("business");
  });

  test("extractMcpToolRejection ignores successful payloads and extracts SDK/business rejections", () => {
    // High-frequency success responses -> null
    expect(extractMcpToolRejection({ content: [{ type: "text", text: JSON.stringify({ ok: true, id: "t_1" }) }] })).toBeNull();
    // Success payload whose message body happens to contain `"ok":false` text -> still null!
    expect(extractMcpToolRejection({
      content: [{ type: "text", text: JSON.stringify({ ok: true, messages: [{ content: '{"ok":false,"error":"fake"}' }] }) }],
    })).toBeNull();

    // SDK unknown tool isError (both raw and `MCP error -32602:` prefixed)
    expect(extractMcpToolRejection({
      isError: true,
      content: [{ type: "text", text: "Tool ghost_tool not found" }],
    })).toEqual({ error: "tool_not_found", branchHint: "tool_missing" });
    expect(extractMcpToolRejection({
      isError: true,
      content: [{ type: "text", text: "MCP error -32602: Tool ghost_tool not found" }],
    })).toEqual({ error: "tool_not_found", branchHint: "tool_missing" });

    // SDK validation isError (never leaks raw input args)
    expect(extractMcpToolRejection({
      isError: true,
      content: [{ type: "text", text: "MCP error -32602: Input validation error: Invalid arguments for tool send_task: secret_val_xyz" }],
    })).toEqual({ error: "invalid_arguments", branchHint: "validation" });

    // Business JSON { ok: false, error, reason }
    expect(extractMcpToolRejection({
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "node_permission_denied", reason: "broadcast_not_granted" }) }],
    })).toEqual({ error: "node_permission_denied", reason: "broadcast_not_granted" });
  });

  test("formatters prevent newline injection, preserve valid UTF-8, and redact embedded tokens", () => {
    const fixedNow = new Date("2026-12-12T17:10:00.000Z");
    const mcpLine = formatMcpToolRejection({
      now: fixedNow,
      tool: "send_task\n[00:00:00] FORGED",
      branch: "identity",
      error: "from_session_identity_mismatch",
      tokenId: "tok_1234567890ab",
      alias: "alice\r\nntok_LEAKEDSECRET99999",
      targetAlias: "目标🚀".repeat(30),
      networkId: "net_abc",
    });
    expect(mcpLine).not.toContain("\n");
    expect(mcpLine).not.toContain("\r");
    expect(mcpLine).not.toContain("LEAKEDSECRET99999");
    expect(mcpLine).not.toContain("1234567890ab");
    expect(mcpLine).toContain("MCP_TOOL_REJECTED");
    expect(mcpLine).toContain("time=2026-12-12T17:10:00.000Z");
    expect(mcpLine).toContain("branch=identity");
    expect(mcpLine).toContain("error=from_session_identity_mismatch");
    expect(mcpLine).toContain("token_id=tok_123***ab");
    expect(mcpLine).toContain("ntok_***redacted***");

    const authLine = formatAuthRejection({
      now: fixedNow,
      method: "POST",
      path: "/mcp",
      reason: "not_network_member",
      error: "unauthorized",
      tokenId: "tok_abcdef123456",
      tokenHint: "ntok_***",
    });
    expect(authLine).not.toContain("\n");
    expect(authLine).not.toContain("abcdef123456");
    expect(authLine).toContain("AUTH_REJECTED");
    expect(authLine).toContain("status=401");
    expect(authLine).toContain("branch=auth");
    expect(authLine).toContain("reason=not_network_member");
    expect(authLine).toContain("token_id=tok_abc***56");
    expect(authLine).toContain("token_hint=ntok_***");
  });
});
