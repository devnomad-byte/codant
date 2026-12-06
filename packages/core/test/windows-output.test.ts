import { expect, it, vi } from "vitest";

import { decodeWindowsOutput } from "../src/sandbox/windows-output.js";

const ports = vi.hoisted(() => ({
  load: vi.fn(),
  func: vi.fn(),
  convert: vi.fn(),
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: () => ({ load: ports.load }) }));

it("Windows output keeps Unicode, strictly decodes OEM and preserves malformed fallback", () => {
  ports.load.mockImplementation(() => ({ func: ports.func }));
  ports.func.mockReturnValue(ports.convert);
  const utf8 = "码蚁 😀 café Привет 日本語\0";
  expect(decodeWindowsOutput(Buffer.alloc(0), false)).toBe("");
  expect(decodeWindowsOutput(Buffer.from(utf8), false)).toBe(utf8);
  const capped = Buffer.concat([Buffer.from("码蚁"), Buffer.from([0xf0, 0x9f, 0x98])]);
  expect(decodeWindowsOutput(capped, true)).toBe("码蚁");
  expect(ports.load).not.toHaveBeenCalled();
  const wide = Buffer.from("配置😀\0", "utf16le");
  expect(decodeWindowsOutput(Buffer.concat([Buffer.from([0xff, 0xfe]), wide]), false)).toBe(
    "配置😀\0",
  );
  expect(
    decodeWindowsOutput(
      Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(wide).swap16()]),
      false,
    ),
  ).toBe("配置😀\0");
  expect(decodeWindowsOutput(Buffer.from([0xff, 0xfe, 0x01, 0x78, 0x3d, 0xd8]), true)).toBe("码");

  // Only the system conversion boundary is replaced; strict ICU GBK backs this CP936 fixture.
  ports.convert.mockImplementation(
    (
      page: number,
      flags: number,
      input: Buffer,
      bytes: number,
      output: Buffer | null,
      units: number,
    ) => {
      expect([page, flags, bytes]).toEqual([1, 8, input.length]);
      let text: string;
      try {
        text = new TextDecoder("gbk", { fatal: true }).decode(input);
      } catch {
        return 0;
      }
      if (output === null) {
        expect(units).toBe(0);
        return text.length;
      }
      expect(output.length).toBe(units * 2);
      expect(units).toBe(text.length);
      output.set(Buffer.from(text, "utf16le"));
      return text.length;
    },
  );
  const legacy = Buffer.from([0xc5, 0xe4, 0xd6, 0xc3, 0, 0x41]);
  const before = Buffer.from(legacy);
  expect(decodeWindowsOutput(legacy, false)).toBe("配置\0A");
  expect(legacy.equals(before)).toBe(true);
  expect(ports.load).toHaveBeenCalledWith("kernel32.dll", { global: false });
  expect(ports.func.mock.calls[0]?.slice(0, 3)).toEqual([
    "__stdcall",
    "MultiByteToWideChar",
    "int",
  ]);
  expect(decodeWindowsOutput(Buffer.from([0xc5, 0xe4, 0xd6]), true)).toBe("配");
  const broken = Buffer.from([0xff, 0x81, 0xff]);
  ports.convert.mockReturnValue(0);
  expect(decodeWindowsOutput(broken, false)).toBe(broken.toString("utf8"));
  ports.convert.mockImplementation((_page, _flags, _input, _bytes, output) =>
    output === null ? 2 : 1,
  );
  expect(decodeWindowsOutput(legacy, false)).toBe(legacy.toString("utf8"));
  ports.convert.mockReturnValue(Number.MAX_SAFE_INTEGER);
  expect(decodeWindowsOutput(legacy, false)).toBe(legacy.toString("utf8"));
  ports.load.mockImplementation(() => {
    throw new Error("Native display conversion unavailable");
  });
  expect(decodeWindowsOutput(legacy, false)).toBe(legacy.toString("utf8"));
});
