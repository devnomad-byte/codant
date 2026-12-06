import { expect, it, vi } from "vitest";

const ports = vi.hoisted(() => ({ read: vi.fn() }));

vi.mock("@codant/core/ant", async () => {
  const { imageCommandPath } = await import("../../core/src/ant/image-file-input.js");
  class Owner {
    readonly hasActiveWork = false;
    assertSettled(): void {}
    async drain(): Promise<unknown[]> {
      return [];
    }
  }
  return {
    ClipboardImages: Owner,
    ImageFiles: Owner,
    imageCommandPath,
    readWorkspaceImage: ports.read,
  };
});

vi.mock("@codant/core/screen-input", () => ({
  ScreenInputs: class {
    readonly hasActiveWork = false;
    async drain(): Promise<unknown[]> {
      return [];
    }
  },
}));

import { LocalImageInputs } from "../src/local-image-input.js";

it("uses the same platform-resolved path for acquisition and the visible filename", async () => {
  ports.read.mockResolvedValue({ type: "image", mime: "image/png", dataB64: "AQ==" });
  const input = new LocalImageInputs();
  const source = '"报告 甲.png"';
  const expected = process.platform === "win32" ? "报告 甲.png" : source;
  try {
    const result = await input.readFile("workspace", source, undefined, "low");
    expect(ports.read).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "workspace",
      expected,
      undefined,
    );
    expect(result.name).toBe(expected);
    expect(result.image.detail).toBe("low");

    const controller = new AbortController();
    const reason = new Error("cancelled by caller");
    controller.abort(reason);
    await expect(input.readFile("workspace", '""', controller.signal)).rejects.toBe(reason);
    expect(ports.read).toHaveBeenCalledTimes(1);
  } finally {
    await input.drain();
  }
});
