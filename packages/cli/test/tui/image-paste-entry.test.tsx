import { createElement } from "react";
import { join } from "node:path";
import { renderToString, Text } from "ink";
import type { Key, useInput } from "ink";
import type * as Ink from "ink";
import type { CapturedImage, LocalImageInputs } from "@codant/api/local-image-input";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Composer } from "../../src/tui/composer.js";
import { useDaemonDraft } from "../../src/tui/daemon-draft.js";
import { pasteTaskText } from "../../src/tui/draft-image-paste.js";
import { ImageDraft } from "../../src/tui/image-draft.js";
import { imageDraftLines } from "../../src/tui/image-draft-view.js";
import { computeLayout } from "../../src/tui/layout.js";
import { useRootInput } from "../../src/tui/root-input.js";
import type { ScreenProps } from "../../src/tui/view.js";
import { helpLines } from "../../src/tui/view.js";

const input = vi.hoisted(() => ({
  handler: undefined as Parameters<typeof useInput>[0] | undefined,
}));
vi.mock("ink", async (original) => ({
  ...(await original<typeof Ink>()),
  useInput: (handler: Parameters<typeof useInput>[0]) => {
    input.handler = handler;
  },
}));

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const captured: CapturedImage = {
  image: { mime: "image/png", dataB64: png, detail: "auto" },
  name: "clipboard-fixture.png",
  sizeBytes: Buffer.from(png, "base64").length,
};
const drafts: ImageDraft[] = [];
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const workspace = process.platform === "win32" ? "D:\\fixture" : "/fixture";
const fullImagePath = join(workspace, "参考 图片.png");

/** The local acquisition owner is RAM only; no clipboard, file or child backend is imported. */
function fixture(ascii = false) {
  const local = {
    readClipboard: vi.fn<LocalImageInputs["readClipboard"]>(async (_signal, detail) => ({
      ...captured,
      image: { ...captured.image, detail: detail ?? "auto" },
    })),
    readFile: vi.fn<LocalImageInputs["readFile"]>(async () => captured),
    readScreen: vi.fn<LocalImageInputs["readScreen"]>(async () => ({
      ...captured,
      name: "screen-fixture.png",
    })),
    cancelScreen: vi.fn<LocalImageInputs["cancelScreen"]>(async () => {}),
    drain: vi.fn<LocalImageInputs["drain"]>(async () => []),
    hasActiveWork: false,
  };
  const report = vi.fn();
  const draft = new ImageDraft(local as unknown as LocalImageInputs, vi.fn(), report, ascii);
  drafts.push(draft);
  return { draft, local, report };
}

afterEach(async () => {
  for (const draft of drafts.splice(0)) await draft.drain();
  input.handler = undefined;
});

function imageEditor(draft: ImageDraft, text = "", maxBytes?: number) {
  const editor = { current: new Composer(text, maxBytes) };
  const revision = { current: 0 };
  let visible = true;
  const options: Parameters<typeof pasteTaskText>[1] = {
    workspace,
    editor,
    revision,
    images: draft,
    insert: (edit) => {
      edit();
      revision.current += 1;
    },
    allowsAttachment: () => visible,
  };
  return {
    editor,
    revision,
    paste: (text: string) => pasteTaskText(text, options),
    hide: () => (visible = false),
  };
}

function ctrlV(overrides: Partial<Key> = {}): Key {
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageDown: false,
    pageUp: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: true,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    super: false,
    hyper: false,
    capsLock: false,
    numLock: false,
    eventType: "press",
    ...overrides,
  };
}

function route(captureClipboard: () => void, overrides: Record<string, unknown> = {}) {
  // Only the current input callback is invoked. Unused actions never mount Root or a daemon.
  useRootInput({
    exitingRef: { current: false },
    approvalId: undefined,
    queuePanel: { state: { open: false } },
    mcpPanel: { open: false },
    skillPanel: { open: false },
    helpOpen: false,
    contextOpen: false,
    memoryOpen: false,
    swarmOpen: false,
    sessionsOpen: false,
    statusOpen: false,
    exitConfirm: false,
    workspaceDiff: { state: { open: false } },
    modelRef: { current: undefined },
    composerRef: { current: new Composer() },
    draftGenerationRef: { current: 0 },
    layout: computeLayout({ columns: 120, rows: 40, hasMessages: false }),
    daemonHook: { state: { busy: false }, noteKeystroke: vi.fn() },
    captureClipboard,
    ...overrides,
  } as unknown as Parameters<typeof useRootInput>[0]);
  const handler = input.handler;
  if (handler === undefined) throw new Error("Original Root input callback was not registered");
  return handler;
}

describe("WIKI-060 explicit image paste entry", () => {
  it("adds a quoted full image path while restoring the exact original text and cursor", async () => {
    const { draft, local } = fixture();
    const input = imageEditor(draft, "看这个👩‍💻再看旧图");
    const original = input.editor.current;
    original.setCursor(3);
    input.paste(`"${fullImagePath}"`);
    expect(original.text).toBe(`看这个"${fullImagePath}"👩‍💻再看旧图`);
    await flush();
    expect(input.editor.current).toBe(original);
    expect(original.text).toBe("看这个👩‍💻再看旧图");
    expect(original.cursor).toBe(3);
    expect(local.readFile).toHaveBeenCalledExactlyOnceWith(
      workspace,
      fullImagePath,
      expect.any(AbortSignal),
      "auto",
    );
    expect(draft.images.map((image) => image.name)).toEqual([captured.name]);
  });

  it("keeps ordinary paste, command and hidden-editor text on their original path without reading", async () => {
    const { draft, local } = fixture();
    for (const text of [
      "relative.png",
      "https://example.invalid/test.png",
      `file://${fullImagePath}`,
      `${fullImagePath}\nmore text`,
      `/image ${fullImagePath}`,
      String.raw`\\host\share\image.png`,
      String.raw`D:relative.png`,
      String.raw`D:\absolute.png:stream.png`,
    ]) {
      const input = imageEditor(draft);
      input.paste(text);
      expect(input.editor.current.text).toBe(text);
    }
    const command = imageEditor(draft, "/image ");
    command.paste(fullImagePath);
    expect(command.editor.current.text).toBe(`/image ${fullImagePath}`);
    const hidden = imageEditor(draft);
    hidden.hide();
    hidden.paste(fullImagePath);
    expect(hidden.editor.current.text).toBe(fullImagePath);
    imageEditor(draft, "", 8).paste(fullImagePath);
    await flush();
    expect(local.readFile).not.toHaveBeenCalled();
    expect(draft.images).toEqual([]);
  });

  it("retains the pasted text when reading fails, the user edits, or the image draft is full", async () => {
    const { draft, local, report } = fixture();
    const input = imageEditor(draft);
    local.readFile.mockRejectedValueOnce(new Error("outside workspace"));
    input.paste(fullImagePath);
    await flush();
    expect(input.editor.current.text).toBe(fullImagePath);
    expect(report).toHaveBeenLastCalledWith("图片未加入：outside workspace");
    const pending = Promise.withResolvers<CapturedImage>();
    local.readFile.mockReturnValueOnce(pending.promise);
    const typing = imageEditor(draft);
    try {
      typing.paste(fullImagePath);
      await flush();
      typing.editor.current.insert(" see this");
      typing.revision.current += 1;
      pending.resolve(captured);
      await flush();
      expect(typing.editor.current.text).toBe(`${fullImagePath} see this`);
      expect(draft.images).toHaveLength(0);
    } finally {
      pending.resolve(captured);
    }
    draft.update(Array.from({ length: 4 }, () => ({ ...captured.image, label: captured.name })));
    const full = imageEditor(draft);
    full.paste(fullImagePath);
    await flush();
    expect(full.editor.current.text).toBe(fullImagePath);
    expect(local.readFile).toHaveBeenCalledTimes(2);
    expect(draft.images).toHaveLength(4);
  });

  it("holds Enter before the paste resolves and until the changed attachment draft can be shown", async () => {
    const { draft } = fixture();
    const input = imageEditor(draft, "Describe this: ");
    const messages: string[] = [];
    const daemon = { state: { status: "connected" }, submit: vi.fn() };
    let submit: ReturnType<typeof useDaemonDraft> | undefined;
    function Probe() {
      submit = useDaemonDraft({
        ascii: true,
        daemon: daemon as unknown as Parameters<typeof useDaemonDraft>[0]["daemon"],
        composerRef: input.editor,
        clearImages: vi.fn(),
        imageOwner: draft,
        pendingImages: draft.images,
        capturing: draft.capturing,
        draftGenerationRef: input.revision,
        addMessage: (text) => messages.push(text),
      });
      return createElement(Text, {}, "Draft input");
    }
    renderToString(createElement(Probe));
    if (submit === undefined) throw new Error("Draft submit callback was not rendered");
    input.paste(fullImagePath);
    submit();
    await flush();
    submit();
    expect(messages).toEqual([
      "Image capture is still running. Wait before sending. Draft kept.",
      "The draft attachments just changed. Review them before sending.",
    ]);
    expect(daemon.submit).not.toHaveBeenCalled();
  });

  it("uses the original clipboard/detail draft path, rejects arguments and preserves ./paste file input", async () => {
    const { draft, local, report } = fixture();
    draft.command("detail high", "/workspace");
    draft.command(" paste ", "/workspace");
    await flush();
    expect(local.readClipboard).toHaveBeenCalledWith(expect.any(AbortSignal), "high");
    expect(draft.images).toMatchObject([{ mime: "image/png", dataB64: png, detail: "high" }]);
    draft.command("paste extra", "/workspace");
    draft.command("paste --detail low", "/workspace");
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("用法：/image paste"));
    expect(local.readClipboard).toHaveBeenCalledTimes(1);
    expect(local.readFile).not.toHaveBeenCalled();
    draft.command("./paste", "/workspace");
    await flush();
    expect(local.readFile).toHaveBeenCalledWith(
      "/workspace",
      "./paste",
      expect.any(AbortSignal),
      "high",
    );
    expect(draft.images).toHaveLength(2);
  });

  it("keeps the draft and an actionable message when the clipboard has no image", async () => {
    const { draft, local, report } = fixture();
    draft.update([{ ...captured.image, label: "existing" }]);
    local.readClipboard.mockResolvedValueOnce(undefined);
    draft.command("paste", "/workspace");
    await flush();
    expect(draft.images).toHaveLength(1);
    expect(draft.images[0]?.label).toBe("existing");
    expect(report).toHaveBeenCalledWith("剪贴板没有可用图片；可使用 /image <路径>。");
  });

  it("shows actionable ASCII image input feedback and keeps the original draft", async () => {
    const { draft, local, report } = fixture(true);
    draft.command("", workspace);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("/image paste"));
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("WORKSPACE_IMAGE_PATH"));
    draft.command("remove 1", workspace);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("Invalid image number"));
    draft.command("detail 1 low", workspace);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("Invalid image number"));
    draft.command("paste extra", workspace);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("Usage: /image paste"));
    expect(local.readClipboard).not.toHaveBeenCalled();
    expect(local.readFile).not.toHaveBeenCalled();

    const existing = { ...captured.image, label: "现有附件" };
    draft.update([existing]);
    draft.command("detail high", workspace);
    expect(report).toHaveBeenLastCalledWith("New images will use detail=high.");
    local.readClipboard.mockResolvedValueOnce(undefined);
    draft.command("paste", workspace);
    await flush();
    expect(report).toHaveBeenLastCalledWith(
      expect.stringContaining("No image found on the clipboard"),
    );
    expect(local.readClipboard).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), "high");
    expect(draft.images[0]).toBe(existing);

    local.readFile.mockRejectedValueOnce(new Error("原读取错误"));
    const replaceText = vi.fn();
    draft.pastedPath(workspace, fullImagePath, { current: () => true, replaceText });
    await flush();
    expect(report).toHaveBeenLastCalledWith(
      "Image not added: 原读取错误\nThe pasted text remains in the draft.",
    );
    expect(replaceText).not.toHaveBeenCalled();
    expect(draft.images[0]).toBe(existing);

    const full = Array.from({ length: 4 }, (_, index) => ({
      ...existing,
      label: `Image ${index + 1}`,
    }));
    draft.update(full);
    draft.command("paste", workspace);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("Up to 4 images"));
    expect(local.readClipboard).toHaveBeenCalledTimes(1);
    expect(draft.images).toBe(full);

    const text = report.mock.calls.map(([message]) => String(message)).join("\n");
    expect(text.replaceAll("原读取错误", "")).not.toMatch(/[^\x20-\x7e\n]/u);
    expect(renderToString(createElement(Text, null, text), { columns: 100 })).toMatchSnapshot();
  });

  it("reads concurrently but renders attachments in the order the user added them", async () => {
    const { draft, local } = fixture();
    const first = Promise.withResolvers<CapturedImage>();
    const originalName = "剪贴板截图";
    const firstImage: CapturedImage = {
      ...captured,
      name: originalName,
      image: { ...captured.image, detail: "high" },
    };
    local.readFile.mockReturnValueOnce(first.promise);
    local.readClipboard.mockResolvedValueOnce({ ...captured, name: originalName });
    try {
      draft.command("first-file.png", "/workspace");
      draft.clipboard();
      await flush();
      expect(local.readFile).toHaveBeenCalledTimes(1);
      expect(local.readClipboard).toHaveBeenCalledTimes(1);
      expect(draft.capturing).toBe(true);
      expect(draft.images).toEqual([]);
      first.resolve(firstImage);
      await flush();
      expect(draft.images).toMatchObject([
        {
          ...firstImage.image,
          name: originalName,
          label: originalName,
          sizeBytes: captured.sizeBytes,
        },
        {
          ...captured.image,
          name: originalName,
          label: originalName,
          sizeBytes: captured.sizeBytes,
        },
      ]);
      draft.command("detail 2 low", "/workspace");
      const props = {
        ascii: true,
        layout: computeLayout({ columns: 80, rows: 24, hasMessages: false }),
        pendingImages: draft.images,
      } as ScreenProps;
      const frame = renderToString(createElement(Text, {}, imageDraftLines(props).join("\n")), {
        columns: 80,
      });
      expect(frame.trimEnd()).toMatchInlineSnapshot(`
        "Draft images 2/4 | Ctrl+D remove last
        1 剪贴板截图 68B high
        2 Clipboard image 68B low"
      `);
      expect(imageDraftLines({ ...props, ascii: false }).slice(1)).toEqual([
        "1 剪贴板截图 68B high",
        "2 剪贴板截图 68B low",
      ]);
      expect(draft.capturing).toBe(false);
    } finally {
      first.resolve(firstImage);
    }
  });

  it("counts ready results in the capture limit and advances past failures and cancellation", async () => {
    const { draft, local, report } = fixture();
    const first = Promise.withResolvers<CapturedImage>();
    local.readFile
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("missing second image"));
    try {
      draft.command("first.png", "/workspace");
      draft.command("missing.png", "/workspace");
      draft.clipboard();
      draft.screenCommand("capture window");
      await flush();
      draft.clipboard();
      expect(report).toHaveBeenCalledWith(expect.stringContaining("单轮最多4张图片"));
      expect(draft.images).toEqual([]);
      expect(local.readClipboard).toHaveBeenCalledTimes(1);
      expect(local.readScreen).toHaveBeenCalledTimes(1);
      draft.screenCommand("cancel");
      expect(local.readScreen.mock.calls[0]?.[1]?.aborted).toBe(true);
      first.reject(new Error("missing first image"));
      await flush();
      expect(report.mock.calls.slice(-2)).toEqual([
        ["图片未加入：missing first image"],
        ["图片未加入：missing second image"],
      ]);
      expect(draft.images.map((image) => image.name)).toEqual([captured.name]);
      expect(draft.capturing).toBe(false);
    } finally {
      first.resolve(captured);
    }
  });

  it("starts a new draft independently and ignores a late result from the reset owner", async () => {
    const { draft, local, report } = fixture();
    const pending = Promise.withResolvers<CapturedImage | undefined>();
    local.readClipboard.mockReturnValueOnce(pending.promise);
    try {
      draft.command("paste", "/workspace");
      await flush();
      expect(draft.capturing).toBe(true);
      draft.reset();
      expect(local.readClipboard.mock.calls[0]?.[0]?.aborted).toBe(true);
      const next = { ...captured, name: "next-draft.png" };
      local.readFile.mockResolvedValueOnce(next);
      draft.command("next-draft.png", "/workspace");
      await flush();
      expect(draft.images.map((image) => image.name)).toEqual([next.name]);
      expect(draft.capturing).toBe(true);
      pending.resolve(captured);
      await flush();
      expect(draft.images.map((image) => image.name)).toEqual([next.name]);
      expect(draft.capturing).toBe(false);
      expect(report).not.toHaveBeenCalled();
    } finally {
      pending.resolve(captured);
    }
  });

  it("routes both shortcuts through actual Root input while honoring modifiers and overlays", () => {
    const capture = vi.fn();
    const handler = route(capture);
    handler("v", ctrlV());
    handler("v", ctrlV({ meta: true }));
    expect(capture).toHaveBeenCalledTimes(2);
    for (const modifier of [
      { eventType: "release" },
      { shift: true },
      { super: true },
      { hyper: true },
    ] as const)
      handler("v", ctrlV(modifier));
    route(capture, { helpOpen: true })("v", ctrlV());
    route(capture, { approvalId: "original-approval" })("v", ctrlV({ meta: true }));
    const queueHandle = vi.fn();
    route(capture, { queuePanel: { state: { open: true }, handle: queueHandle } })("v", ctrlV());
    expect(queueHandle).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("renders the real image help line with Ink (not a TTY or clipboard end-to-end check)", () => {
    const lines = helpLines(200).filter((line) => line.startsWith("图片："));
    expect(lines).toHaveLength(1);
    const output = renderToString(createElement(Text, {}, lines.join("\n")), { columns: 200 });
    expect(output.trimEnd()).toMatchInlineSnapshot(
      `"图片：可直接粘贴工作区内的完整图片路径，或用 /image <路径>；/image paste 或 Ctrl+V / Ctrl+Alt+V 读取剪贴板图片，Ctrl+D 移除末张"`,
    );
  });
});
