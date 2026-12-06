import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkerAnt } from "../src/ant/worker.js";
import { reviewDiff } from "../src/ant/soldier.js";
import type * as Context from "../src/ant/context.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ModelClient } from "../src/model/client.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type * as ModelConfig from "../src/model/config.js";
import type * as Hooks from "../src/hooks.js";
import type { BoundModel, NeutralResult, WireAdapter } from "../src/model/types.js";

vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadProjectConfig: async () => ({}),
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("../src/ant/context.js", async (original) => ({
  ...(await original<typeof Context>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));
vi.mock("../src/hooks.js", async (original) => {
  const actual = await original<typeof Hooks>();
  return { ...actual, hookEngine: () => new actual.HookEngine(undefined) };
});
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const answer: NeutralResult = {
  text: '{"verdict":"pass","findings":[]}',
  toolCalls: [],
  usage: {},
  finishReason: "stop",
  model: "fixture",
};

it.each(["turn", "tool"] as const)(
  "real Worker leaves the %s cancellation terminal to its owner",
  async (at) => {
    const bus = new PheromoneBus(new FakeClock(100)),
      controller = new AbortController();
    const task = bus.submit({ title: "safe cancellation fixture" });
    const reason = new Error("owned cancellation");
    const result: NeutralResult =
      at === "tool"
        ? {
            ...answer,
            get toolCalls() {
              controller.abort(reason);
              return [{ callId: "never", name: "never_dispatched", arguments: "{}" }];
            },
          }
        : answer;
    const complete = vi.fn<WireAdapter["complete"]>(async () => result);
    const client = {
      bind: async () => ({ contextWindow: 32000 }),
      readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
      adapterFor: () => ({ complete }),
      resolveWebSearch: async () => ({
        get mode() {
          if (at === "turn") controller.abort(reason);
          return "off";
        },
      }),
    } as unknown as ModelClient;
    const worker = new WorkerAnt({
      bus,
      modelClient: client,
      workspaceRoot: "unused",
      signal: controller.signal,
    });
    const events: string[] = [];
    bus.subscribe(undefined, (event) => {
      events.push(event.kind);
    });
    const outcome = await worker.runTask(task.id).catch((error: unknown) => error);
    expect(outcome).toBe(reason);
    expect(bus.taskGet(task.id)).toMatchObject({
      task: { status: "claimed", acceptanceMet: false },
      lease: { agentId: worker.id, generation: 1 },
    });
    expect(events).not.toContain("task/cancelled");
    expect(vi.getTimerCount()).toBe(0);
    expect(complete).toHaveBeenCalledTimes(at === "turn" ? 0 : 1);
  },
);

it.each(["early", "binding"] as const)(
  "review stops %s cancellation before any completion request",
  async (at) => {
    const controller = new AbortController(),
      reason = new Error("review cancelled");
    const bound = Promise.withResolvers<BoundModel>();
    const complete = vi.fn<WireAdapter["complete"]>(async () => answer);
    const bind = vi.fn(() => bound.promise);
    const client = { bind, adapterFor: () => ({ complete }) } as unknown as ModelClient;
    if (at === "early") controller.abort(reason);
    const outcome = reviewDiff(
      client,
      { title: "review", acceptance: "safe" },
      "+ change",
      controller.signal,
    ).catch((error: unknown) => error);
    if (at === "binding") controller.abort(reason);
    bound.resolve({} as BoundModel);
    expect(await outcome).toBe(reason);
    expect(bind).toHaveBeenCalledTimes(at === "early" ? 0 : 1);
    expect(complete).not.toHaveBeenCalled();
  },
);

it("review owns an ignored abort until the real model response settles and preserves the cause", async () => {
  const controller = new AbortController(),
    response = Promise.withResolvers<NeutralResult>(),
    entered = Promise.withResolvers<undefined>();
  const complete = vi.fn<WireAdapter["complete"]>(() => {
    entered.resolve(undefined);
    return response.promise;
  });
  const client = {
    bind: async () => ({}),
    adapterFor: () => ({ complete }),
  } as unknown as ModelClient;
  let settled = false;
  const outcome = reviewDiff(
    client,
    { title: "review", acceptance: "safe" },
    "+ change",
    controller.signal,
  )
    .catch((error: unknown) => error)
    .finally(() => {
      settled = true;
    });
  await entered.promise;
  expect(complete.mock.calls[0]?.[1].signal).toBe(controller.signal);
  const reason = new Error("late review cancelled");
  controller.abort(reason);
  await Promise.resolve();
  expect(settled).toBe(false);
  response.resolve(answer);
  expect(await outcome).toBe(reason);
});
