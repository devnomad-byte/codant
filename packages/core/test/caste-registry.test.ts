import { describe, expect, it } from "vitest";

import { BUILTIN_CASTES, canUseTool, getCasteConfig } from "../src/ant/caste.js";
import { AntRegistry, type AntHandle } from "../src/ant/registry.js";

describe("DDD15 N1 CasteConfig (U01)", () => {
  it("defines all five castes with correct configs", () => {
    expect(Object.keys(BUILTIN_CASTES).sort()).toEqual(
      ["nurse", "queen", "scout", "soldier", "worker"].sort(),
    );

    // Queen: no coding tools, max 1, depth 0
    const queen = BUILTIN_CASTES["queen"] as NonNullable<(typeof BUILTIN_CASTES)["queen"]>;
    expect(queen.tools).not.toContain("edit_file");
    expect(queen.maxConcurrency).toBe(1);
    expect(queen.spawnDepth).toBe(0);

    // Scout: read-only tools only
    const scout = BUILTIN_CASTES["scout"] as NonNullable<(typeof BUILTIN_CASTES)["queen"]>;
    expect(scout.tools).toContain("read_file");
    expect(scout.tools).not.toContain("edit_file");
    expect(scout.tools).not.toContain("bash");

    // Worker: has write tools, last-turns fork
    const worker = BUILTIN_CASTES["worker"] as NonNullable<(typeof BUILTIN_CASTES)["queen"]>;
    expect(worker.tools).toContain("edit_file");
    expect(worker.tools).toContain("bash");
    expect(worker.forkMode).toBe("last-turns");

    // Soldier: narrow interface, clean context
    const soldier = BUILTIN_CASTES["soldier"] as NonNullable<(typeof BUILTIN_CASTES)["queen"]>;
    expect(soldier.tools).toEqual(["read_file", "diff_review"]);
    expect(soldier.forkMode).toBe("clean");

    // Nurse: maintenance tools only, can spawn soldier
    const nurse = BUILTIN_CASTES["nurse"] as NonNullable<(typeof BUILTIN_CASTES)["queen"]>;
    expect(nurse.tools).toContain("compact");
    expect(nurse.spawnDepth).toBe(1);
    expect(nurse.spawnPolicy).toBe("proactive");
  });

  it("canUseTool enforces tool exclusivity (§6A.2)", () => {
    // scout cannot edit
    expect(canUseTool("scout", "edit_file")).toBe(false);
    expect(canUseTool("scout", "read_file")).toBe(true);
    // worker can edit
    expect(canUseTool("worker", "edit_file")).toBe(true);
    // soldier cannot bash or edit
    expect(canUseTool("soldier", "bash")).toBe(false);
    expect(canUseTool("soldier", "edit_file")).toBe(false);
    expect(canUseTool("soldier", "read_file")).toBe(true);
    // queen cannot code
    expect(canUseTool("queen", "edit_file")).toBe(false);
    // nurse cannot edit or bash
    expect(canUseTool("nurse", "edit_file")).toBe(false);
    // unknown caste defaults false
    expect(canUseTool("unknown", "read_file")).toBe(false);
  });

  it("getCasteConfig throws for unknown caste", () => {
    expect(() => getCasteConfig("nonexistent")).toThrow("未知蚁种");
  });
});

describe("DDD15 N2 AntRegistry (U02)", () => {
  it("register/unregister lifecycle", () => {
    const registry = new AntRegistry();
    const handle = registry.register("scout");
    expect(handle.caste).toBe("scout");
    expect(handle.status).toBe("pending-init");
    expect(handle.agentPath).toContain("scout-");
    registry.unregister(handle.id);
    expect(registry.get(handle.id)).toBeUndefined();
  });

  it("enforces the configured per-caste concurrency limit without accepting an extra worker", () => {
    const registry = new AntRegistry();
    const limit = getCasteConfig("worker").maxConcurrency;
    const handles: AntHandle[] = [];
    try {
      for (let index = 0; index < limit; index += 1) handles.push(registry.register("worker"));
      expect(new Set(handles.map((handle) => handle.id)).size).toBe(limit);
      expect(() => registry.register("worker")).toThrow("并发已满");
      expect(registry.list()).toEqual(handles);
    } finally {
      for (const handle of handles) registry.unregister(handle.id);
    }
  });

  it("enforces global ant count limit (16)", () => {
    const registry = new AntRegistry();
    // Fill: 4 scouts + 2 workers + 2 soldiers + 1 nurse + 1 queen = 10
    for (let i = 0; i < 4; i++) registry.register("scout");
    for (let i = 0; i < 2; i++) registry.register("worker");
    for (let i = 0; i < 2; i++) registry.register("soldier");
    registry.register("nurse");
    registry.register("queen");
    // Free 2 workers + 2 soldiers = 4 slots
    for (const ant of registry.listByCaste("worker")) registry.unregister(ant.id);
    for (const ant of registry.listByCaste("soldier")) registry.unregister(ant.id);
    // Re-fill: 4 new scouts (scout max is 4, already 4 exist, so unregister first)
    for (const ant of registry.listByCaste("scout")) registry.unregister(ant.id);
    for (let i = 0; i < 4; i++) registry.register("scout");
    // Now 4 scouts + 1 nurse + 1 queen = 6. Remaining 10 slots.
    // Fill 10 more workers (max 2 each batch, need to unregister to make room)
    for (let i = 0; i < 2; i++) registry.register("worker");
    for (const ant of registry.listByCaste("worker")) registry.unregister(ant.id);
    for (let i = 0; i < 2; i++) registry.register("soldier");
    for (const ant of registry.listByCaste("soldier")) registry.unregister(ant.id);
    // 4 scouts + 1 nurse + 1 queen + 8 temp = 14. Remaining 2.
    registry.register("worker");
    registry.register("soldier");
    // Now 16 total
    expect(() => registry.register("scout")).toThrow(/已满/);
  });

  it("enforces spawn depth (soldier depth=0, nurse depth=1)", () => {
    const registry = new AntRegistry();
    const nurse = registry.register("nurse");
    // Nurse can spawn one level of soldier
    const childSoldier = registry.register("soldier", nurse.id);
    expect(childSoldier.depth).toBe(1);
    expect(childSoldier.parent).toBe(nurse.id);

    // But soldier (spawnDepth=0) cannot spawn anything
    const scoutHandle = registry.register("scout");
    expect(() => registry.register("scout", scoutHandle.id)).toThrow("深度超限");
  });

  it("tracks running ants (U18 basis)", () => {
    const registry = new AntRegistry();
    const a = registry.register("scout");
    const b = registry.register("scout");
    registry.setStatus(a.id, "running");
    registry.setStatus(b.id, "running");
    expect(registry.listRunning()).toHaveLength(2);
    registry.setStatus(a.id, "completed");
    expect(registry.listRunning()).toHaveLength(1);
  });
});
