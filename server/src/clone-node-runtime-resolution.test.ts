// #5891 — clone_node runtime resolution:
//   1. snapshot.runtime (explicit live config_snapshot)
//   2. unambiguous live label (canonical runtime or 1-to-1 alias) — never newly refuses cases main accepts
//   3. ambiguous live label (claude-sdk / grok-sdk) → consult succeeded createRow:
//      same family → use createRow.runtime; different family or no createRow → refuse with human hint
import { describe, expect, test } from "bun:test";
import { decideClone, factsFromRows, ValidationError } from "./clone-node.js";
import { RUNTIMES } from "./create-node-validate.js";

const DAEMON = "node_daemon_rt_matrix";
const EXPECTED_AMBIGUOUS_HINT =
  "这个节点不是通过本机管理进程建的，暂时不能 Fork。请在同一台机器用 App 新建一个节点，再把需要的内容交接过去。";
const EXPECTED_MISMATCH_HINT =
  "节点类型和建立时的记录不一致，请在 App 里确认它的类型后重新建一个";

function createRowFor(runtime: string) {
  return {
    daemon_node_id: DAEMON,
    runtime,
    model: "test-model",
    flags_json: "{}",
    child_name: "src-node",
  };
}

function decideFor(input: {
  nodeRuntime: string | null;
  createRuntime?: string | null;
  hasSucceededCreateRow?: boolean;
  snapRuntime?: string | null;
}) {
  const createRow = input.createRuntime !== undefined && input.createRuntime !== null
    ? createRowFor(input.createRuntime)
    : input.hasSucceededCreateRow === false
      ? { daemon_node_id: DAEMON, runtime: input.nodeRuntime || "", model: null, flags_json: "{}", child_name: "src-node" }
      : null;
  const facts = factsFromRows({
    node: {
      node_id: "node_src_rt",
      alias: "src-node",
      runtime: input.nodeRuntime,
      model: "test-model",
      channels: null,
      config_snapshot: input.snapRuntime !== undefined && input.snapRuntime !== null
        ? JSON.stringify({ runtime: input.snapRuntime })
        : JSON.stringify({ role: null }),
    },
    createRow,
    ...(input.hasSucceededCreateRow !== undefined ? { hasSucceededCreateRow: input.hasSucceededCreateRow } : {}),
    existingNames: [],
    inflightNames: [],
  });
  return decideClone(
    { ...facts, owningDaemonId: facts.owningDaemonId ?? DAEMON },
    {
      newName: "dst-node",
      copySession: false,
      copySecrets: false,
      workdirPolicy: "new_empty",
      requestedDaemonId: null,
    },
  );
}

describe("clone_node runtime resolution matrix (label × createRow × snapshot)", () => {
  const cases: Array<{
    label: string;
    createRuntime: string;
    snapRuntime: string;
    unambiguousTarget: string | null;
  }> = [
    { label: "claude-sdk", createRuntime: "claude-agent-sdk", snapRuntime: "claude-agent-sdk", unambiguousTarget: null },
    { label: "codex-app-server-sdk", createRuntime: "codex-app-server", snapRuntime: "codex-app-server", unambiguousTarget: "codex-app-server" },
    { label: "grok-sdk", createRuntime: "grok-build-acp", snapRuntime: "grok-build-acp", unambiguousTarget: null },
    { label: "grok-build-cli-sdk", createRuntime: "grok-build-cli", snapRuntime: "grok-build-cli", unambiguousTarget: "grok-build-cli" },
    { label: "opencode-sdk", createRuntime: "opencode-cli", snapRuntime: "opencode-cli", unambiguousTarget: "opencode-cli" },
    { label: "antigravity-sdk", createRuntime: "antigravity-acp", snapRuntime: "antigravity-acp", unambiguousTarget: "antigravity-acp" },
  ];

  for (const c of cases) {
    test(`${c.label}: with snapshot + with createRow → uses snapshot.runtime (${c.snapRuntime})`, () => {
      const r = decideFor({ nodeRuntime: c.label, createRuntime: c.createRuntime, snapRuntime: c.snapRuntime });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.runtime).toBe(c.snapRuntime);
    });

    test(`${c.label}: with snapshot + without createRow → uses snapshot.runtime (${c.snapRuntime})`, () => {
      const r = decideFor({ nodeRuntime: c.label, createRuntime: null, snapRuntime: c.snapRuntime });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.runtime).toBe(c.snapRuntime);
    });

    test(`${c.label}: without snapshot + with succeeded createRow → resolves to ${c.createRuntime}`, () => {
      const r = decideFor({ nodeRuntime: c.label, createRuntime: c.createRuntime, hasSucceededCreateRow: true, snapRuntime: null });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.runtime).toBe(c.createRuntime);
    });

    if (c.unambiguousTarget) {
      test(`${c.label}: without snapshot + without createRow → normalizes unambiguous alias to ${c.unambiguousTarget}`, () => {
        const r = decideFor({ nodeRuntime: c.label, createRuntime: null, snapRuntime: null });
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.runtime).toBe(c.unambiguousTarget);
      });
    } else {
      test(`${c.label}: without snapshot + without createRow → refused as ambiguous with human hint`, () => {
        const r = decideFor({ nodeRuntime: c.label, createRuntime: null, snapRuntime: null });
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error).toBe("source_runtime_ambiguous");
          expect(r.detail?.reported_runtime).toBe(c.label);
          expect(Array.isArray(r.detail?.candidates)).toBe(true);
          expect((r.detail?.candidates as string[]).length).toBeGreaterThanOrEqual(2);
          expect(r.detail?.hint).toBe(EXPECTED_AMBIGUOUS_HINT);
          expect(String(r.detail?.hint)).not.toContain("config_snapshot");
          expect(String(r.detail?.hint)).not.toContain("Hub 拒绝猜测");
        }
      });
    }
  }

  test("grok-sdk with succeeded createRow=grok-build-cli resolves to grok-build-cli (createRow disambiguates acp vs cli)", () => {
    const r = decideFor({ nodeRuntime: "grok-sdk", createRuntime: "grok-build-cli", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("grok-build-cli");
  });

  test("claude-sdk with succeeded createRow=claude-code-cli resolves to claude-code-cli (createRow disambiguates sdk vs cli)", () => {
    const r = decideFor({ nodeRuntime: "claude-sdk", createRuntime: "claude-code-cli", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("claude-code-cli");
  });

  test("snapshot.runtime takes precedence over succeeded createRow.runtime", () => {
    const r = decideFor({ nodeRuntime: "claude-sdk", createRuntime: "claude-code-cli", hasSucceededCreateRow: true, snapRuntime: "claude-agent-sdk" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("claude-agent-sdk");
  });

  test("ambiguous label inside snapshot.runtime without createRow is refused as ambiguous", () => {
    const r = decideFor({ nodeRuntime: "grok-sdk", createRuntime: null, snapRuntime: "grok-sdk" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe("source_runtime_ambiguous");
      expect(r.detail?.hint).toBe(EXPECTED_AMBIGUOUS_HINT);
    }
  });
});

describe("clone_node runtime resolution — unambiguous live label beats stale createRow (no new refusals vs main)", () => {
  test("createRow=codex-sdk + label=opencode-sdk succeeds as opencode-cli (matches main baseline)", () => {
    // On main, factsFromRows read node.runtime ("opencode-sdk") before createRow.runtime ("codex-sdk")
    // and normalized it to "opencode-cli". This branch must preserve that exact outcome.
    const r = decideFor({ nodeRuntime: "opencode-sdk", createRuntime: "codex-sdk", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("opencode-cli");
  });

  test("createRow=codex-sdk + label=codex-app-server-sdk succeeds as codex-app-server", () => {
    const r = decideFor({ nodeRuntime: "codex-app-server-sdk", createRuntime: "codex-sdk", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("codex-app-server");
  });

  test("createRow=grok-build-acp + label=grok-build-cli-sdk succeeds as grok-build-cli", () => {
    const r = decideFor({ nodeRuntime: "grok-build-cli-sdk", createRuntime: "grok-build-acp", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("grok-build-cli");
  });

  test("createRow=claude-agent-sdk + canonical label=codex-sdk succeeds as codex-sdk (matches main baseline)", () => {
    const r = decideFor({ nodeRuntime: "codex-sdk", createRuntime: "claude-agent-sdk", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("codex-sdk");
  });

  test("null reported label with succeeded createRow uses createRow.runtime", () => {
    const r = decideFor({ nodeRuntime: null, createRuntime: "claude-agent-sdk", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("claude-agent-sdk");
  });
});

describe("clone_node runtime resolution — ambiguous label + cross-family createRow still refused", () => {
  const crossFamilyAmbiguous: Array<[string, string]> = [
    ["codex-sdk", "claude-sdk"],
    ["codex-app-server", "claude-sdk"],
    ["opencode-cli", "claude-sdk"],
    ["claude-agent-sdk", "grok-sdk"],
    ["codex-sdk", "grok-sdk"],
    ["opencode-cli", "grok-sdk"],
  ];

  for (const [created, reported] of crossFamilyAmbiguous) {
    test(`refuses ambiguous reported=${reported} vs cross-family createRow=${created}`, () => {
      const r = decideFor({ nodeRuntime: reported, createRuntime: created, hasSucceededCreateRow: true, snapRuntime: null });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe("source_runtime_mismatch");
        expect(r.detail?.created_runtime).toBe(created);
        expect(r.detail?.reported_runtime).toBe(reported);
        expect(Array.isArray(r.detail?.candidates)).toBe(true);
        expect(r.detail?.hint).toBe(EXPECTED_MISMATCH_HINT);
        expect(String(r.detail?.hint)).not.toContain("config_snapshot");
        expect(String(r.detail?.hint)).not.toContain("Hub 拒绝猜测");
      }
    });
  }
});

describe("clone_node runtime resolution — adopted (hasSucceededCreateRow=false) × every label parity vs main", () => {
  // Cell-by-cell baseline comparison against main (dedd1e4e):
  // Every cell where main succeeded MUST succeed with the identical runtime here.
  const adoptedMatrix: Array<{
    label: string | null;
    mainOutcome: { ok: true; runtime: string } | { ok: false; kind: "runtime_invalid" | "source_runtime_unknown" };
    expectedOutcome:
      | { ok: true; runtime: string }
      | { ok: false; kind: "source_runtime_ambiguous" | "runtime_invalid" | "source_runtime_unknown" };
  }> = [
    ...RUNTIMES.map((rt) => ({
      label: rt,
      mainOutcome: { ok: true as const, runtime: rt },
      expectedOutcome: { ok: true as const, runtime: rt },
    })),
    { label: "opencode-sdk", mainOutcome: { ok: true, runtime: "opencode-cli" }, expectedOutcome: { ok: true, runtime: "opencode-cli" } },
    { label: "opencode", mainOutcome: { ok: true, runtime: "opencode-cli" }, expectedOutcome: { ok: true, runtime: "opencode-cli" } },
    { label: "antigravity-sdk", mainOutcome: { ok: true, runtime: "antigravity-acp" }, expectedOutcome: { ok: true, runtime: "antigravity-acp" } },
    { label: "antigravity", mainOutcome: { ok: true, runtime: "antigravity-acp" }, expectedOutcome: { ok: true, runtime: "antigravity-acp" } },
    { label: "antigravity-cli", mainOutcome: { ok: true, runtime: "antigravity-acp" }, expectedOutcome: { ok: true, runtime: "antigravity-acp" } },
    { label: "agy", mainOutcome: { ok: true, runtime: "antigravity-acp" }, expectedOutcome: { ok: true, runtime: "antigravity-acp" } },
    { label: "codex-app-server-sdk", mainOutcome: { ok: false, kind: "runtime_invalid" }, expectedOutcome: { ok: true, runtime: "codex-app-server" } },
    { label: "grok-build-cli-sdk", mainOutcome: { ok: false, kind: "runtime_invalid" }, expectedOutcome: { ok: true, runtime: "grok-build-cli" } },
    { label: "claude-sdk", mainOutcome: { ok: false, kind: "runtime_invalid" }, expectedOutcome: { ok: false, kind: "source_runtime_ambiguous" } },
    { label: "grok-sdk", mainOutcome: { ok: false, kind: "runtime_invalid" }, expectedOutcome: { ok: false, kind: "source_runtime_ambiguous" } },
    { label: "tmwork-opencode-plugin", mainOutcome: { ok: false, kind: "runtime_invalid" }, expectedOutcome: { ok: false, kind: "runtime_invalid" } },
    { label: "claude-code", mainOutcome: { ok: false, kind: "runtime_invalid" }, expectedOutcome: { ok: false, kind: "runtime_invalid" } },
    { label: "dsh", mainOutcome: { ok: false, kind: "runtime_invalid" }, expectedOutcome: { ok: false, kind: "runtime_invalid" } },
    { label: null, mainOutcome: { ok: false, kind: "source_runtime_unknown" }, expectedOutcome: { ok: false, kind: "source_runtime_unknown" } },
  ];

  for (const row of adoptedMatrix) {
    test(`adopted label=${String(row.label)}: preserves main success (${row.mainOutcome.ok ? row.mainOutcome.runtime : row.mainOutcome.kind}) → ${row.expectedOutcome.ok ? row.expectedOutcome.runtime : row.expectedOutcome.kind}`, () => {
      if (row.mainOutcome.ok) {
        expect(row.expectedOutcome.ok).toBe(true);
        if (row.expectedOutcome.ok) expect(row.expectedOutcome.runtime).toBe(row.mainOutcome.runtime);
      }
      if (!row.expectedOutcome.ok && row.expectedOutcome.kind === "runtime_invalid") {
        expect(() => decideFor({ nodeRuntime: row.label, hasSucceededCreateRow: false, snapRuntime: null })).toThrow(ValidationError);
        try {
          decideFor({ nodeRuntime: row.label, hasSucceededCreateRow: false, snapRuntime: null });
        } catch (e: any) {
          expect(e).toBeInstanceOf(ValidationError);
          expect(e.code).toBe("runtime_invalid");
        }
        return;
      }
      const r = decideFor({ nodeRuntime: row.label, hasSucceededCreateRow: false, snapRuntime: null });
      if (row.expectedOutcome.ok) {
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.runtime).toBe(row.expectedOutcome.runtime);
      } else {
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error).toBe(row.expectedOutcome.kind);
          if (row.expectedOutcome.kind === "source_runtime_ambiguous") {
            expect(r.detail?.hint).toBe(EXPECTED_AMBIGUOUS_HINT);
          }
        }
      }
    });
  }
});

describe("clone_node runtime resolution — unsupported labels still refused as before", () => {
  for (const bad of ["tmwork-opencode-plugin", "claude-code", "dsh"]) {
    test(`unsupported label "${bad}" without createRow/snapshot throws ValidationError(runtime_invalid)`, () => {
      expect(() => decideFor({ nodeRuntime: bad, createRuntime: null, snapRuntime: null })).toThrow(ValidationError);
      try {
        decideFor({ nodeRuntime: bad, createRuntime: null, snapRuntime: null });
      } catch (e: any) {
        expect(e).toBeInstanceOf(ValidationError);
        expect(e.code).toBe("runtime_invalid");
      }
    });

    test(`unsupported label "${bad}" even with stale createRow still throws ValidationError(runtime_invalid) (never silently uses old createRow)`, () => {
      expect(() => decideFor({ nodeRuntime: bad, createRuntime: "claude-agent-sdk", hasSucceededCreateRow: true, snapRuntime: null })).toThrow(ValidationError);
      try {
        decideFor({ nodeRuntime: bad, createRuntime: "claude-agent-sdk", hasSucceededCreateRow: true, snapRuntime: null });
      } catch (e: any) {
        expect(e).toBeInstanceOf(ValidationError);
        expect(e.code).toBe("runtime_invalid");
      }
    });
  }

  test("null runtime without createRow/snapshot returns source_runtime_unknown", () => {
    const r = decideFor({ nodeRuntime: null, createRuntime: null, snapRuntime: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("source_runtime_unknown");
  });
});
