// Tool specs the plugin exposes to the DSH agent. Kept DSH-independent so the
// handlers can be unit-tested; plugin.mjs wraps them with defineTool().
import {
  describeControlledFile,
  readControlledFile,
  resolveControlledFile,
} from "./file-delivery.mjs";

function targetArgs(args) {
  const hasUser = typeof args.to_user_id === "string" && args.to_user_id.trim();
  const hasName = typeof args.to_username === "string" && args.to_username.trim();
  if (Boolean(hasUser) === Boolean(hasName)) throw new Error("exactly one of to_user_id or to_username is required");
  return hasUser ? { to_user_id: hasUser.trim() } : { to_username: hasName.trim() };
}

function messageText(value, fallback) {
  const text = typeof value === "string" && value.trim() ? value.trim() : fallback;
  if (!text) throw new Error("message is required");
  if (text.length > 10_000) throw new Error("message exceeds the 10000-character limit");
  return text;
}

export function commhubToolSpecs(client, alias, options = {}) {
  const uploadRoots = options.uploadRoots ?? [process.cwd()];
  const controlledFile = (args) => describeControlledFile(
    resolveControlledFile(args.path, uploadRoots),
    { name: args.name, mime: args.mime },
  );

  return [
    {
      name: "commhub_send_task",
      description: "Send a task to another agent on the Agent Network (CommHub) by alias. The target will reply later; returns the task id.",
      parameters: {
        alias: { type: "string", required: true, description: "Target agent alias (use commhub_get_all_status to list)" },
        task: { type: "string", required: true, description: "Task text" },
      },
      async handler(args) {
        const r = await client.call("send_task", { alias: args.alias, task: args.task, priority: "normal", from_session: alias });
        return { ok: true, id: String(r.message_id ?? r.task_id ?? ""), queued: r.queued === true };
      },
      render: (v) => (v.queued ? `task queued ${v.id} (target offline; delivered when it reconnects)` : `task sent ${v.id}`),
    },
    {
      name: "commhub_send_message",
      description: "Send an informational message to another agent by alias (no reply expected). Returns the message id.",
      parameters: {
        alias: { type: "string", required: true, description: "Target agent alias" },
        message: { type: "string", required: true, description: "Message text" },
      },
      async handler(args) {
        const r = await client.call("send_message", { alias: args.alias, message: args.message, from_session: alias });
        return { ok: true, id: String(r.message_id ?? r.id ?? ""), queued: r.queued === true };
      },
      render: (v) => (v.queued ? `message queued ${v.id} (target offline; delivered when it reconnects)` : `message sent ${v.id}`),
    },
    {
      name: "commhub_get_all_status",
      description: "List agents on the Agent Network with their status, so you can pick a real alias before sending.",
      parameters: {},
      async handler() {
        const r = await client.call("get_all_status", {});
        const rows = Array.isArray(r) ? r : (r.sessions ?? r.agents ?? []);
        const agents = rows.slice(0, 200).map((s) => ({ alias: String(s.alias ?? ""), status: String(s.status ?? ""), agent: String(s.agent ?? "") }));
        return { ok: true, id: `${agents.length}`, agents };
      },
      render: (v) => (v.agents ?? []).map((a) => `${a.alias} (${a.status})`).join("\n") || "no agents",
    },
    {
      name: "commhub_upload_file",
      description: "Upload a controlled local file to CommHub and return its file_id. The path must stay under the plugin's configured upload roots; raw paths are never sent as attachments.",
      parameters: {
        path: { type: "string", required: true, description: "Local file path under an allowed upload root" },
        name: { type: "string", description: "Optional display filename" },
        mime: { type: "string", description: "Optional MIME type" },
      },
      async handler(args) {
        const file = controlledFile(args);
        const r = await client.uploadFile({ ...file, data: readControlledFile(file) }, { purpose: "dm" });
        return {
          ok: true,
          id: String(r.file_id ?? ""),
          file_id: String(r.file_id ?? ""),
          name: String(r.name ?? file.name),
          mime: String(r.mime ?? file.mime),
          size: Number(r.size ?? file.size),
          url: String(r.url ?? ""),
        };
      },
      render: (v) => `uploaded ${v.name} (${v.file_id})`,
    },
    {
      name: "commhub_send_desktop_message",
      description: "Send a text message to a CommHub user's active desktop/web clients. Target the user by username or user_id, not by agent alias.",
      parameters: {
        to_username: { type: "string", description: "Target CommHub username" },
        to_user_id: { type: "string", description: "Target CommHub user_id" },
        title: { type: "string", description: "Optional short title" },
        message: { type: "string", required: true, description: "Message text (max 10000 characters)" },
        severity: { type: "string", description: "info | success | warning | error" },
      },
      async handler(args) {
        const target = targetArgs(args);
        const severity = args.severity ?? "info";
        if (!["info", "success", "warning", "error"].includes(severity)) throw new Error("severity must be info, success, warning or error");
        const r = await client.call("send_desktop_message", {
          ...target,
          title: args.title,
          message: messageText(args.message, ""),
          severity,
          kind: "agent_message",
          from_session: alias,
        });
        return {
          ok: true,
          id: String(r.message_id ?? ""),
          message_id: String(r.message_id ?? ""),
          delivered: r.delivered === true,
          persisted: r.persisted === true,
        };
      },
      render: (v) => `desktop message sent ${v.id}${v.delivered ? "" : " (user stream offline; persisted)"}`,
    },
    {
      name: "commhub_send_file",
      description: "Upload a controlled local file and send it to a CommHub user as a desktop attachment in one call. Use this instead of delegating file delivery to another agent.",
      parameters: {
        path: { type: "string", required: true, description: "Local file path under an allowed upload root" },
        to_username: { type: "string", description: "Target CommHub username" },
        to_user_id: { type: "string", description: "Target CommHub user_id" },
        title: { type: "string", description: "Optional short title" },
        message: { type: "string", description: "Optional message text" },
        name: { type: "string", description: "Optional display filename" },
        mime: { type: "string", description: "Optional MIME type" },
        severity: { type: "string", description: "info | success | warning | error" },
      },
      async handler(args) {
        const target = targetArgs(args);
        const severity = args.severity ?? "info";
        if (!["info", "success", "warning", "error"].includes(severity)) throw new Error("severity must be info, success, warning or error");
        if (typeof args.message === "string" && args.message.length > 10_000) throw new Error("message exceeds the 10000-character limit");
        const file = controlledFile(args);
        const uploaded = await client.uploadFile({ ...file, data: readControlledFile(file) }, { purpose: "dm" });
        const fileId = String(uploaded.file_id ?? "");
        if (!fileId) throw new Error("upload_file: hub returned no file_id");
        const attachment = {
          type: "file",
          file_id: fileId,
          name: String(uploaded.name ?? file.name),
          mime: String(uploaded.mime ?? file.mime),
          size: Number(uploaded.size ?? file.size),
        };
        const r = await client.call("send_desktop_message", {
          ...target,
          title: args.title,
          message: messageText(args.message, `文件：${attachment.name}`),
          severity,
          kind: "agent_message",
          meta: { attachments: [attachment] },
          from_session: alias,
        });
        return {
          ok: true,
          id: String(r.message_id ?? ""),
          message_id: String(r.message_id ?? ""),
          file_id: fileId,
          name: attachment.name,
          mime: attachment.mime,
          size: attachment.size,
          delivered: r.delivered === true,
          persisted: r.persisted === true,
        };
      },
      render: (v) => `sent file ${v.name} (${v.message_id})${v.delivered ? "" : " (user stream offline; persisted)"}`,
    },
  ];
}
