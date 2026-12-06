import { describe, expect, it, vi } from "vitest";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";

function fixture() {
  const clock = new FakeClock(100),
    bus = new PheromoneBus(clock);
  const parent = bus.submit({ title: "parent" });
  bus.claim(parent.id, "parent-worker");
  const child = bus.decompose(parent.id, "parent-worker", 1, [{ title: "child" }])[0];
  if (!child) throw new Error("Missing fixture child");
  bus.claim(child.id, "worker");
  const authority = new WorkerWriteAuthority(bus, "worker", undefined, undefined);
  return { clock, bus, parent, child, authority };
}

describe("actual write authority uses the complete execution gate", () => {
  it("refuses an expired lease even when no sweeper has run", () => {
    const f = fixture();
    f.clock.advance(120);
    expect(f.authority.fence(f.child.id, 1)).toContain("租约已失效");
  });

  it("refuses a child when its ancestor carries unresolved action uncertainty", () => {
    const f = fixture();
    const identity = {
      actionId: "fixture-action",
      agentId: "parent-worker",
      generation: 1,
      fingerprint: "a".repeat(64),
    };
    f.bus.beginAction(
      f.parent.id,
      {
        ...identity,
        kind: "file",
        resources: [{ kind: "path", key: "/fixture/file", scope: "file" }],
      },
      { kind: "policy" },
    );
    f.bus.settleAction(f.parent.id, { ...identity, outcome: "unknown" });
    expect(f.authority.fence(f.child.id, 1)).toContain("租约已失效");
  });

  it("propagates typed storage failure instead of turning it into a recoverable tool message", () => {
    const f = fixture(),
      failure = new BusStorageError(new Error("fixture storage failure"));
    vi.spyOn(f.bus, "assertExecution").mockImplementation(() => {
      throw failure;
    });
    expect(() => f.authority.fence(f.child.id, 1)).toThrow(failure);
  });

  it("keeps valid, stale-owner and aborted permission outcomes distinct", () => {
    const f = fixture();
    expect(f.authority.fence(f.child.id, 1)).toBeUndefined();
    expect(f.authority.fence(f.parent.id, 1)).toContain("租约已失效");
    const controller = new AbortController();
    controller.abort();
    expect(
      new WorkerWriteAuthority(f.bus, "worker", controller.signal, undefined).fence(f.child.id, 1),
    ).toContain("任务已中断");
  });
});
