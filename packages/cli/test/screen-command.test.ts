import { afterEach, expect, it, vi } from "vitest";
const memory = vi.hoisted(() => ({
  readScreen: vi.fn(async () => ({
    image: { mime: "image/png", dataB64: "aW1hZ2U=" },
    sizeBytes: 5,
    name: "fixture",
  })),
  drain: vi.fn(async () => []),
  open: vi.fn(),
  writeFile: vi.fn(async () => {}),
  sync: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
}));
// Replace actual file/OS IO. No screen, clipboard, subprocess or real output file is touched.
vi.mock("node:fs/promises", () => ({ open: memory.open }));
vi.mock("@codant/api/local-image-input", () => ({
  LocalImageInputs: class {
    readScreen = memory.readScreen;
    drain = memory.drain;
    hasActiveWork = false;
  },
}));
import { runScreenCommand } from "../src/screen-command.js";
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("saves only an exclusive PNG, cleans original owners and preserves an existing destination", async () => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const interrupts = process.listenerCount("SIGINT");
  memory.open.mockResolvedValueOnce(memory);
  expect(await runScreenCommand(["capture", "region", "--output", "new-fixture.png"])).toBe(0);
  expect(memory.open).toHaveBeenCalledWith(
    expect.stringMatching(/new-fixture\.png$/u),
    "wx",
    0o600,
  );
  expect(memory.writeFile).toHaveBeenCalledWith(Buffer.from("image"));
  expect(memory.close).toHaveBeenCalledTimes(1);
  expect(memory.drain).toHaveBeenCalledTimes(1);
  memory.open.mockRejectedValueOnce(Object.assign(new Error("already exists"), { code: "EEXIST" }));
  await expect(runScreenCommand(["capture", "window", "--output", "existing.png"])).rejects.toThrow(
    "already exists",
  );
  expect(memory.writeFile).toHaveBeenCalledTimes(1);
  expect(memory.drain).toHaveBeenCalledTimes(2);
  expect(process.listenerCount("SIGINT")).toBe(interrupts);
});
