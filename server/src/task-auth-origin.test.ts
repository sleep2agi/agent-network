import { describe, expect, test } from "bun:test";
import { stampTaskAuthOrigin } from "./task-auth-origin";

describe("stampTaskAuthOrigin", () => {
  test("server auth fact overrides a client-spoofed origin", () => {
    expect(stampTaskAuthOrigin({ source: "dashboard-chat", auth_origin: "user" }, "node")).toEqual({
      source: "dashboard-chat",
      auth_origin: "node",
    });
  });

  test("preserves existing metadata fields", () => {
    expect(stampTaskAuthOrigin({ client_request_id: "dreq_x", attachments: [] }, "user")).toEqual({
      client_request_id: "dreq_x",
      attachments: [],
      auth_origin: "user",
    });
  });

  test("does not manufacture metadata for old callers that supplied none", () => {
    expect(stampTaskAuthOrigin(undefined, "legacy")).toBeUndefined();
    expect(stampTaskAuthOrigin(null, "legacy")).toBeNull();
  });

  test("strips spoofed sender_is_node_owner and only allows true for authenticated owner users", () => {
    expect(
      stampTaskAuthOrigin(
        { source: "dashboard-chat", auth_origin: "user", sender_is_node_owner: true },
        "node",
        { senderIsNodeOwner: true },
      ),
    ).toEqual({
      source: "dashboard-chat",
      auth_origin: "node",
      sender_is_node_owner: false,
    });

    expect(
      stampTaskAuthOrigin(
        { source: "dashboard-chat", sender_is_node_owner: true },
        "user",
        { senderIsNodeOwner: false },
      ),
    ).toEqual({
      source: "dashboard-chat",
      auth_origin: "user",
      sender_is_node_owner: false,
    });

    expect(
      stampTaskAuthOrigin(
        { source: "dashboard-chat" },
        "user",
        { senderIsNodeOwner: true },
      ),
    ).toEqual({
      source: "dashboard-chat",
      auth_origin: "user",
      sender_is_node_owner: true,
    });

    // Unclaimed node (senderIsNodeOwner omitted): spoofed claim is still stripped.
    expect(
      stampTaskAuthOrigin(
        { source: "dashboard-chat", sender_is_node_owner: true },
        "user",
      ),
    ).toEqual({
      source: "dashboard-chat",
      auth_origin: "user",
    });
  });
});
