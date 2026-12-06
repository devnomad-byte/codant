import { expect, it, vi } from "vitest";
import { TurnEmitter } from "@codant/core/ant";

import { GIT_CONTEXT_UNAVAILABLE_SUMMARY } from "../src/protocol.js";
import type { SessionEventWire } from "../src/protocol.js";
import { SessionEventRouter, toolSummary } from "../src/session-events.js";
import type { SessionEventWriter } from "../src/session-events.js";

function observer(): SessionEventWriter & { frames: SessionEventWire[] } {
  const frames: SessionEventWire[] = [];
  return {
    frames,
    alive: true,
    backlogged: () => false,
    writeNotification: (event) => {
      frames.push(event);
    },
  };
}

it("projects only the fixed Git notice, never the original attachment summary", () => {
  const router = new SessionEventRouter();
  const writer = observer();
  router.bind("s", writer);
  const emitter = new TurnEmitter("s", "t", router.sinkFor("s"));
  emitter.emit("model/started", {
    gitContextUnavailable: true,
    summary: "private attachment C:\\Users\\example\\secret.txt",
  });
  emitter.emit("model/started", { summary: "another private attachment" });
  expect(writer.frames[0]?.summary).toBe(GIT_CONTEXT_UNAVAILABLE_SUMMARY);
  expect(writer.frames[1]?.summary).toBeUndefined();
  expect(JSON.stringify(writer.frames)).not.toContain("private attachment");
  expect(JSON.stringify(writer.frames)).not.toContain("gitContextUnavailable");
});

it("rejects non-object tool arguments without interrupting the actual emitter", () => {
  for (const args of ["null", "true", "12", '"text"', "[]", "{"]) {
    expect(toolSummary("read_file", args)).toBeUndefined();
  }
  expect(toolSummary("read_file", '{"path":"src/main.ts"}')).toBe("src/main.ts");
  const router = new SessionEventRouter();
  const writer = observer();
  router.bind("s", writer);
  const emitter = new TurnEmitter("s", "t", router.sinkFor("s"));
  expect(() => emitter.emit("tool/started", { tool: "read_file", args: "null" })).not.toThrow();
  emitter.emit("turn/completed", { reply: "done" });
  expect(writer.frames.map((event) => event.type)).toEqual(["tool/started", "turn/completed"]);
  expect(writer.frames[0]).not.toHaveProperty("args");
});

it("projects the existing plan fields and never forwards raw tool inputs or results", () => {
  const router = new SessionEventRouter();
  const writer = observer();
  router.bind("s", writer);
  const plan = [{ step: "Inspect", status: "in_progress" as const }];
  const emitter = new TurnEmitter("s", "t", router.sinkFor("s"));
  emitter.emit("plan/updated", { plan, planExplanation: "First step" });
  emitter.emit("tool/completed", { tool: "read_file", args: "{}", result: "done" });
  expect(writer.frames[0]).toMatchObject({ plan, planExplanation: "First step" });
  expect(writer.frames[0]?.plan).not.toBe(plan);
  expect(writer.frames[0]?.plan?.[0]).not.toBe(plan[0]);
  expect(writer.frames[1]).not.toHaveProperty("args");
  expect(writer.frames[1]).not.toHaveProperty("result");
});

it("marks truncated tool preview columns without splitting a Unicode character", () => {
  const router = new SessionEventRouter();
  const writer = observer();
  router.bind("s", writer);
  const emitter = new TurnEmitter("s", "t", router.sinkFor("s"));
  const exact = "a".repeat(120);
  const long = "b".repeat(121);
  const beforeEmoji = "c".repeat(116);
  emitter.emit("tool/completed", {
    tool: "read_file",
    result: [exact, long, `${beforeEmoji}📄 tail`, "not shown"].join("\n"),
  });
  expect(writer.frames[0]?.preview?.split("\n")).toEqual([
    exact,
    "b".repeat(117) + "...",
    beforeEmoji + "...",
    "…（+1 行）",
  ]);
  emitter.emit("tool/completed", { tool: "read_file", result: `${"d".repeat(119)}📄` });
  expect(writer.frames[1]?.preview).toBe("d".repeat(117) + "...");
});

it.each([true, false])(
  "preserves explicit tool error status %s instead of guessing from text",
  (isError) => {
    const router = new SessionEventRouter();
    const writer = observer();
    router.bind("s", writer);
    new TurnEmitter("s", "t", router.sinkFor("s")).emit("tool/completed", {
      tool: "read_file",
      result: isError ? "ordinary output" : "错误 is valid file content",
      isError,
    });
    expect(writer.frames[0]?.isError).toBe(isError);
  },
);

it.each(["alive", "backlogged", "write"] as const)(
  "isolates and unbinds a writer failing at %s",
  (stage) => {
    const router = new SessionEventRouter();
    const first = observer();
    const last = observer();
    const fail = vi.fn((): never => {
      throw new Error("observer private marker");
    });
    const broken: SessionEventWriter = {
      get alive() {
        return stage === "alive" ? fail() : true;
      },
      backlogged: () => (stage === "backlogged" ? fail() : false),
      writeNotification: () => {
        if (stage === "write") fail();
      },
    };
    router.bind("s", first);
    router.bind("s", broken);
    router.bind("s", last);
    const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const emitter = new TurnEmitter("s", "t", router.sinkFor("s"));
      expect(() => emitter.emit("model/text-delta", { delta: "hello" })).not.toThrow();
      expect(() => emitter.emit("turn/completed", { reply: "hello" })).not.toThrow();
      expect(fail).toHaveBeenCalledTimes(1);
      expect(first.frames.map((event) => event.type)).toEqual([
        "model/text-delta",
        "turn/completed",
      ]);
      expect(last.frames).toEqual(first.frames);
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(diagnostic.mock.calls.flat().join("")).not.toContain("observer private marker");
    } finally {
      diagnostic.mockRestore();
    }
  },
);

it("keeps delivering when even the failure diagnostic throws", () => {
  const router = new SessionEventRouter();
  const healthy = observer();
  router.bind("s", {
    alive: true,
    backlogged: () => false,
    writeNotification: () => {
      throw new Error("observer failed");
    },
  });
  router.bind("s", healthy);
  const diagnostic = vi.spyOn(process.stderr, "write").mockImplementation(() => {
    throw new Error("diagnostic failed");
  });
  try {
    const emitter = new TurnEmitter("s", "t", router.sinkFor("s"));
    expect(() => emitter.emit("turn/completed", { reply: "done" })).not.toThrow();
    expect(healthy.frames[0]).toMatchObject({ type: "turn/completed", reply: "done" });
  } finally {
    diagnostic.mockRestore();
  }
});
