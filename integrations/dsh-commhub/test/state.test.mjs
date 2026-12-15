import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadState, saveState, statePathFor } from "../src/state.mjs";

const fallback = { provider: "provider-a", model: "model-a" };

test("node identity is generated once and survives reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-commhub-state-"));
  try {
    const cfg = { ledgerPath: join(dir, "ledger.json"), projectDir: dir };
    const first = loadState(cfg, fallback);
    assert.match(first.nodeId, /^node_[a-f0-9]{20}$/);
    assert.equal(first.provider, "provider-a");
    assert.equal(first.model, "model-a");
    assert.equal(first.projectDir, dir);
    assert.equal(statePathFor(cfg), join(dir, "state.json"));
    const second = loadState(cfg, fallback);
    assert.equal(second.nodeId, first.nodeId);
    const stored = JSON.parse(readFileSync(first.path, "utf8"));
    assert.equal(stored.nodeId, first.nodeId);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an explicitly configured nodeId is authoritative and persisted", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-commhub-state-"));
  try {
    const cfg = { ledgerPath: join(dir, "ledger.json"), projectDir: dir, nodeId: "node_explicit" };
    const state = loadState(cfg, fallback);
    assert.equal(state.nodeId, "node_explicit");
    state.model = "model-b";
    saveState(state);
    assert.equal(loadState(cfg, fallback).model, "model-b");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a configured nodeId cannot silently replace a different stored identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-commhub-state-"));
  try {
    const cfg = { ledgerPath: join(dir, "ledger.json"), projectDir: dir, nodeId: "node_one" };
    loadState(cfg, fallback);
    assert.throws(() => loadState({ ...cfg, nodeId: "node_two" }, fallback), /does not match stored nodeId/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
