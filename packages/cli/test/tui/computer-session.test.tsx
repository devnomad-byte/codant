import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createElement } from "react";
import { render, Text } from "ink";
import { expect, it, vi } from "vitest";

import { createDesktopClient } from "../../../api/src/desktop-client.js";
import { ComputerController } from "../../src/tui/computer-controller.js";
import type { ComputerOwner } from "../../src/tui/computer-controller.js";
import type { SessionState, TuiDaemonClient } from "../../src/tui/connection.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { useDaemonComputer } from "../../src/tui/daemon-computer.js";
import { fakeStdin, StandardTarget } from "./streams.js";

// Actual desktop client, React effect and Ink renderer. RPC and terminal streams are RAM;
// no daemon/native factory, model, screen, clipboard, process or file operation is invoked.
it("WIKI125 mounts the actual desktop hook with a real chat ID and contains status errors", async () => {
  const sessionId = `chat-${Date.now().toString(36)}-${randomUUID()}`;
  let failed = false;
  const call = vi.fn(async () => {
    if (failed) throw new Error("original status response unavailable");
    return { sessionId, accesses: [] };
  });
  const desktop = createDesktopClient({ isCurrent: () => true, supported: () => true, call });
  const client = Object.assign(new EventEmitter(), {
    connected: true,
    supportsDesktop: true,
    desktop,
  }) as unknown as TuiDaemonClient;
  const clientRef = { current: client },
    sessionIdRef = { current: sessionId },
    events: TuiDaemonEvent[] = [];
  const onEventRef = { current: (event: TuiDaemonEvent) => events.push(event) };
  const scene = { owner: {}, isCurrent: () => client.connected };
  const sessionOwner = () => scene;
  const initializeSession = async () => ({ client, sessionId });
  let view: ReturnType<typeof useDaemonComputer> | undefined;
  function Harness({ state }: { state: SessionState }) {
    view = useDaemonComputer({
      clientRef,
      sessionIdRef,
      state,
      onEventRef,
      initializeSession,
      sessionOwner,
    });
    return createElement(
      Text,
      {},
      `${view.state.phase}\n${events.map((e) => (e.kind === "system" ? e.text : "")).join("\n")}`,
    );
  }
  const input = fakeStdin(),
    output = new StandardTarget(80, 24);
  const mounted = render(
    createElement(Harness, { state: { status: "connected", sessionId } as SessionState }),
    {
      stdin: input,
      stdout: output as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  try {
    await vi.waitFor(() => expect(view?.state.snapshot?.sessionId).toBe(sessionId));
    expect(call).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    failed = true;
    sessionIdRef.current = "";
    mounted.rerender(
      createElement(Harness, { state: { status: "connected", sessionId: "" } as SessionState }),
    );
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(view?.state.phase).toBe("unknown");
    expect(call).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "system" });
    expect(view?.state.notice).toContain("sessionId");
    await vi.waitFor(() => expect(output.bytes).toContain("宿主状态未确认"));
    sessionIdRef.current = sessionId;
    mounted.rerender(
      createElement(Harness, { state: { status: "connected", sessionId } as SessionState }),
    );
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(view?.state.notice).toBe("original status response unavailable");
    expect(events[1]).toEqual({
      kind: "system",
      text: "宿主状态未确认：original status response unavailable",
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(client.listenerCount("desktopChanged")).toBe(1);
    expect(client.listenerCount("stateChange")).toBe(1);
  } finally {
    mounted.unmount();
    await mounted.waitUntilExit();
    input.destroy();
    output.destroy();
  }
  expect(client.listenerCount("desktopChanged")).toBe(0);
  expect(client.listenerCount("stateChange")).toBe(0);
});

it("WIKI125 bounds and deduplicates visible errors and ignores the retired scene", () => {
  const report = vi.fn(),
    changed = vi.fn(),
    controller = new ComputerController(changed, report);
  let current = true;
  const owner = {
    identity: {},
    sessionId: "chat-legacy",
    current: () => current,
  } as ComputerOwner;
  const error = new Error("failure\u001b[31m\n" + "x".repeat(2048));
  controller.unavailable(owner, error);
  controller.unavailable({ ...owner }, error);
  expect(report).toHaveBeenCalledTimes(1);
  expect(controller.state.notice?.length).toBeLessThanOrEqual(512);
  expect(controller.state.notice).not.toContain("\u001b");
  expect(report.mock.calls[0]?.[0]).toContain("\\u{1b}");
  current = false;
  controller.unavailable(owner, new Error("late retired scene"));
  expect(report).toHaveBeenCalledTimes(1);
  current = true;
  controller.receive(owner, { sessionId: owner.sessionId, accesses: [] });
  controller.unavailable(owner, error);
  expect(report).toHaveBeenCalledTimes(2);
});
