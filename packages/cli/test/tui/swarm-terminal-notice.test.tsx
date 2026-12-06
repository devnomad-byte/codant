import { PassThrough } from "node:stream";
import { createElement, useState } from "react";
import { Box, Text, render, renderToString } from "ink";
import { expect, it, vi } from "vitest";
import { useDaemonSwarm } from "../../src/tui/daemon-swarm.js";
import type { TuiDaemonClient, SwarmSnapshotWire } from "../../src/tui/connection.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { StandardTarget } from "./streams.js";

// Actual hook and Ink. Only the peer replies and three private terminal streams are RAM.
// A failed body retains its original graph; no finally advances or closes unknown work.
const retained = new Set<unknown>();
it("DDD17 terminal notices distinguish execution end from goal acceptance", async () => {
  expect(retained.size).toBe(0);
  const jobs: {
    original: Promise<unknown>;
    label: string;
    settled: boolean;
    failed: boolean;
    cause?: unknown;
  }[] = [];
  function own<T>(original: Promise<T>, label: string): Promise<T> {
    const job = { original, label, settled: false, failed: false, cause: undefined as unknown };
    jobs.push(job);
    const observer = original.then(
      () => {
        job.settled = true;
      },
      (cause: unknown) => {
        job.settled = true;
        job.failed = true;
        job.cause = cause;
      },
    );
    const viewed = {
      original: observer,
      label: label + " observer",
      settled: false,
      failed: false,
      cause: undefined as unknown,
    };
    jobs.push(viewed);
    void observer.then(
      () => {
        viewed.settled = true;
      },
      (cause: unknown) => {
        viewed.settled = true;
        viewed.failed = true;
        viewed.cause = cause;
      },
    );
    return original;
  }
  const input = new PassThrough(),
    output = new StandardTarget(80, 24),
    errors = new StandardTarget(80, 24);
  Object.assign(input, { isTTY: false, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const streamErrors: unknown[] = [];
  const closes = [input, output, errors].map((stream) => {
    stream.on("error", (cause) => streamErrors.push(cause));
    return own(new Promise<void>((done) => stream.once("close", done)), "original stream close");
  });
  const calls: { method: string; seq: number }[] = [];
  let seq = 0;
  let malformed = false;
  const peer = {
    connected: true,
    swarmSnapshot() {
      calls.push({ method: "snapshot", seq });
      const snapshot: SwarmSnapshotWire = { seq, ants: [], tasks: [], pheromones: [] };
      return own(
        Promise.resolve(malformed ? { ...snapshot, ants: null } : snapshot),
        "original snapshot reply",
      );
    },
    swarmSubscribe(fromSeq: number) {
      expect(fromSeq).toBe(0);
      calls.push({ method: "subscribe", seq: fromSeq });
      return own(
        Promise.resolve({ subscribed: true, fromSeq, replay: [] }),
        "original subscribe reply",
      );
    },
  };
  const client = peer as unknown as TuiDaemonClient;
  const clientRef = { current: client as TuiDaemonClient | undefined };
  const observed: string[] = [];
  const observedAscii: (string | undefined)[] = [];
  const onEventRef: { current: (event: TuiDaemonEvent) => void } = {
    current: (): void => {
      throw new Error("Not mounted");
    },
  };
  let hook: ReturnType<typeof useDaemonSwarm> | undefined;
  let rendered: readonly string[] = [];
  const display = (rows: readonly string[]) =>
    createElement(
      Box,
      { flexDirection: "column" },
      ...rows.map((text, index) => createElement(Text, { key: index }, text)),
    );
  function Harness() {
    const [rows, setRows] = useState<readonly string[]>([]);
    rendered = rows;
    onEventRef.current = (event) => {
      if (event.kind !== "system") throw new Error("Unexpected terminal projection");
      observed.push(event.text);
      observedAscii.push(event.asciiText);
      setRows([...observed]);
    };
    hook = useDaemonSwarm(clientRef, onEventRef, true);
    return display(rows);
  }
  let app: ReturnType<typeof render>;
  try {
    app = render(createElement(Harness), {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: errors as unknown as NodeJS.WriteStream,
      interactive: false,
      patchConsole: false,
      exitOnCtrlC: false,
    });
  } catch (cause) {
    retained.add({
      input,
      output,
      errors,
      jobs,
      closes,
      peer,
      calls,
      observed,
      streamErrors,
      cause,
    });
    throw cause;
  }
  const exited = own(app.waitUntilExit(), "original Ink exit");
  const graph = {
    app,
    exited,
    input,
    output,
    errors,
    jobs,
    closes,
    peer,
    calls,
    observed,
    streamErrors,
  };
  try {
    await own(
      vi.waitFor(() => expect(hook).toBeDefined(), { timeout: 1000, interval: 5 }),
      "mount observation",
    );
    if (!hook) throw new Error("Original hook not mounted");
    hook.startSwarm(client);
    await own(
      vi.waitFor(() => expect(hook?.swarm.loaded).toBe(true), { timeout: 1000, interval: 5 }),
      "initial sync observation",
    );
    const taskId = "81fc50c4-99be-4e83-b9b6-db36b0cd9a55";
    const statuses = ["completed", "failed", "cancelled"] as const;
    const labels = ["执行已结束", "任务失败", "任务取消"] as const;
    for (const [index, status] of statuses.entries()) {
      seq = index + 1;
      hook.receiveSwarm(client, { type: "task/status", seq, taskId, status });
      await own(hook.refreshSwarm(), "original hook refresh");
      const expected = `▸ ${labels[index]}：${taskId}\n查看：/ants ${taskId}`;
      await own(
        vi.waitFor(
          () => {
            expect(rendered).toHaveLength(index + 1);
            expect(rendered[index]).toBe(expected);
            expect(hook?.swarm.seq).toBe(seq);
            expect(hook?.swarm.phase).toBeUndefined();
            expect(hook?.swarm.error).toBeUndefined();
          },
          { timeout: 1000, interval: 5 },
        ),
        "render observation",
      );
      const frame = renderToString(display(rendered), { columns: 80 });
      expect(frame).toContain(labels[index]);
      expect(frame).toContain(taskId);
      expect(frame).not.toContain("任务完成");
      expect(frame).toMatchSnapshot(status);
    }
    expect(observed).toEqual(labels.map((label) => `▸ ${label}：${taskId}\n查看：/ants ${taskId}`));
    expect(observedAscii).toEqual(
      ["Execution finished", "Task failed", "Task cancelled"].map(
        (label) => `${label}: ${taskId}\nView: /ants ${taskId}`,
      ),
    );
    expect(calls.filter((call) => call.method === "subscribe")).toEqual([
      { method: "subscribe", seq: 0 },
    ]);
    expect(calls.at(-1)).toEqual({ method: "snapshot", seq: 3 });
    malformed = true;
    await own(hook.refreshSwarm(), "malformed refresh");
    await own(
      vi.waitFor(
        () => {
          expect(hook?.swarm.phase).toBe("failed");
          expect(hook?.swarm.loaded).toBe(true);
          expect(hook?.swarm.error).toBe("Invalid swarm snapshot");
        },
        { timeout: 1000, interval: 5 },
      ),
      "ASCII error projection",
    );
    expect(streamErrors).toEqual([]);
    await Promise.resolve(); // Observe the already returned final render-wait observer.
    for (const job of jobs.filter(
      (job) =>
        !job.label.startsWith("original stream close") &&
        !job.label.startsWith("original Ink exit"),
    )) {
      expect(job.settled, job.label).toBe(true);
      expect(job.failed, job.label).toBe(false);
    }
    hook.resetSwarm();
    clientRef.current = undefined;
    peer.connected = false;
    app.unmount();
    await exited;
    for (const stream of [output, errors]) {
      await own(
        new Promise<void>((done, reject) =>
          stream.write("", (cause) => (cause ? reject(cause) : done())),
        ),
        "original output barrier",
      );
    }
    input.resume();
    for (const stream of [input, output, errors]) {
      await own(
        new Promise<void>((done, reject) =>
          stream.end((cause?: Error | null) => (cause ? reject(cause) : done())),
        ),
        "original stream end",
      );
    }
    await own(Promise.all(closes), "original stream closes");
    await Promise.resolve(); // Only observe already returned original promise views.
    expect([input, output, errors].every((stream) => stream.closed)).toBe(true);
    expect(streamErrors).toEqual([]);
    for (const job of jobs) {
      expect(job.settled, job.label).toBe(true);
      expect(job.failed, job.label).toBe(false);
    }
  } catch (cause) {
    retained.add({ ...graph, hook, rendered, cause });
    throw cause;
  }
});
