/** DDD26 C：图片持久化——attachments 落盘/懒重建/缺失降级/占位文本（临时目录）。 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  attachmentsDir,
  loadImage,
  persistImage,
  persistedText,
} from "../src/ant/image-session.js";

let dataDir: string;
const roots: string[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "codant-img-"));
  roots.push(dataDir);
  process.env.CODANT_DATA_DIR = dataDir;
});

afterEach(() => {
  delete process.env.CODANT_DATA_DIR;
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 平台句柄
    }
  }
});

describe("W-I3 持久化与懒重建", () => {
  it("persistImage：落盘（文件存在+大小正确）；loadImage：roundtrip 保真", async () => {
    const dataB64 = Buffer.from("png-bytes-here").toString("base64");
    const stored = await persistImage("sess-1", {
      type: "image",
      mime: "image/png",
      dataB64,
    });
    expect(stored.mime).toBe("image/png");
    expect(stored.file.endsWith(".png")).toBe(true);
    const file = join(attachmentsDir("sess-1"), stored.file);
    expect(statSync(file).size).toBe(Buffer.from("png-bytes-here").length);
    const loaded = await loadImage("sess-1", stored);
    expect(loaded?.dataB64).toBe(dataB64);
    expect(loaded?.mime).toBe("image/png");
  });

  it("文件缺失：loadImage=undefined（降级占位，会话不崩）", async () => {
    const loaded = await loadImage("sess-x", {
      file: "gone.png",
      mime: "image/png",
      sizeBytes: 100,
    });
    expect(loaded).toBeUndefined();
  });

  it("persistedText：占位含文件名与 KB；无图=原文", () => {
    expect(persistedText("看这个", [])).toBe("看这个");
    const text = persistedText("看这个", [{ file: "abc.png", mime: "image/png", sizeBytes: 2048 }]);
    expect(text).toContain("看这个");
    expect(text).toContain("[图片：abc.png（2KB）]");
  });
});
