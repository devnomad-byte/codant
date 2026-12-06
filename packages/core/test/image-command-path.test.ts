import { describe, expect, it, vi } from "vitest";

import { imageCommandPath } from "../src/ant/image-file-input.js";

function onPlatform(platform: NodeJS.Platform, check: () => void): void {
  const actual = process;
  vi.stubGlobal(
    "process",
    new Proxy(actual, {
      get(target, key, receiver) {
        return key === "platform" ? platform : Reflect.get(target, key, receiver);
      },
    }),
  );
  try {
    check();
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("image command paths", () => {
  it("accepts a Windows copied path without changing its contents", () => {
    onPlatform("win32", () => {
      const path = String.raw`D:\项目\图片 甲.png`;
      expect(imageCommandPath(`"${path}"`)).toBe(path);
      expect(imageCommandPath(path)).toBe(path);
      expect(imageCommandPath('"相对 图片.png"')).toBe("相对 图片.png");
    });
  });

  it("rejects malformed Windows quoting rather than guessing another path", () => {
    onPlatform("win32", () => {
      for (const path of ['""', '"missing', 'missing"', '"one"two"']) {
        expect(() => imageCommandPath(path)).toThrow("图片路径的双引号");
      }
    });
  });

  it("retains literal quotes in POSIX filenames", () => {
    onPlatform("linux", () => {
      expect(imageCommandPath('"图片 甲.png"')).toBe('"图片 甲.png"');
      expect(imageCommandPath('"unfinished')).toBe('"unfinished');
    });
  });
});
