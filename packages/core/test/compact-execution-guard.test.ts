import { describe, expect, it, vi } from "vitest";

import { runCompact } from "../src/ant/compact-session.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralMessage, NeutralResult, WireAdapter } from "../src/model/types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const history: NeutralMessage[] = [
  { role: "user", content: "first" },
  { role: "assistant", content: "second" },
  { role: "user", content: "third" },
];
function fixture() {
  const controller = new AbortController();
  const snapshot = vi.fn(async () => {});
  const bind = vi.fn(async () => ({ model: "fixture", contextWindow: 128_000 }));
  const complete = vi.fn<WireAdapter["complete"]>().mockResolvedValue({
    text: "## 任务意图\n无\n## 生效约束\n无\n## 已完成\n无\n## 未知与风险\n无\n## 下一步计划\n无",
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "fixture",
  });
  const assertCurrent = vi.fn(() => {});
  const modelClient = { bind, adapterFor: () => ({ complete }) } as unknown as ModelClient;
  return {
    controller,
    snapshot,
    bind,
    complete,
    assertCurrent,
    deps: { modelClient, snapshot, signal: controller.signal, assertCurrent },
  };
}

describe("compact execution boundaries without disk or model calls", () => {
  it("does not start a snapshot after cancellation", async () => {
    const f = fixture();
    const stopped = new Error("stopped");
    f.controller.abort(stopped);
    await expect(runCompact(f.deps, history)).rejects.toBe(stopped);
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.bind).not.toHaveBeenCalled();
  });

  it("does not bind after a pending snapshot loses execution authority", async () => {
    const f = fixture(),
      gate = deferred<undefined>();
    f.snapshot.mockReturnValueOnce(gate.promise);
    const compacting = runCompact(f.deps, history);
    const failure = new BusStorageError(new Error("snapshot lease check failed"));
    f.assertCurrent.mockImplementation(() => {
      throw failure;
    });
    gate.resolve(undefined);
    await expect(compacting).rejects.toBe(failure);
    expect(f.bind).not.toHaveBeenCalled();
  });

  it("does not start a model after a pending bind completes following cancellation", async () => {
    const f = fixture(),
      gate = deferred<{ model: string; contextWindow: number }>();
    f.bind.mockReturnValueOnce(gate.promise);
    const compacting = runCompact(f.deps, history);
    await Promise.resolve();
    const stopped = new Error("bind cancelled");
    f.controller.abort(stopped);
    gate.resolve({ model: "fixture", contextWindow: 128_000 });
    await expect(compacting).rejects.toBe(stopped);
    expect(f.complete).not.toHaveBeenCalled();
  });

  it("passes the same abort signal and refuses a late success", async () => {
    const f = fixture(),
      gate = deferred<NeutralResult>();
    f.complete.mockReturnValueOnce(gate.promise);
    const compacting = runCompact(f.deps, history);
    await Promise.resolve();
    await Promise.resolve();
    const stopped = new Error("model cancelled");
    f.controller.abort(stopped);
    gate.resolve({
      text: "late",
      toolCalls: [],
      usage: {},
      finishReason: "stop",
      model: "fixture",
    });
    await expect(compacting).rejects.toBe(stopped);
    expect(f.complete).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ signal: f.controller.signal }),
    );
  });

  it("does not retry a cancelled model error and preserves an original storage cause", async () => {
    const f = fixture(),
      stopped = new Error("cancelled"),
      failure = new BusStorageError(new Error("storage"));
    f.complete.mockImplementation(async () => {
      f.controller.abort(stopped);
      throw failure;
    });
    await expect(runCompact(f.deps, history)).rejects.toBe(failure);
    expect(f.complete).toHaveBeenCalledOnce();
    const ordinary = fixture();
    const ordinaryFailure = new Error("model failed");
    ordinary.complete.mockImplementation(async () => {
      ordinary.controller.abort(stopped);
      throw ordinaryFailure;
    });
    await expect(runCompact(ordinary.deps, history)).rejects.toBe(ordinaryFailure);
    expect(ordinary.complete).toHaveBeenCalledOnce();
  });

  it("propagates ordinary model failures once while authority is current", async () => {
    const f = fixture();
    const failure = new Error("context limit");
    f.complete.mockRejectedValueOnce(failure);
    await expect(runCompact(f.deps, history)).rejects.toBe(failure);
    expect(f.complete).toHaveBeenCalledOnce();
  });
});
