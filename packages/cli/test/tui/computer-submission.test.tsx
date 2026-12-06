import { createElement } from "react";
import { render, Text } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import type { DaemonHook, SubmissionFeedback } from "../../src/tui/daemon-types.js";
import { Composer } from "../../src/tui/composer.js";
import { useDaemonDraft } from "../../src/tui/daemon-draft.js";
import { useDaemonSender } from "../../src/tui/daemon-sender.js";
import { useDaemonInitSubmit } from "../../src/tui/daemon-sessions.js";
import { useDaemonParallelSubmit } from "../../src/tui/daemon-parallel-submit.js";
import { TuiQueueSubmissions } from "../../src/tui/queue-submissions.js";
import { fakeStdin, StandardTarget } from "./streams.js";
import { RamOutbox } from "./ram-outbox.js";

// The original draft/hooks/sender/queue owner run; all daemon calls end in these RAM ports.
// No socket factory, native helper, filesystem, model, or cleanup script is invoked.
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const closures: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closures.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(queue: boolean) {
  const packets: { route: string; params: Record<string, unknown> }[] = [];
  const report = vi.fn();
  const pair = {
    client: {
      supported: true,
      interactive: true,
      claim: vi.fn(async () => ({ permissionCeiling: "confirm" })),
      list: vi.fn(async () => ({ queueVersion: 0 })),
    },
    body: {
      send: vi.fn(async (params: Record<string, unknown>) => {
        packets.push({ route: "queue", params });
        return {};
      }),
    },
  };
  const client = {
    connected: true,
    instanceId: uuid(3),
    supportsSubmissions: true,
    supportsInit: true,
    inputQueue: queue ? pair : undefined,
    supportsFileInput: true,
    supportsImageInput: true,
    scheduler: {
      status: vi.fn(async () => ({
        enabled: true,
        maxParallelAnts: 2,
        stopped: false,
        failed: false,
      })),
    },
    sessionSendSubmission: vi.fn(async (params: Record<string, unknown>) => {
      packets.push({ route: "legacy", params });
      return { status: "completed", reply: "RAM result" };
    }),
  } as unknown as TuiDaemonClient;
  const options: Parameters<typeof useDaemonSender>[0] = {
    outbox: new RamOutbox(),
    permissionMode: "confirm",
    clientRef: { current: client },
    sessionIdRef: { current: uuid(1) },
    sessionChangeRef: { current: undefined },
    recoveryRef: { current: undefined },
    busyRef: { current: false },
    activeTurnRef: { current: undefined },
    finishedTurnsRef: { current: new Set() },
    compactingRef: { current: false },
    renderedTurnRef: { current: undefined },
    onEventRef: { current: report },
    setBusy: vi.fn(),
    flushDelta: vi.fn(),
    updateState: vi.fn(),
  };
  const proof = Object.freeze({
    submissionId: uuid(2),
    current: () => options.clientRef.current === client && client.connected,
  });
  const composerRef = { current: new Composer("original draft") };
  let pending = true;
  const computer = {
    submission: vi.fn(() => (pending ? proof : undefined)),
    handedOff: vi.fn(() => {
      pending = false;
    }),
  };
  const started = async () => ({ client, sessionId: uuid(1) });
  const owner = { owner: {}, isCurrent: () => true };
  let run: ReturnType<typeof useDaemonDraft> | undefined,
    sender: ReturnType<typeof useDaemonSender> | undefined;
  let submit: DaemonHook["submit"] | undefined, parallel: DaemonHook["submitParallel"] | undefined;
  function Harness() {
    sender = useDaemonSender(options);
    submit = useDaemonInitSubmit({
      ...options,
      initializeSession: started,
      initialSessionOwner: () => () => true,
      sessionOwner: () => owner,
      submit: sender.submit,
    });
    parallel = useDaemonParallelSubmit({ ...options, initializeSession: started, submit });
    const daemon = {
      state: { status: "connected" },
      inputQueue: { supported: queue },
      computer,
      submit,
      submitParallel: parallel,
    } as unknown as DaemonHook;
    run = useDaemonDraft({
      daemon,
      composerRef,
      pendingImages: [],
      clearImages: vi.fn(),
      draftGenerationRef: { current: 0 },
      capturing: false,
      addMessage: report,
    });
    return createElement(Text, {}, "RAM original submit hooks");
  }
  const input = fakeStdin(),
    output = new StandardTarget(80, 24);
  const app = render(createElement(Harness), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  closures.push(async () => {
    app.unmount();
    await app.waitUntilExit();
    input.destroy();
    output.destroy();
  });
  await vi.waitFor(() => expect(run).toBeTypeOf("function"));
  return {
    packets,
    pair,
    client,
    computer,
    proof,
    composerRef,
    report,
    options,
    run: (...args: Parameters<ReturnType<typeof useDaemonDraft>>) => run?.(...args),
    submit: (...args: Parameters<DaemonHook["submit"]>) => submit?.(...args),
    parallel: (...args: Parameters<DaemonHook["submit"]>) => parallel?.(...args),
    get sender() {
      if (!sender) throw new Error("sender missing");
      return sender;
    },
  };
}

it("keeps the exact pre-grant UUID through real draft/sender and both shared queue and session submission", async () => {
  for (const queue of [true, false]) {
    const f = await fixture(queue);
    f.run();
    await vi.waitFor(() => expect(f.packets).toHaveLength(1));
    const packet = f.packets[0];
    expect(
      queue
        ? (packet?.params.command as Record<string, unknown>).submissionId
        : packet?.params.submissionId,
    ).toBe(f.proof.submissionId);
    expect(f.computer.handedOff).toHaveBeenCalledWith(f.composerRef.current, f.proof);
    expect(f.composerRef.current.text).toBe("");
    f.composerRef.current.insert("next unrelated draft");
    f.run();
    await vi.waitFor(() => expect(f.packets).toHaveLength(2));
    const next = f.packets[1];
    expect(
      queue
        ? (next?.params.command as Record<string, unknown>).submissionId
        : next?.params.submissionId,
    ).not.toBe(f.proof.submissionId);
  }
});

it("refuses turn authority for parallel/init/restored edits and stale owners without silently sending ordinary work", async () => {
  const f = await fixture(true);
  f.run("parallel body", "parallel");
  f.run("init body", "message", { kind: "init" });
  expect(f.packets).toEqual([]);
  expect(f.composerRef.current.text).toBe("original draft");
  const feedback = vi.fn<(value: SubmissionFeedback) => void>();
  await f.parallel(
    "parallel",
    undefined,
    undefined,
    "parallel",
    feedback,
    undefined,
    undefined,
    undefined,
    undefined,
    f.proof,
  );
  await f.submit(
    "init",
    undefined,
    undefined,
    "message",
    feedback,
    undefined,
    { kind: "init" },
    undefined,
    undefined,
    f.proof,
  );
  expect(f.packets).toEqual([]);
  expect(feedback.mock.calls.every(([value]) => value.phase === "refused")).toBe(true);
  f.options.clientRef.current = undefined;
  await f.sender.submit(
    "stale",
    undefined,
    undefined,
    "message",
    feedback,
    undefined,
    undefined,
    undefined,
    undefined,
    f.proof,
  );
  expect(f.packets).toEqual([]);
  // Queue owner is an independent final admission boundary, not a UI-only promise.
  const queue = new TuiQueueSubmissions(new RamOutbox());
  expect(() =>
    queue.submit(
      {
        client: f.client,
        pair: f.pair as never,
        sessionId: uuid(1),
        permissionMode: "confirm",
        current: () => true,
      },
      { text: "wrong", intent: "parallel" },
      feedback,
      vi.fn(),
      undefined,
      undefined,
      { submissionId: uuid(2), current: () => true },
    ),
  ).toThrow();
  expect(f.pair.body.send).not.toHaveBeenCalled();
});
