/** DDD32: actual engine, bounded RAM execution capabilities, no host process or cleanup. */
import { describe, expect, it } from "vitest";

import { compileMatcher, HookEngine, normalizeHooks, POST_INJECT_LIMIT } from "../src/hooks.js";
import type { HookCommandExecutor, HookCommandResult, HookPayload } from "../src/hooks.js";

const payload: HookPayload = {
  hook_event_name: "pre_tool_use",
  session_id: "fixture-session",
  source_task_id: "fixture-task",
  root_task_id: "fixture-root",
  cwd: "/fixture",
  at: 0,
  tool_name: "fixture_tool",
  tool_input: "fixture-input",
};
const success: HookCommandResult = {
  code: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  outcome: "succeeded",
};
const silent = { log: () => undefined };

describe("DDD32 hook configuration", () => {
  it("normalizes notify and timeout aliases without executing configuration", () => {
    const warnings: string[] = [];
    const hooks = normalizeHooks(
      {
        notify: ["fixture-notify", "done"],
        pre_tool_use: [
          { command: ["invalid"], matcher: "(" },
          { command: ["fixture"], matcher: "fixture", timeout_ms: 7 },
          { matcher: "fixture" },
        ],
      },
      (message) => warnings.push(message),
    );
    expect(hooks.get("turn_end")).toEqual([{ command: ["fixture-notify", "done"] }]);
    expect(hooks.get("pre_tool_use")).toEqual([
      { command: ["fixture"], matcher: "fixture", timeoutMs: 7 },
    ]);
    expect(warnings).toHaveLength(2);
    expect(Object.isFrozen(hooks.get("pre_tool_use")?.[0]?.command)).toBe(true);
  });

  it("disables invalid containers, unknown fields and getters without evaluating getters", () => {
    const warnings: string[] = [];
    for (const value of [null, [], "fixture", 1])
      expect(normalizeHooks(value, (message) => warnings.push(message)).size).toBe(0);
    let reads = 0;
    expect(
      normalizeHooks(
        {
          get pre_tool_use() {
            reads += 1;
            return ["fixture"];
          },
          unknown_event: "fixture",
        },
        (message) => warnings.push(message),
      ).size,
    ).toBe(0);
    expect(reads).toBe(0);
    expect(warnings).toHaveLength(6);
  });

  it("bounds entries and matcher bytes using the installed RE2 contract", () => {
    const warnings: string[] = [];
    expect(
      normalizeHooks(
        { pre_tool_use: Array.from({ length: 17 }, () => ({ command: "fixture" })) },
        (message) => warnings.push(message),
      ).size,
    ).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(compileMatcher("[")).toBeUndefined();
    expect(compileMatcher("x".repeat(513))).toBeUndefined();
    const matcher = compileMatcher("write|edit");
    if (matcher === undefined) throw new Error("Fixture matcher did not compile");
    expect(matcher.matcher("write_file").find()).toBe(true);
    expect(matcher.matcher("read_file").find()).toBe(false);
    const all = compileMatcher(undefined);
    if (all === undefined) throw new Error("Default matcher did not compile");
    expect(all.matcher("fixture").find()).toBe(true);
  });
});

describe("DDD32 original hook ownership", () => {
  it.each(["emit", "preToolUse", "postToolUse"] as const)(
    "propagates policy preparation failure through %s after releasing the original operation",
    async (consumer) => {
      const event =
        consumer === "emit"
          ? "turn_start"
          : consumer === "preToolUse"
            ? "pre_tool_use"
            : "post_tool_use";
      const engine = new HookEngine({ [event]: "fixture" }, silent);
      const cause = new Error("fixture-private-policy-body");
      let calls = 0;
      const execute: HookCommandExecutor = () => {
        calls += 1;
        return Promise.resolve({
          ...success,
          code: null,
          stderr: "fixture-private-policy-body",
          outcome: "failed",
          preparationFailure: { cause },
        });
      };
      let operation: Promise<unknown> | undefined;
      const failures: unknown[] = [];
      try {
        const input: HookPayload = { ...payload, hook_event_name: event };
        operation =
          consumer === "emit"
            ? engine.emit(event, input, execute)
            : consumer === "preToolUse"
              ? engine.preToolUse(input, execute)
              : engine.postToolUse(input, execute);
        await expect(operation).rejects.toBe(cause);
        expect(calls).toBe(1);
        expect(engine.snapshot()).toMatchObject({ active: 0, unknown: 0 });
        expect(engine.hasActiveWork).toBe(false);
        expect(engine.snapshot().diagnostics.at(-1)).toMatchObject({
          phase: "failed",
          message: "hook未执行或已确认失败",
        });
        expect(JSON.stringify(engine.snapshot().diagnostics)).not.toContain(cause.message);
      } catch (error) {
        failures.push(error);
      } finally {
        engine.close();
        if (operation !== undefined) await Promise.allSettled([operation]);
        try {
          await engine.drain();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(failures, "Original policy operation failed", {
          cause: failures[0],
        });
    },
  );

  it("requires execution capability and blocks all unconfirmed pre-tool outcomes", async () => {
    const noCapability = new HookEngine({ pre_tool_use: "fixture" }, silent);
    expect((await noCapability.preToolUse(payload)).blocked).toBe(true);
    noCapability.close();
    await noCapability.drain();
    for (const result of [
      { ...success, code: 2, stderr: "fixture-private-cause", outcome: "failed" as const },
      { ...success, timedOut: true, outcome: "unknown" as const },
    ]) {
      const engine = new HookEngine({ pre_tool_use: "fixture" }, silent);
      const outcome = await engine.preToolUse(payload, () => Promise.resolve(result));
      expect(outcome.blocked).toBe(true);
      expect(outcome.reason).not.toContain("fixture-private-cause");
      engine.close();
      if (result.outcome === "unknown") await expect(engine.drain()).rejects.toThrow("未确认");
      else await engine.drain();
    }
  });

  it("passes original payload, bounded timeout and stop signal to its host capability", async () => {
    const engine = new HookEngine(
      { pre_tool_use: [{ command: ["fixture"], timeout_ms: 7 }] },
      silent,
    );
    let calls = 0;
    const execute: HookCommandExecutor = (entry, original, options) => {
      calls += 1;
      expect(entry.command).toEqual(["fixture"]);
      expect(original).toBe(payload);
      expect(options.timeoutMs).toBe(7);
      expect(options.signal.aborted).toBe(false);
      return Promise.resolve(success);
    };
    expect(await engine.preToolUse(payload, execute)).toEqual({ blocked: false, reason: "" });
    expect(calls).toBe(1);
    engine.close();
    await engine.drain();
  });

  it("awaits the original lifecycle operation and drains that same physical result", async () => {
    const engine = new HookEngine({ turn_end: ["fixture"] }, silent);
    let release: ((result: HookCommandResult) => void) | undefined;
    const original = new Promise<HookCommandResult>((resolve) => {
      release = resolve;
    });
    let started = false,
      completed = false;
    const emitted = engine
      .emit("turn_end", { ...payload, hook_event_name: "turn_end" }, () => {
        started = true;
        return original;
      })
      .then(() => {
        completed = true;
      });
    await Promise.resolve();
    expect(started).toBe(true);
    expect(completed).toBe(false);
    expect(engine.hasActiveWork).toBe(true);
    engine.close();
    const draining = engine.drain();
    expect(engine.drain()).toBe(draining);
    if (release === undefined) throw new Error("Original fixture callback missing");
    release(success);
    await emitted;
    await draining;
    expect(completed).toBe(true);
    expect(engine.hasActiveWork).toBe(false);
  });

  it("retains unknown original operations and never dispatches another command", async () => {
    const engine = new HookEngine(
      { turn_end: [{ command: "fixture-a" }, { command: "fixture-b" }] },
      silent,
    );
    let calls = 0;
    const operation = engine.emit("turn_end", { ...payload, hook_event_name: "turn_end" }, () => {
      calls += 1;
      return Promise.resolve({ ...success, outcome: "unknown", timedOut: true });
    });
    await expect(operation).rejects.toThrow("待核查");
    expect(calls).toBe(1);
    expect(engine.hasActiveWork).toBe(true);
    expect(engine.snapshot().unknown).toBe(1);
    engine.close();
    await expect(engine.drain()).rejects.toThrow("未确认");
  });

  it("bounds successful post-tool UTF8 injection including prefix and marker", async () => {
    const engine = new HookEngine(
      { post_tool_use: [{ command: ["fixture"], matcher: "fixture" }] },
      silent,
    );
    const result = await engine.postToolUse({ ...payload, hook_event_name: "post_tool_use" }, () =>
      Promise.resolve({ ...success, stdout: "码蚁".repeat(1000) }),
    );
    expect(result).toBeDefined();
    expect(result?.startsWith("[hooks] ")).toBe(true);
    expect(result).toContain("[hook output truncated]");
    expect(result).not.toContain("\ufffd");
    expect(Buffer.byteLength(result ?? "", "utf8")).toBeLessThanOrEqual(POST_INJECT_LIMIT);
    engine.close();
    await engine.drain();
  });

  it("preserves compact failure and exposes bounded fixed diagnostics", async () => {
    const engine = new HookEngine({ pre_compact: ["fixture"] }, silent);
    await expect(
      engine.emit(
        "pre_compact",
        { ...payload, hook_event_name: "pre_compact", trigger: "fixture" },
        () =>
          Promise.resolve({
            ...success,
            code: 1,
            stderr: "fixture-private-cause",
            outcome: "failed",
          }),
      ),
    ).rejects.toThrow("原结果已保留");
    for (let index = 0; index < 80; index += 1) engine.diagnose("failed", "fixture-fixed", payload);
    expect(engine.snapshot().diagnostics).toHaveLength(64);
    expect(JSON.stringify(engine.snapshot().diagnostics)).not.toContain("fixture-private-cause");
    engine.close();
    await engine.drain();
  });
});
