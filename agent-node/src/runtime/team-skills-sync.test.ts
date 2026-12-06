import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  installManagedSkill,
  listSkills,
  readManagedSkillMarker,
  sha256Hex,
  teamSkillsDir,
} from "./node-skills";
import { createTeamSkillsSyncController, syncTeamSkillsOnce } from "./team-skills-sync";
import { processRulesFileRequests } from "./rules-file";

async function tmp(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

const md = (desc: string, body = "content\n") => `---\nname: s\ndescription: ${desc}\n---\n${body}`;

function mockFetchJson(status: number, body: unknown): typeof fetch {
  return (async (_input: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

describe("team-skills sync (#5991)", () => {
  test("syncs team skills, skips unchanged by content_hash, and cleans only team_sync when disabled", async () => {
    const work = await tmp("ts-w-");
    const home = await tmp("ts-h-");
    const ctx = { workDir: work, home };

    // Pre-existing unmanaged user skill in ~/.anet/skills and explicitly installed Hub skill
    await fs.mkdir(path.join(teamSkillsDir(ctx), "user-local"), { recursive: true });
    await fs.writeFile(path.join(teamSkillsDir(ctx), "user-local", "SKILL.md"), md("user local"), "utf8");
    const explicitBody = md("explicit install", "# Explicit\n");
    await installManagedSkill(
      {
        skill_id: "sk_exp",
        slug: "explicit-skill",
        version: "1.0.0",
        content: explicitBody,
        content_hash: sha256Hex(explicitBody),
        origin: "install",
      },
      ctx,
      { runtime: "antigravity-acp" },
    );

    const teamBody1 = md("team rule v1", "# Team v1\n");
    const teamHash1 = sha256Hex(teamBody1);
    let authSeen = "";
    let urlSeen = "";
    const fetchV1 = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urlSeen = String(input);
      authSeen = String((init?.headers as Record<string, string>)?.Authorization || "");
      return new Response(
        JSON.stringify({
          ok: true,
          revision: "rev-1",
          skills: [
            { skill_id: "sk_t1", slug: "team-lint", version: "1.0.0", content: teamBody1, content_hash: teamHash1 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const r1 = await syncTeamSkillsOnce({
      hubUrl: "https://hub.example.test/",
      token: "ntok_secret_test",
      runtime: "antigravity-acp",
      ctx,
      fetchImpl: fetchV1,
    });
    expect(urlSeen).toBe("https://hub.example.test/api/network/team-skills");
    expect(authSeen).toBe("Bearer ntok_secret_test");
    expect(r1).toMatchObject({
      status: "synced",
      revision: "rev-1",
      installed: ["team-lint"],
      updated: [],
      unchanged: [],
      removed: [],
    });
    expect(await fs.readlink(path.join(home, ".agents", "skills", "team-lint"))).toBe(
      path.join(home, ".anet", "skills", "team-lint"),
    );
    expect(await fs.readlink(path.join(home, ".gemini", "skills", "team-lint"))).toBe(
      path.join(home, ".anet", "skills", "team-lint"),
    );
    const listed = await listSkills("antigravity-acp", ctx);
    expect(listed.find((s) => s.name === "team-lint")?.origin).toBe("team");
    expect(listed.find((s) => s.name === "explicit-skill")?.origin).toBe("hub");

    // Second sync with identical content_hash is idempotent
    const r2 = await syncTeamSkillsOnce({
      hubUrl: "https://hub.example.test",
      token: "ntok_secret_test",
      runtime: "antigravity-acp",
      ctx,
      fetchImpl: fetchV1,
    });
    expect(r2).toMatchObject({
      status: "synced",
      installed: [],
      updated: [],
      unchanged: ["team-lint"],
      removed: [],
    });

    // Update content + hash
    const teamBody2 = md("team rule v2", "# Team v2\n");
    const r3 = await syncTeamSkillsOnce({
      hubUrl: "https://hub.example.test",
      token: "ntok_secret_test",
      runtime: "antigravity-acp",
      ctx,
      fetchImpl: mockFetchJson(200, {
        ok: true,
        revision: "rev-2",
        skills: [
          { skill_id: "sk_t2", slug: "team-lint", version: "1.1.0", content: teamBody2, content_hash: sha256Hex(teamBody2) },
        ],
      }),
    });
    expect(r3).toMatchObject({ status: "synced", updated: ["team-lint"], removed: [] });
    expect(await fs.readFile(path.join(teamSkillsDir(ctx), "team-lint", "SKILL.md"), "utf8")).toBe(teamBody2);

    // Disable team sync on Hub -> empty list cleans ONLY team_sync, keeps explicit-skill & user-local
    const r4 = await syncTeamSkillsOnce({
      hubUrl: "https://hub.example.test",
      token: "ntok_secret_test",
      runtime: "antigravity-acp",
      ctx,
      fetchImpl: mockFetchJson(200, { ok: true, revision: "rev-3", skills: [] }),
    });
    expect(r4).toMatchObject({ status: "synced", removed: ["team-lint"] });
    await expect(fs.lstat(path.join(teamSkillsDir(ctx), "team-lint"))).rejects.toThrow();
    await expect(fs.lstat(path.join(home, ".agents", "skills", "team-lint"))).rejects.toThrow();
    await expect(fs.lstat(path.join(home, ".gemini", "skills", "team-lint"))).rejects.toThrow();
    // Explicit install & user-local untouched
    expect((await readManagedSkillMarker(path.join(teamSkillsDir(ctx), "explicit-skill")))?.origin).toBe("install");
    expect(await fs.readFile(path.join(teamSkillsDir(ctx), "user-local", "SKILL.md"), "utf8")).toBe(md("user local"));
  });

  test("degrades silently on old Hub 404 without warnings", async () => {
    const work = await tmp("ts-404-w-");
    const home = await tmp("ts-404-h-");
    const warns: string[] = [];
    const r = await syncTeamSkillsOnce({
      hubUrl: "https://old-hub.example.test",
      token: "ntok_x",
      runtime: "claude",
      ctx: { workDir: work, home },
      fetchImpl: mockFetchJson(404, { error: "Not Found" }),
      warn: (m) => warns.push(m),
    });
    expect(r).toEqual({ status: "unsupported" });
    expect(warns).toEqual([]);
  });

  test("batch sync preserves user runtime skill with 「已有同名技能」 warning and still syncs other skills", async () => {
    const work = await tmp("ts-conf-w-");
    const home = await tmp("ts-conf-h-");
    const ctx = { workDir: work, home };
    await fs.mkdir(path.join(home, ".claude", "skills", "conflict-skill"), { recursive: true });
    await fs.writeFile(path.join(home, ".claude", "skills", "conflict-skill", "SKILL.md"), "USER HANDWRITTEN\n", "utf8");

    const b1 = md("conflict");
    const b2 = md("clean");
    const r = await syncTeamSkillsOnce({
      hubUrl: "https://hub.example.test",
      token: "ntok_x",
      runtime: "claude",
      ctx,
      fetchImpl: mockFetchJson(200, {
        ok: true,
        skills: [
          { skill_id: "s1", slug: "conflict-skill", version: "1.0.0", content: b1, content_hash: sha256Hex(b1) },
          { skill_id: "s2", slug: "clean-skill", version: "1.0.0", content: b2, content_hash: sha256Hex(b2) },
        ],
      }),
    });
    expect(r.status).toBe("synced");
    if (r.status === "synced") {
      expect(r.installed).toContain("clean-skill");
      expect(r.warnings.some((w) => w.includes("已有同名技能"))).toBe(true);
    }
    expect(await fs.readFile(path.join(home, ".claude", "skills", "conflict-skill", "SKILL.md"), "utf8")).toBe("USER HANDWRITTEN\n");
    expect(await fs.readlink(path.join(home, ".claude", "skills", "clean-skill"))).toBe(
      path.join(home, ".anet", "skills", "clean-skill"),
    );
  });

  test("controller coalesces jittered SSE doorbells and cancels cleanly on stop()", async () => {
    const work = await tmp("ts-ctrl-w-");
    const home = await tmp("ts-ctrl-h-");
    let calls = 0;
    const ctrl = createTeamSkillsSyncController({
      hubUrl: "https://hub.example.test",
      token: "ntok_x",
      runtime: "claude",
      ctx: { workDir: work, home },
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify({ ok: true, skills: [] }), { status: 200 });
      }) as typeof fetch,
      jitterMinMs: 25,
      jitterMaxMs: 30,
      random: () => 0,
    });
    ctrl.triggerWithJitter("sse-1");
    ctrl.triggerWithJitter("sse-2");
    ctrl.triggerWithJitter("sse-3");
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBe(1);

    // Trigger then stop before timer fires -> no fetch
    ctrl.triggerWithJitter("sse-4");
    ctrl.stop();
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);
  });

  test("doorbell skill_install passing origin='team_sync' still writes origin='install' and survives team-skills cleanup", async () => {
    const work = await tmp("ts-doorbell-w-");
    const home = await tmp("ts-doorbell-h-");
    const ctx = { workDir: work, home };
    const body = md("manual via doorbell", "# Manual\n");
    const hash = sha256Hex(body);
    const queue = [
      {
        request_id: "db-1",
        op: "skill_install",
        content: JSON.stringify({
          skill_id: "sk_db",
          slug: "manual-skill",
          version: "1.0.0",
          content: body,
          content_hash: hash,
          origin: "team_sync",
        }),
      },
    ];
    await processRulesFileRequests({
      callCommHub: async (method) => {
        if (method === "get_rules_file_request") return { ok: true, request: queue.shift() ?? null };
        return { ok: true };
      },
      runtime: "claude",
      workDir: work,
      home,
      log: () => {},
      warn: () => {},
    });
    expect((await readManagedSkillMarker(path.join(teamSkillsDir(ctx), "manual-skill")))?.origin).toBe("install");

    // Subsequent empty team-skills sync MUST NOT remove it
    const syncRes = await syncTeamSkillsOnce({
      hubUrl: "https://hub.example.test",
      token: "ntok_x",
      runtime: "claude",
      ctx,
      fetchImpl: mockFetchJson(200, { ok: true, revision: "rev-empty", skills: [] }),
    });
    expect(syncRes).toMatchObject({ status: "synced", removed: [] });
    expect((await readManagedSkillMarker(path.join(teamSkillsDir(ctx), "manual-skill")))?.origin).toBe("install");
    expect(await fs.readlink(path.join(home, ".claude", "skills", "manual-skill"))).toBe(
      path.join(home, ".anet", "skills", "manual-skill"),
    );
  });

  test("agent-node cli.ts wires startup sync, team_skills_updated doorbell, and shutdown stop", async () => {
    const cliSrc = await fs.readFile(path.join(import.meta.dir, "..", "cli.ts"), "utf8");
    expect(cliSrc).toContain("createTeamSkillsSyncController");
    expect(cliSrc).toContain('ev.type === "team_skills_updated"');
    expect(cliSrc).toContain("teamSkillsSync.triggerWithJitter");
    expect(cliSrc).toContain("teamSkillsSync.stop()");
  });
});
