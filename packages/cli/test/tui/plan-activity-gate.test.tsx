import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { createElement } from "react";
import { render, Text } from "ink";
import { expect, it, vi } from "vitest";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { useDaemonPlans } from "../../src/tui/daemon-plans.js";
import type { InputQueueState } from "../../src/tui/input-queue-observer.js";
import { StandardTarget } from "./streams.js";

it("waits for the original session activity and ignores stale idle replies", async () => {
  const sessionId = "plan-session";
  const activity = {
    sessionId,
    kind: "message",
    origin: "session",
    phase: "settling",
  } as const;
  const state = (version: number, active = false): InputQueueState => ({
    phase: "ready",
    sessionId,
    page: { queueVersion: version, data: [] },
    activity: {
      sessionId,
      queueVersion: version,
      guidanceOpen: false,
      ...(active ? { activity } : {}),
    },
  });
  let resolveFirst!: (value: {
    sessionId: string;
    queueVersion: number;
    guidanceOpen: boolean;
  }) => void;
  const first = new Promise<{ sessionId: string; queueVersion: number; guidanceOpen: boolean }>(
    (resolve) => {
      resolveFirst = resolve;
    },
  );
  let resolveSecond!: (value: {
    sessionId: string;
    queueVersion: number;
    guidanceOpen: boolean;
  }) => void;
  const second = new Promise<{ sessionId: string; queueVersion: number; guidanceOpen: boolean }>(
    (resolve) => {
      resolveSecond = resolve;
    },
  );
  const activityRead = vi
    .fn()
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce({ sessionId, queueVersion: 2, guidanceOpen: false, activity })
    .mockReturnValueOnce(second)
    .mockResolvedValueOnce({ sessionId, queueVersion: 2, guidanceOpen: false });
  const planRead = vi.fn().mockResolvedValue({
    status: "found",
    sessionId,
    throughSeq: 1,
    fingerprint: "a".repeat(64),
    rawBytes: 10,
    state: "none",
  });
  const pair = { client: { supported: true, activity: activityRead } };
  const emitter = new EventEmitter();
  const client = {
    connected: true,
    inputQueue: pair,
    plans: { session: planRead },
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
  } as unknown as TuiDaemonClient;
  const clientRef = { current: client as TuiDaemonClient | undefined };
  const sessionIdRef = { current: sessionId as string | undefined };
  const sessionChangeRef = { current: undefined as symbol | undefined };
  const busyRef = { current: false };
  const planTurnEpochRef = { current: 0 };
  const events: TuiDaemonEvent[] = [];
  const onEventRef = { current: (event: TuiDaemonEvent) => events.push(event) };
  const owner = {};
  const sessionOwner = () => ({ owner, isCurrent: () => true });
  let queue = state(1);
  let busy = false;
  function Probe() {
    useDaemonPlans({
      clientRef,
      sessionIdRef,
      sessionChangeRef,
      onEventRef,
      busyRef,
      planTurnEpochRef,
      state: { status: "connected", sessionId, busy },
      queue,
      sessionOwner,
    });
    return createElement(Text, null, "plan activity fixture");
  }
  const input = new PassThrough();
  Object.assign(input, { isTTY: false, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const output = new StandardTarget(80, 24),
    errors = new StandardTarget(80, 24);
  const closes = [input, output, errors].map(
    (stream) => new Promise<void>((done) => stream.once("close", done)),
  );
  const app = render(createElement(Probe), {
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = app.waitUntilExit();
  try {
    await vi.waitFor(() => expect(activityRead).toHaveBeenCalledTimes(1));
    busy = true;
    busyRef.current = true;
    planTurnEpochRef.current++;
    queue = state(2, true);
    app.rerender(createElement(Probe));
    resolveFirst({ sessionId, queueVersion: 1, guidanceOpen: false });
    await vi.waitFor(() => expect(planRead).not.toHaveBeenCalled());
    busy = false;
    busyRef.current = false;
    queue = state(2);
    app.rerender(createElement(Probe));
    await vi.waitFor(() => expect(activityRead).toHaveBeenCalledTimes(2));
    expect(planRead).not.toHaveBeenCalled();
    // A same-version activity notification is meaningful; the version alone is not a clock.
    queue = state(2);
    app.rerender(createElement(Probe));
    await vi.waitFor(() => expect(activityRead).toHaveBeenCalledTimes(3));
    emitter.emit("inputChanged", { sessionId });
    resolveSecond({ sessionId, queueVersion: 2, guidanceOpen: false });
    await second;
    await Promise.resolve();
    expect(planRead).not.toHaveBeenCalled();
    queue = state(2);
    app.rerender(createElement(Probe));
    await vi.waitFor(() => expect(planRead).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        kind: "plan-clear",
        key: JSON.stringify(["session", sessionId, "notice"]),
      }),
    );
    expect(emitter.listenerCount("inputChanged")).toBe(1);
    pair.client.supported = false;
  } finally {
    resolveFirst({ sessionId, queueVersion: 1, guidanceOpen: false });
    resolveSecond({ sessionId, queueVersion: 2, guidanceOpen: false });
    app.unmount();
    await exited;
    expect(emitter.listenerCount("inputChanged")).toBe(0);
    input.destroy();
    output.end();
    errors.end();
    await Promise.all(closes);
  }
});
