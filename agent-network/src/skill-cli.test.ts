import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  installHubSkillFromCli,
  listHubSkills,
  parseSkillFrontmatter,
  parseSkillInstallArgs,
  parseSkillListArgs,
  parseSkillSubmitArgs,
  parseSkillUninstallArgs,
  prepareSkillSubmission,
  submitSkillToHub,
  uninstallHubSkillFromCli,
} from "./skill-cli";
import { readManagedSkillMarker, sha256Hex, teamSkillsDir } from "./node-skills";

async function tmp(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

describe("anet skill CLI helpers (#5991)", () => {
  test("parseSkillFrontmatter parses slug, name, version, and multiline description", () => {
    const content = [
      "---",
      "slug: code-review",
      'name: "Code Review"',
      "version: 1.2.3",
      "description: >",
      "  Review PRs thoroughly",
      "  with checklist.",
      "---",
      "# Body",
    ].join("\n");
    expect(parseSkillFrontmatter(content)).toEqual({
      slug: "code-review",
      name: "Code Review",
      version: "1.2.3",
      description: "Review PRs thoroughly with checklist.",
    });
  });

  test("argument parsers validate flags and strict slug rules", () => {
    expect(parseSkillListArgs(["--json", "--query", "lint"])).toMatchObject({ json: true, query: "lint" });
    expect(parseSkillListArgs(["--bogus"]).error).toContain("Unknown option");

    expect(parseSkillInstallArgs(["my-skill", "--version", "2.0.0", "--runtime", "antigravity-acp", "--json"])).toEqual({
      slug: "my-skill",
      version: "2.0.0",
      runtime: "antigravity-acp",
      json: true,
    });
    expect(parseSkillInstallArgs(["bad_slug"]).error).toContain("Invalid skill slug");
    expect(parseSkillInstallArgs(["bad.slug"]).error).toContain("Invalid skill slug");

    expect(parseSkillUninstallArgs(["my-skill", "--json"])).toEqual({ slug: "my-skill", json: true });
    expect(parseSkillUninstallArgs(["../oops"]).error).toContain("Invalid skill slug");

    expect(
      parseSkillSubmitArgs(["./SKILL.md", "--slug", "my-skill", "--name", "My Skill", "--version", "1.0.1", "--json"]),
    ).toEqual({
      filePath: "./SKILL.md",
      slug: "my-skill",
      name: "My Skill",
      version: "1.0.1",
      json: true,
    });
    expect(parseSkillSubmitArgs([]).error).toContain("Usage:");
  });

  test("listHubSkills, installHubSkillFromCli, and uninstallHubSkillFromCli work end-to-end", async () => {
    const work = await tmp("scli-w-");
    const home = await tmp("scli-h-");
    const ctx = { workDir: work, home };
    await fs.mkdir(path.join(home, ".agents"), { recursive: true });
    await fs.mkdir(path.join(home, ".gemini"), { recursive: true });

    const bodyV1 = "---\nname: Demo\ndescription: v1\n---\n# v1\n";
    const bodyV2 = "---\nname: Demo\ndescription: v2\n---\n# v2\n";
    const skills = [
      {
        skill_id: "sk_v1",
        slug: "demo-skill",
        name: "Demo",
        version: "1.0.0",
        status: "published",
        updated_at: "2026-12-01T00:00:00Z",
      },
      {
        skill_id: "sk_v2",
        slug: "demo-skill",
        name: "Demo",
        version: "2.0.0",
        status: "published",
        updated_at: "2026-12-05T00:00:00Z",
      },
    ];
    const details: Record<string, { content: string; content_hash: string }> = {
      sk_v1: { content: bodyV1, content_hash: sha256Hex(bodyV1) },
      sk_v2: { content: bodyV2, content_hash: sha256Hex(bodyV2) },
    };

    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/skills") {
        return new Response(JSON.stringify({ ok: true, skills }), { status: 200 });
      }
      if (url.pathname.startsWith("/api/skills/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/skills/".length));
        const d = details[id];
        if (!d) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        const meta = skills.find((s) => s.skill_id === id)!;
        return new Response(JSON.stringify({ ok: true, skill: { ...meta, ...d } }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;

    const client = { hubUrl: "https://hub.example.test", token: "utok_user", fetchImpl: fetchMock };
    const listed = await listHubSkills(client, { networkId: "net_1" });
    expect(listed.ok).toBe(true);
    expect(listed.body?.skills.length).toBe(2);

    // Install latest (v2) with auto-detected ~/.agents & ~/.gemini
    const inst = await installHubSkillFromCli(client, { networkId: "net_1", slug: "demo-skill", ctx });
    expect(inst.version).toBe("2.0.0");
    expect(inst.linked_dirs).toEqual(["~/.agents/skills", "~/.gemini/skills"]);
    expect(inst.runtime_skill_scope).toBe("host_shared");
    expect(inst.shared_runtime).toBe("agy");
    expect(await fs.readFile(path.join(teamSkillsDir(ctx), "demo-skill", "SKILL.md"), "utf8")).toBe(bodyV2);

    // Install for codex with dedicated CODEX_HOME reports node_isolated
    const isolatedCodex = path.join(home, "isolated-codex");
    const instIso = await installHubSkillFromCli(client, {
      networkId: "net_1",
      slug: "demo-skill",
      version: "2.0.0",
      runtime: "codex",
      ctx: { workDir: work, home, codexHome: isolatedCodex },
    });
    expect(instIso.runtime_skill_scope).toBe("node_isolated");
    expect(instIso.shared_runtime).toBeNull();

    // Install pinned --version 1.0.0
    const instV1 = await installHubSkillFromCli(client, {
      networkId: "net_1",
      slug: "demo-skill",
      version: "1.0.0",
      ctx,
    });
    expect(instV1.version).toBe("1.0.0");
    expect(instV1.action).toBe("updated");
    expect((await readManagedSkillMarker(path.join(teamSkillsDir(ctx), "demo-skill")))?.version).toBe("1.0.0");

    // Uninstall removes managed dir and all runtime links
    const un = await uninstallHubSkillFromCli({ slug: "demo-skill", ctx });
    expect(un.removed).toBe(true);
    expect(un.unlinked_dirs).toEqual(["~/.agents/skills", "~/.gemini/skills"]);
  });

  test("submitSkillToHub auto-parses frontmatter, rejects symlinks, and posts to /api/skills", async () => {
    const dir = await tmp("scli-sub-");
    const skillDir = path.join(dir, "inferred-slug");
    await fs.mkdir(skillDir, { recursive: true });
    const file = path.join(skillDir, "SKILL.md");
    const body = "---\nname: Auto Skill\nversion: 1.3.0\ndescription: Auto parsed\n---\n# Hello\n";
    await fs.writeFile(file, body, "utf8");

    // Inferred slug from parent directory when omitted in frontmatter & flags
    const prep = await prepareSkillSubmission({ filePath: file });
    expect(prep).toMatchObject({
      slug: "inferred-slug",
      name: "Auto Skill",
      version: "1.3.0",
      description: "Auto parsed",
      content_hash: sha256Hex(body),
    });

    // Rejects symlink input file
    const sym = path.join(dir, "link.md");
    await fs.symlink(file, sym);
    await expect(prepareSkillSubmission({ filePath: sym })).rejects.toThrow("Refusing to submit symlink");

    // POST to /api/skills with CLI overrides
    let postedBody: any = null;
    const client = {
      hubUrl: "https://hub.example.test",
      token: "utok_user",
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        postedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({
            ok: true,
            skill: {
              skill_id: "sk_new",
              slug: postedBody.slug,
              name: postedBody.name,
              version: postedBody.version,
              status: "pending",
              content_hash: sha256Hex(body),
            },
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    };
    const sub = await submitSkillToHub(client, {
      networkId: "net_1",
      filePath: file,
      slug: "custom-slug",
      version: "2.0.0",
    });
    expect(sub).toMatchObject({ ok: true, skill_id: "sk_new", slug: "custom-slug", version: "2.0.0", status: "pending" });
    expect(postedBody).toMatchObject({
      network_id: "net_1",
      slug: "custom-slug",
      name: "Auto Skill",
      version: "2.0.0",
      description: "Auto parsed",
      content: body,
    });
  });

  test("submitSkillToHub surfaces Hub 422 skill_secret_detected together with message line hint", async () => {
    const dir = await tmp("scli-sec-");
    const file = path.join(dir, "SKILL.md");
    await fs.writeFile(file, "---\nslug: secret-check\nname: Secret Check\n---\nline 1\n", "utf8");
    const client = {
      hubUrl: "https://hub.example.test",
      token: "utok_user",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: "skill_secret_detected",
            message: "第 5 行检测到疑似高熵密钥或凭据（已拦截提交，不回显原文）",
          }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch,
    };
    await expect(
      submitSkillToHub(client, { networkId: "net_1", filePath: file }),
    ).rejects.toThrow("skill_secret_detected: 第 5 行检测到疑似高熵密钥或凭据（已拦截提交，不回显原文）");
  });
});
