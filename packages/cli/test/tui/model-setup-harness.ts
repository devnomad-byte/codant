import { createElement } from "react";
import { render, renderToString, useInput, usePaste } from "ink";
import type { PassThrough } from "node:stream";
import { expect, vi } from "vitest";
import { useModelSetupPanel } from "../../src/tui/model-setup-panel.js";
import { fitScreenModel, TuiView } from "../../src/tui/view.js";
import type { ScreenModel, ScreenProps } from "../../src/tui/view.js";
import { computeLayout } from "../../src/tui/layout.js";
import { Composer } from "../../src/tui/composer.js";
import { StandardTarget, fakeStdin } from "./streams.js";
import type { RawRecorder } from "./streams.js";
import { setupPeer } from "./model-setup-fixture.js";

export const setupWork: {
  original: Promise<unknown>;
  label: string;
  done: boolean;
  reason?: unknown;
}[] = [];
export const setupFailures: unknown[] = [];
export function own<T>(original: Promise<T>, label: string): Promise<T> {
  if (setupWork.some((job) => job.original === original)) return original;
  const job: { original: Promise<T>; label: string; done: boolean; reason?: unknown } = {
    original,
    label,
    done: false,
  };
  setupWork.push(job);
  void original.then(
    () => {
      job.done = true;
    },
    (reason: unknown) => {
      job.done = true;
      job.reason = reason;
    },
  );
  return original;
}
export function mountSetup(
  explicit = true,
  columns = 80,
  rows = 24,
  ascii = false,
  chrome?: Pick<ScreenProps, "computer" | "sendMode">,
) {
  const peer = setupPeer(),
    composer = new Composer("原草稿与图片保留");
  const saved = vi.fn(() => own(Promise.resolve(), "header-refresh"));
  const input = fakeStdin() as ReturnType<typeof fakeStdin> &
    PassThrough & {
      recorder: RawRecorder;
    };
  const output = new StandardTarget(columns, rows),
    errors = new StandardTarget(columns, rows);
  const closes = [input, output, errors].map((stream) => {
    const original = own(
      new Promise<void>((done) => {
        stream.once("close", done);
      }),
      "stream-close",
    );
    stream.on("error", (cause) => {
      setupFailures.push(cause);
    });
    return { stream, original };
  });
  let panel: ReturnType<typeof useModelSetupPanel> | undefined, model: ScreenModel | undefined;
  let approval: ScreenProps["approval"];
  function Probe() {
    panel = useModelSetupPanel(peer.source, explicit, saved, ascii);
    const props: ScreenProps = {
      ...chrome,
      layout: computeLayout({ columns, rows, hasMessages: true }),
      ascii,
      accent: undefined,
      brandFrame: 0,
      cwd: "/RAM/work",
      version: "fixture",
      probe: { status: "ok" },
      approval,
      messages: [
        { id: 1, text: "原任务保留", at: new Date("2026-10-21T00:00:00Z"), kind: "assistant" },
      ],
      messageScroll: 0,
      draftLines: [{ text: composer.text }],
      cursorVisual: { row: 0, column: 0 },
      pasteMode: false,
      mentionPanel: undefined,
      pendingImages: [{ label: "original.png", mime: "image/png", dataB64: "AQID" }],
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
      setupOpen: panel.controller.open,
      ...(panel.controller.open ? { setup: panel.controller.view } : {}),
    };
    model = fitScreenModel(props);
    useInput((text, key) => {
      if (panel?.controller.open && approval === undefined) panel.handleKey(text, key, model);
    });
    usePaste((text) => {
      if (panel?.controller.open && approval === undefined) panel.paste(text, model);
    });
    return createElement(TuiView, { model, accent: undefined });
  }
  const app = render(createElement(Probe), {
    stdin: input,
    stdout: output as unknown as typeof process.stdout,
    stderr: errors as unknown as typeof process.stderr,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = own(app.waitUntilExit(), "ink-exit");
  const get = () => {
    if (!panel || !model) throw new Error("Setup not mounted");
    return { panel, model, view: panel.controller.view };
  };
  const wait = (predicate: () => boolean) =>
    own(
      vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 1000, interval: 5 }),
      "observe",
    );
  const rendered = (predicate: () => boolean) =>
    wait(() => {
      const current = get();
      return (
        (current.panel.controller.open
          ? current.model.setupViewport?.owner === current.view.owner
          : current.model.setupViewport === undefined) && predicate()
      );
    });
  const press = (key: string) =>
    own(
      new Promise<void>((done, reject) => {
        input.write(key, (error) => {
          if (error) reject(error);
          else done();
        });
      }),
      "input-write",
    );
  const visible = () =>
    get()
      .model.lines.map((line) => line.map((seg) => seg.text).join(""))
      .join("\n");
  const frame = (name: string) => {
    const text = renderToString(createElement(TuiView, { model: get().model, accent: undefined }), {
      columns,
    });
    expect(text).toMatchSnapshot(name);
    return text;
  };
  const reveal = async (predicate: () => boolean) => {
    for (let count = 0; count < 24 && !predicate(); count++) {
      await press("\u001b[6~");
      await rendered(() => !get().view.busy);
    }
    await rendered(predicate);
  };
  const choose = async (id: string) => {
    await rendered(() => !get().view.busy);
    const target = get().view.choices.findIndex((item) => item.id === id);
    if (target < 0) throw new Error("Original setup action unavailable: " + id);
    const delta = target - get().view.selected;
    for (let count = 0; count < Math.abs(delta); count++)
      await press(delta < 0 ? "\u001b[A" : "\u001b[B");
    await reveal(
      () =>
        get().model.setupSelection?.action === id &&
        get().model.setupSelection?.owner === get().view.owner,
    );
    await press("\r");
  };
  const enter = async (text: string, replace = false) => {
    await reveal(
      () => get().view.field !== undefined && get().model.setupInput === get().view.field?.owner,
    );
    if (replace) {
      const count = get().view.field?.display.replace(get().view.ascii ? "|" : "▏", "").length ?? 0;
      for (let n = 0; n < count; n++) await press("\u007f");
    }
    if (text) await press(text);
    await choose("field");
  };
  let closing: Promise<void> | undefined;
  return {
    peer,
    saved,
    composer,
    get,
    wait,
    rendered,
    press,
    choose,
    enter,
    reveal,
    visible,
    frame,
    bytes: () => output.bytes,
    resize: (nextColumns: number, nextRows: number) => {
      columns = nextColumns;
      rows = nextRows;
      output.columns = columns;
      output.rows = rows;
      output.emit("resize");
      app.rerender(createElement(Probe));
    },
    approve: (value: ScreenProps["approval"]) => {
      approval = value;
      app.rerender(createElement(Probe));
    },
    close: () =>
      (closing ??= own(
        (async () => {
          await get().panel.controller.close();
          app.unmount();
          await exited;
          for (const stream of [output, errors])
            await own(
              new Promise<void>((done, reject) => {
                stream.write("", (error) => {
                  if (error) reject(error);
                  else done();
                });
              }),
              "write-barrier",
            );
          for (const close of closes) close.stream.destroy();
          await Promise.all(closes.map((close) => close.original));
          expect(closes.every((close) => close.stream.closed)).toBe(true);
          expect(input.recorder.rawModeCalls.at(-1) ?? false).toBe(false);
        })(),
        "fixture-close",
      )),
  };
}
