// #5891 — clone_node runtime resolution:
//   1. snapshot.runtime (explicit live config_snapshot)
//   2. succeeded node_create_requests.runtime (when consistent with reported label)
//   3. unambiguous label alias only (never guess ambiguous labels like claude-sdk / grok-sdk)
// Cross-family mismatches (e.g. createRow=claude vs node.runtime=codex) are refused.
import { describe, expect, test } from "bun:test";
import { decideClone, factsFromRows, ValidationError } from "./clone-node.js";

const DAEMON = "node_daemon_rt_matrix";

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

    test(`${c.label}: without snapshot + with succeeded createRow → uses createRow.runtime (${c.createRuntime})`, () => {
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

      test(`${c.label}: adopted node (no succeeded createRow) without snapshot → normalizes unambiguous alias to ${c.unambiguousTarget}`, () => {
        const r = decideFor({ nodeRuntime: c.label, hasSucceededCreateRow: false, snapRuntime: null });
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.runtime).toBe(c.unambiguousTarget);
      });
    } else {
      test(`${c.label}: without snapshot + without createRow → refused as ambiguous with actionable hint (never guessed)`, () => {
        const r = decideFor({ nodeRuntime: c.label, createRuntime: null, snapRuntime: null });
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error).toBe("source_runtime_ambiguous");
          expect(r.detail?.reported_runtime).toBe(c.label);
          expect(Array.isArray(r.detail?.candidates)).toBe(true);
          expect((r.detail?.candidates as string[]).length).toBeGreaterThanOrEqual(2);
          expect(typeof r.detail?.hint).toBe("string");
          expect((r.detail?.hint as string).length).toBeGreaterThan(10);
        }
      });

      test(`${c.label}: adopted node (no succeeded createRow) without snapshot → refused as ambiguous (never guessed)`, () => {
        const r = decideFor({ nodeRuntime: c.label, hasSucceededCreateRow: false, snapRuntime: null });
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error).toBe("source_runtime_ambiguous");
          expect(r.detail?.reported_runtime).toBe(c.label);
          expect(typeof r.detail?.hint).toBe("string");
        }
      });
    }
  }

  test("grok-sdk with succeeded createRow=grok-build-cli resolves to grok-build-cli (proving createRow disambiguates acp vs cli)", () => {
    const r = decideFor({ nodeRuntime: "grok-sdk", createRuntime: "grok-build-cli", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("grok-build-cli");
  });

  test("claude-sdk with succeeded createRow=claude-code-cli resolves to claude-code-cli (proving createRow disambiguates sdk vs cli)", () => {
    const r = decideFor({ nodeRuntime: "claude-sdk", createRuntime: "claude-code-cli", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("claude-code-cli");
  });

  test("snapshot.runtime takes precedence over succeeded createRow.runtime", () => {
    const r = decideFor({ nodeRuntime: "claude-sdk", createRuntime: "claude-code-cli", hasSucceededCreateRow: true, snapRuntime: "claude-agent-sdk" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("claude-agent-sdk");
  });

  test("ambiguous label inside snapshot.runtime without createRow is still refused as ambiguous", () => {
    const r = decideFor({ nodeRuntime: "grok-sdk", createRuntime: null, snapRuntime: "grok-sdk" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("source_runtime_ambiguous");
  });
});

describe("clone_node runtime resolution — cross-family mismatch refusal", () => {
  const mismatches: Array<[string, string]> = [
    ["claude-agent-sdk", "codex-sdk"],
    ["claude-agent-sdk", "codex-app-server-sdk"],
    ["codex-app-server", "claude-sdk"],
    ["grok-build-acp", "opencode-sdk"],
    ["opencode-cli", "antigravity-sdk"],
    ["claude-agent-sdk", "grok-build-cli-sdk"],
    ["claude-agent-sdk", "tmwork-opencode-plugin"],
    ["claude-agent-sdk", "claude-code"],
    ["claude-agent-sdk", "dsh"],
    ["grok-build-acp", "grok-build-cli-sdk"],
    ["codex-sdk", "codex-app-server-sdk"],
  ];

  for (const [created, reported] of mismatches) {
    test(`refuses mismatch createRow=${created} vs reported=${reported} (never silently falls back to old createRow)`, () => {
      const r = decideFor({ nodeRuntime: reported, createRuntime: created, hasSucceededCreateRow: true, snapRuntime: null });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe("source_runtime_mismatch");
        expect(r.detail?.created_runtime).toBe(created);
        expect(r.detail?.reported_runtime).toBe(reported);
        expect(typeof r.detail?.hint).toBe("string");
      }
    });
  }

  test("null reported label with succeeded createRow uses createRow.runtime (no false mismatch before first heartbeat)", () => {
    const r = decideFor({ nodeRuntime: null, createRuntime: "claude-agent-sdk", hasSucceededCreateRow: true, snapRuntime: null });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.runtime).toBe("claude-agent-sdk");
  });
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
  }

  test("null runtime without createRow/snapshot returns source_runtime_unknown", () => {
    const r = decideFor({ nodeRuntime: null, createRuntime: null, snapRuntime: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("source_runtime_unknown");
  });
});
