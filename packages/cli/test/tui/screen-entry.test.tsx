import { createElement } from "react";
import { renderToString, Text } from "ink";
import type { CapturedImage, LocalImageInputs } from "@codant/api/local-image-input";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageDraft } from "../../src/tui/image-draft.js";
import { helpLines } from "../../src/tui/view.js";

// Native acquisition is RAM-only; real draft admission/epoch/budget and Ink rendering are used.
const captured: CapturedImage = {
  image: { mime: "image/png", dataB64: "aW1hZ2U=", detail: "high" },
  name: "截图 · fixture",
  sizeBytes: 5,
};
const drafts: ImageDraft[] = [];
const tick = () => new Promise<void>((done) => setImmediate(done));
function fixture() {
  const local = {
    readScreen: vi.fn<LocalImageInputs["readScreen"]>(async () => captured),
    screenTargets: vi.fn<LocalImageInputs["screenTargets"]>(async () => ({
      targets: [],
      truncated: false,
    })),
    cancelScreen: vi.fn<LocalImageInputs["cancelScreen"]>(async () => {}),
    readClipboard: vi.fn<LocalImageInputs["readClipboard"]>(async () => captured),
    drain: vi.fn<LocalImageInputs["drain"]>(async () => []),
    hasActiveWork: false,
  };
  const report = vi.fn(),
    draft = new ImageDraft(local as unknown as LocalImageInputs, vi.fn(), report);
  drafts.push(draft);
  return { local, draft, report };
}
afterEach(async () => {
  for (const draft of drafts.splice(0)) await draft.drain();
});

describe("DDD41 explicit screenshot draft entry", () => {
  it("uses the original detail and attachment budget without submitting anything", async () => {
    const { local, draft, report } = fixture();
    draft.command("detail high", "/workspace");
    draft.screenCommand("capture window");
    await tick();
    expect(local.readScreen).toHaveBeenCalledWith("window", expect.any(AbortSignal), "high");
    expect(draft.images).toMatchObject([{ label: captured.name, detail: "high" }]);
    draft.update(Array.from({ length: 4 }, () => ({ ...captured.image, label: "existing" })));
    draft.screenCommand("capture region");
    await tick();
    expect(local.readScreen).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("最多4张"));
  });
  it("cancels a scheduled screen capture before local acquisition and preserves clipboard work", async () => {
    const { local, draft } = fixture();
    draft.screenCommand("capture display");
    draft.clipboard();
    draft.screenCommand("cancel");
    await tick();
    expect(local.readScreen).not.toHaveBeenCalled();
    expect(local.readClipboard).toHaveBeenCalledTimes(1);
    expect(draft.images).toHaveLength(1);
    expect(local.cancelScreen).toHaveBeenCalledTimes(1);
  });
  it("drops late screen pixels after cancel or a new draft and retains existing attachments", async () => {
    const { local, draft } = fixture();
    for (const mode of ["cancel", "reset"] as const) {
      let release!: (value: CapturedImage) => void;
      const late = new Promise<CapturedImage>((done) => {
        release = done;
      });
      local.readScreen.mockReturnValueOnce(late);
      draft.screenCommand("capture region");
      try {
        await tick();
        // Queue the local return first; explicit cancel still has to seal draft adoption.
        release(captured);
        if (mode === "cancel") draft.screenCommand("cancel");
        else draft.reset();
        await tick();
        expect(draft.images).toEqual([]);
        expect(local.readScreen.mock.lastCall?.[1]?.aborted).toBe(true);
      } finally {
        release(captured);
        await tick();
      }
    }
    draft.update([{ ...captured.image, label: "existing" }]);
    draft.screenCommand("cancel");
    await tick();
    expect(draft.images).toHaveLength(1);
  });
  it("renders the actual screenshot help with Ink and offers the system picker when no list exists", async () => {
    const { draft, report } = fixture();
    draft.screenCommand("targets window");
    await tick();
    expect(report).toHaveBeenCalledWith(expect.stringContaining("系统选择器"));
    const lines = helpLines(220).filter((line) => line.startsWith("截图："));
    expect(
      renderToString(createElement(Text, {}, lines.join("\n")), { columns: 220 }).trimEnd(),
    ).toMatchInlineSnapshot(
      `"截图：/screen capture window|region|display 选择并加入草稿；/screen targets <类型> 查目标，/screen cancel 停止；不自动发送"`,
    );
  });
});
