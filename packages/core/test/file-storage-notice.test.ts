import { expect, it, vi } from "vitest";

import {
  FilePublicationFailure,
  FilePublicationUnconfirmed,
  FileStorageFailureNotice,
} from "../src/ant/edit-tools.js";
import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent } from "../src/ant/events.js";
import { runToolStep } from "../src/ant/tool-step.js";
import { ToolReadFailure } from "../src/ant/tool-read.js";
import { BusStorageError } from "../src/bus/command-draft.js";

it("describes an unconfirmed staging name without claiming its location", () => {
  const original = new FilePublicationFailure(
    new Error("fixture failure"),
    "fixture.tmp",
    "unconfirmed",
  );
  const notice = new FilePublicationUnconfirmed("fixture details", true, original);
  expect(notice.message).toContain('原暂存名（位置未知）："fixture.tmp"');
}); // Pure error construction; no IO or cleanup.

it("preserves the fatal storage error while publishing acquired file recovery facts", async () => {
  const original = new BusStorageError(new Error("fixture storage failure"));
  const notice = new FileStorageFailureNotice(
    '文件写入未完成。\n目标文件同目录的暂存文件：".fixture.tmp"',
    false,
    original,
  );
  const fatal = new BusStorageError(
    new AggregateError([notice, original], "fixture storage and recovery facts", { cause: notice }),
  );
  const events: SessionEvent[] = [];
  const emitter = new TurnEmitter("fixture-session", "fixture-turn", {
    emit: (event) => events.push(event),
  });
  const capture = { capture: vi.fn(), captureHook: vi.fn(), persist: vi.fn(async () => {}) };
  await expect(
    runToolStep(
      { callId: "fixture-call", name: "edit_file", arguments: "{}" },
      [],
      async () => {
        throw fatal;
      },
      undefined,
      emitter,
      capture,
    ),
  ).rejects.toBe(fatal);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: "tool/completed", isError: true, tool: "edit_file" });
  expect(events[0]?.result).toContain(".fixture.tmp");
  expect(events[0]?.result).toContain("历史保存未确认");
  expect(capture.persist).not.toHaveBeenCalled();
  expect((fatal.cause as AggregateError).errors).toContain(original);
}); // Pure error/event fixture: no filesystem, network, command or cleanup IO.

it("reports patch recovery facts even if saving history fails, retaining the original close owner", async () => {
  const closeError = new Error("fixture original close unconfirmed");
  const close = vi.fn(async () => {
    throw closeError;
  });
  const read = new ToolReadFailure(
    closeError,
    close,
    '补丁暂存关闭未确认。\n暂存文件（目标同目录）：".fixture.patch-staging"\n完整信息',
  );
  const storage = new BusStorageError(new Error("fixture history failure"));
  const events: SessionEvent[] = [];
  const emitter = new TurnEmitter("fixture-session", "fixture-turn", {
    emit: (event) => events.push(event),
  });
  const capture = {
    capture: vi.fn(),
    captureHook: vi.fn(),
    persist: vi.fn(async () => {
      throw storage;
    }),
  };
  const thrown: unknown = await runToolStep(
    { callId: "fixture-call", name: "apply_patch", arguments: "{}" },
    [],
    async () => {
      throw read;
    },
    undefined,
    emitter,
    capture,
  ).then(
    () => {
      throw new Error("Expected the original close and storage failure");
    },
    (error: unknown) => error,
  );
  expect(thrown).toBeInstanceOf(BusStorageError);
  if (!(thrown instanceof BusStorageError) || !(thrown.cause instanceof AggregateError))
    throw new Error("Missing original fatal storage and close failures");
  expect(thrown.cause.cause).toBe(read);
  expect(thrown.cause.errors).toContain(storage);
  expect(read.confirmClose).toBe(close);
  expect(close).not.toHaveBeenCalled();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: "tool/completed", isError: true });
  expect(events[0]?.result?.split("\n").slice(0, 3)).toEqual([
    "历史保存未确认。",
    "补丁暂存关闭未确认。",
    '暂存文件（目标同目录）：".fixture.patch-staging"',
  ]);
});
