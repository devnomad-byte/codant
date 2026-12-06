import { createElement } from "react";
import { render, Text } from "ink";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import type { LocalImageInputs } from "@codant/api/local-image-input";
import type { QueuedInputBody } from "@codant/api/session-queue-protocol";

import { Composer } from "../../src/tui/composer.js";
import type { DaemonHook } from "../../src/tui/daemon-types.js";
import { useDaemonMessages } from "../../src/tui/daemon-messages.js";
import { ImageDraft } from "../../src/tui/image-draft.js";
import type { InputQueueObserver } from "../../src/tui/input-queue-observer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { useQueueOriginals } from "../../src/tui/queue-originals.js";
import { TuiQueueSubmissions } from "../../src/tui/queue-submissions.js";
import { useRootInput } from "../../src/tui/root-input.js";
import { fitScreenModel, TuiView, type ScreenModel, type ScreenProps } from "../../src/tui/view.js";
import { RamOutbox } from "./ram-outbox.js";
import { fakeStdin, StandardTarget } from "./streams.js";

// Actual Ink input parsing, Root's input handler and draft owner; daemon and storage are RAM.
// This fixture opens no daemon, network, model, subprocess, file or cleanup script.
it.each([
  [false, "without approval"],
  [true, "while approval drafting"],
])(
  "restored Ctrl+T %s %s",
  async (approvalDrafting) => {
    const sessionId = "session-S",
      target = { sessionId, taskId: "task-A", agentId: "ant-A", generation: 3 };
    const activity = {
      sessionId,
      queueVersion: 1,
      activity: {
        sessionId,
        kind: "message" as const,
        origin: "session" as const,
        phase: "running" as const,
        identity: target,
      },
      guidanceOpen: true,
    };
    const sent = vi.fn(async () => {
      throw new Error("Mode selection must not send a draft");
    });
    const pair = {
      client: { supported: true, interactive: true, activity: vi.fn(async () => activity) },
      body: { send: sent },
    };
    const observer = {
      pair,
      sessionId,
      instanceId: "fixture-daemon",
      current: true,
    } as unknown as InputQueueObserver;
    const queue = new TuiQueueSubmissions(new RamOutbox());
    const daemon = {
      workspaceRoot: () => process.cwd(),
      state: { status: "connected", sessionId, permissionMode: "confirm" },
      durableInputs: queue,
      inputQueue: {
        supported: true,
        capture: () => observer,
        state: { phase: "ready", sessionId, activity },
      },
    } as unknown as DaemonHook;
    const composer = { current: new Composer() },
      generation = { current: 0 };
    const images = new ImageDraft(
      { drain: async () => [], hasActiveWork: false } as unknown as LocalImageInputs,
      () => {},
      () => {},
    );
    let originals: ReturnType<typeof useQueueOriginals> | undefined;
    const modelRef = { current: undefined as ScreenModel | undefined };
    const layout = computeLayout({ columns: 24, rows: 10, hasMessages: false });
    function Probe() {
      const messages = useDaemonMessages();
      originals = useQueueOriginals(
        daemon,
        composer,
        images,
        generation,
        messages.addMessage,
        () => {},
        messages.onDaemonEvent,
        messages.captureScene,
      );
      if (approvalDrafting) {
        const mode = originals.restored?.delivery.mode;
        const label =
          mode === "steer" ? "指导当前任务" : mode === "interrupt-send" ? "停止后发送" : "排队发送";
        modelRef.current = fitScreenModel({
          layout,
          ascii: false,
          accent: undefined,
          brandFrame: 0,
          cwd: "fixture",
          version: "fixture",
          probe: { status: "ok" },
          approval: undefined,
          messages: [],
          messageScroll: 0,
          draftLines: [{ text: composer.current.text }],
          cursorVisual: { row: 0, column: 0 },
          pendingImages: images.images,
          pasteMode: false,
          mentionPanel: undefined,
          approvalDraftHint: "待审批 Ctrl+E返回",
          approvalQueueHint: "支持共享队列",
          approvalDraftMode: label,
          sendMode: label,
          ...(originals.modeMenuOpen
            ? { approvalMenuHint: ["1排队 2停止后发送", "3指导 Esc取消"] }
            : {}),
          computer: { phase: "ready" },
          helpOpen: false,
          helpScroll: 0,
          statusOpen: false,
          contextOpen: false,
          contextData: undefined,
          compactCount: 0,
          memoryOpen: false,
          sessionsOpen: false,
          sessionList: [],
          sessionCursor: 0,
          swarm: undefined,
          exitConfirm: false,
          screenReader: false,
        } satisfies ScreenProps);
      }
      useRootInput({
        queueEditor: originals,
        exitingRef: { current: false },
        exitConfirm: false,
        approvalId: approvalDrafting ? "A" : undefined,
        ...(approvalDrafting
          ? {
              approvalDraft: { ref: { current: true }, stale: false, set: () => {} },
              modelRef,
              layout,
            }
          : {}),
        setupPanel: { controller: { open: false } },
        modelPanel: { open: false },
        queuePanel: { state: { open: false } },
        mcpPanel: { open: false },
        skillPanel: { open: false },
        helpOpen: false,
        contextOpen: false,
        memoryOpen: false,
        swarmOpen: false,
        copy: { state: { open: false } },
        sessionsOpen: false,
        statusOpen: false,
        workspaceDiff: { state: { open: false } },
      } as unknown as Parameters<typeof useRootInput>[0]);
      if (approvalDrafting && modelRef.current)
        return createElement(TuiView, { model: modelRef.current, accent: undefined });
      return createElement(
        Text,
        null,
        [
          composer.current.text,
          originals.label,
          ...messages.messages.map((message) => message.text),
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    const input = fakeStdin(),
      output = new StandardTarget(approvalDrafting ? 24 : 200, approvalDrafting ? 10 : 40),
      errors = new StandardTarget(200, 40);
    const closed = [input, output, errors].map(
      (stream) => new Promise<void>((done) => stream.once("close", done)),
    );
    let app: ReturnType<typeof render> | undefined, exited: Promise<void> | undefined;
    try {
      app = render(createElement(Probe), {
        stdin: input,
        stdout: output as unknown as NodeJS.WriteStream,
        stderr: errors as unknown as NodeJS.WriteStream,
        debug: true,
        interactive: false,
        exitOnCtrlC: false,
        patchConsole: false,
      });
      exited = app.waitUntilExit();
      void exited.catch(() => {});
      await vi.waitFor(() => {
        expect(originals).toBeDefined();
        expect(input.listenerCount("readable")).toBeGreaterThan(0);
      });
      const body: QueuedInputBody = {
        text: "原正文",
        intent: "message",
        permissionCeiling: "plan",
        files: [{ path: "reference.txt" }],
        images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
      };
      originals?.edit(body, undefined, observer);
      await vi.waitFor(() => expect(originals?.restored?.body.text).toBe(body.text));
      const originalComposer = composer.current,
        originalPictures = images.images,
        originalFiles = originals?.restored?.body.files;

      for (const [key, mode] of [
        ["1", "queue"],
        ["2", "interrupt-send"],
        ["3", "steer"],
      ] as const) {
        input.write("\x14");
        await vi.waitFor(() => expect(originals?.modeMenuOpen).toBe(true));
        await app.waitUntilRenderFlush();
        const frame = stripVTControlCharacters(
          output.chunks
            .findLast((chunk) => stripVTControlCharacters(chunk.toString()).trim())
            ?.toString() ?? "",
        );
        if (approvalDrafting) {
          expect(frame).toContain("1排队 2停止后发送");
          expect(frame).toContain("3指导 Esc取消");
          expect(modelRef.current?.approvalDraftMenuVisible).toBe(true);
        } else expect(frame).toContain("1排队 2停止后发送 3指导 Esc取消");
        input.write(key);
        await vi.waitFor(() => {
          expect(originals?.modeMenuOpen).toBe(false);
          expect(originals?.restored?.delivery.mode).toBe(mode);
        });
        expect(composer.current).toBe(originalComposer);
        expect(composer.current.text).toBe(body.text);
        expect(images.images).toBe(originalPictures);
        expect(originals?.restored?.body.files).toEqual(originalFiles);
        expect(originals?.restored?.body.permissionCeiling).toBe("plan");
        if (mode !== "queue" && originals?.restored?.delivery.mode !== "queue")
          expect(originals?.restored?.delivery.target).toEqual(target);
        expect(sent).not.toHaveBeenCalled();
      }
      expect(pair.client.activity).toHaveBeenCalledTimes(2);
    } finally {
      const failures: unknown[] = [];
      const settle = async (operation: () => unknown | Promise<unknown>) => {
        try {
          await operation();
        } catch (error) {
          failures.push(error);
        }
      };
      await settle(() => queue.close());
      await settle(() => app?.unmount());
      if (exited) await settle(() => exited);
      await settle(() => images.drain());
      for (const stream of [input, output, errors]) stream.destroy();
      await settle(() => Promise.all(closed));
      if (failures.length > 0) throw new AggregateError(failures, "Ink fixture close failed");
    }
  },
  20_000,
);
