// Run only in an isolated test job with @openai/codex installed. No vendor
// credentials: the local Responses fixture emits a single fixed shell command.
import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installBrowserUseSkill } from "../browser-use-skill";
import { readManagedChildren } from "../managed-child-registry";
import { openCodexAppServerRuntime } from "./runtime";
import { terminateOwnedCodexChild } from "./shutdown";

describe.skipIf(process.env.ANET_TEST_OWNED_CODEX !== "1")("owned CLI with local Responses", () => {
  test("same persisted thread, enable and revoke full access, load default skill", async () => {
    const bin = process.env.ANET_TEST_CODEX_BIN || join(import.meta.dir, "../../../node_modules/.bin/codex");
    const cwd = process.cwd();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "owned-cli-")));
    const home = join(root, "codex-home"), workspace = join(root, "project");
    mkdirSync(home); mkdirSync(workspace);
    const output = join(root, "outside.txt");
    let calls = 0;
    const mock = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        if (!new URL(req.url).pathname.endsWith("/responses")) return Response.json({ data: [] });
        const id = "resp_" + (++calls);
        const item = calls === 2
          ? { type: "function_call", id: "fc_fixture", name: "exec_command", call_id: "copy",
              arguments: JSON.stringify({ cmd: "printf fixture > ../outside.txt" }) }
          : { type: "message", role: "assistant", id: "msg_" + id,
              content: [{ type: "output_text", text: "done", annotations: [] }] };
        const events = [
          { type: "response.created", response: { id, status: "in_progress" } },
          { type: "response.output_item.added", output_index: 0, item },
          ...(!item.name ? [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "done" }] : []),
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id, status: "completed", output: [item],
            usage: { input_tokens: 14, output_tokens: 10, total_tokens: 24 } } },
        ];
        return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
          { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    try {
      process.chdir(workspace);
      installBrowserUseSkill(workspace);
      const config = join(home, "config.toml");
      writeFileSync(config, `model = "gpt-5"
model_provider = "fixture"
approval_policy = "on-request"
sandbox_mode = "read-only"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${mock.port}/v1"
wire_api = "responses"
requires_openai_auth = false
[projects.${JSON.stringify(workspace)}]
trust_level = "trusted"
`);
      let threadId: string | undefined;
      for (const phase of ["create", "enable", "revoke"]) {
        const session = await openCodexAppServerRuntime({
          nodeDir: root, codexHome: home, binary: bin, threadId,
          startGate: { env: { ANET_START_MEM_GATE: "0" } },
          ...(phase === "create" ? { approvalPolicy: "on-request", sandboxMode: "read-only" }
            : { dangerouslySkipPermissions: phase === "enable" }),
        });
        try {
          if (threadId) expect(session.threadId).toBe(threadId);
          threadId = session.threadId;
          if (phase === "revoke") {
            const effective = await session.client.request<any>("thread/resume", { threadId });
            expect(effective.approvalPolicy).toBe("on-request");
            expect(effective.sandbox.type).toBe("readOnly");
            break;
          }
          const skills = await session.client.request<any>("skills/list", { cwds: [workspace], forceReload: true });
          expect(skills.data[0].skills.some((skill: any) => skill.name === "browser-use")).toBe(true);
          expect(skills.data[0].errors).toHaveLength(0);
          const reply = once(session.bridge, "task_reply", { signal: AbortSignal.timeout(12_000) });
          await session.bridge.startTaskTurn({ taskId: phase, text: "run fixture" });
          expect((await reply)[0].text).toBe("done");
          if (phase === "enable") expect(readFileSync(output, "utf8")).toBe("fixture");
          if (phase === "create" && process.platform === "darwin" && !process.env.ANET_TEST_CODEX_BIN) {
            // The pinned npm CLI uses a JS wrapper. Abruptly losing only
            // that wrapper must still release the native writer on macOS.
            const records = readManagedChildren(root);
            expect(records).toHaveLength(2);
            expect(records.some(r => r.pid !== session.proc?.pid)).toBe(true);
            const exited = once(session.proc!, "exit");
            session.proc!.kill("SIGKILL");
            await exited;
          }
        } finally {
          void session.client.close();
          await terminateOwnedCodexChild(session.proc, 800);
        }
        expect(readManagedChildren(root)).toHaveLength(0);
      }
      expect(readFileSync(config, "utf8")).not.toContain("danger-full-access");
    } finally {
      process.chdir(cwd);
      mock.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});
