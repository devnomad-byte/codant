import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { SessionHistoryReader } from "../src/ant/session-history-reader.js";

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

it("reads only the selected committed original v1 image and retains the history", async () => {
  // The acceptance runner supplies its dedicated D-drive parent; other platforms use their temp root.
  const parent = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const root = await realpath(await mkdtemp(join(parent, "codant-history-image-")));
  const sessionId = "history-image-test";
  const sessions = join(root, "sessions");
  const attachments = join(sessions, "attachments");
  const originalImages = join(attachments, sessionId);
  const createdDirs: string[] = [];
  const createdFiles: string[] = [];
  const readers: SessionHistoryReader[] = [];
  try {
    for (const directory of [sessions, attachments, originalImages]) {
      await mkdir(directory);
      createdDirs.push(directory);
    }
    const imageName = "11111111-1111-4111-8111-111111111111.png";
    const largeName = "22222222-2222-4222-8222-222222222222.png";
    const largePng = Buffer.from(tinyPng);
    largePng.writeUInt32BE(8193, 16);
    largePng.writeUInt32BE(4096, 20);
    for (const [name, bytes] of [
      [imageName, tinyPng],
      [largeName, largePng],
    ] as const) {
      const path = join(originalImages, name);
      await writeFile(path, bytes, { flag: "wx" });
      createdFiles.push(path);
    }
    const reference = (name: string, bytes: Buffer, sourceSessionId = sessionId) => ({
      version: 1 as const,
      sourceSessionId,
      file: name,
      mime: "image/png" as const,
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const image = { type: "imageRef" as const, image: reference(imageName, tinyPng) };
    const row = (parts: unknown) => JSON.stringify({ role: "user", content: "原文", contentParts: parts });
    const good = row([{ type: "text", text: "原文" }, image]);
    const duplicate = row([image]).replace('"version":1', '"version":1,"version":1');
    const foreign = row([{ type: "imageRef", image: reference(imageName, tinyPng, "other-session") }]);
    const legacy = row([
      { type: "imageRef", image: { version: 0, sourceSessionId: sessionId, file: "12345678.png", mime: "image/png", sizeBytes: tinyPng.length } },
    ]);
    const oversized = row([{ type: "imageRef", image: reference(largeName, largePng) }]);
    const rows = [good, duplicate, foreign, legacy, oversized, good];
    const offsets: number[] = [];
    let offset = 0;
    for (const item of rows) {
      offsets.push(offset);
      offset += Buffer.byteLength(item) + 1;
    }
    const rowOffset = (index: number): number => {
      const value = offsets[index];
      if (value === undefined) throw new Error("测试记录位置未确认");
      return value;
    };
    const history = Buffer.from(rows.slice(0, -1).map((item) => item + "\n").join("") + good);
    const historyPath = join(sessions, sessionId + ".jsonl");
    const archivePath = join(sessions, sessionId + ".arc-1.jsonl");
    for (const [path, bytes] of [
      [historyPath, history],
      [archivePath, Buffer.from(good + "\n")],
    ] as const) {
      await writeFile(path, bytes, { flag: "wx" });
      createdFiles.push(path);
    }

    const reader = await SessionHistoryReader.open(sessions, sessionId, "sessions");
    readers.push(reader);
    await expect(reader.readImage(0, 1)).rejects.toThrow("尚未读取");
    let cursor = 0;
    for (;;) {
      const page = await reader.read(cursor);
      if (page.done) break;
      if (page.nextCursor === undefined) throw new Error("原历史页缺少下一游标");
      cursor = page.nextCursor;
    }
    expect(await reader.readImage(0, 1)).toEqual({ mime: "image/png", bytes: tinyPng });
    await expect(reader.readImage(1, 1)).rejects.toThrow();
    await expect(reader.readImage(0, 0)).rejects.toThrow("原图片引用");
    await expect(reader.readImage(rowOffset(1), 0)).rejects.toThrow("不完整");
    await expect(reader.readImage(rowOffset(2), 0)).rejects.toThrow("当前历史");
    await expect(reader.readImage(rowOffset(3), 0)).rejects.toThrow("不是 v1");
    await expect(reader.readImage(rowOffset(4), 0)).rejects.toThrow("尺寸过大");
    await expect(reader.readImage(rowOffset(5), 1)).rejects.toThrow("未完整读取");
    // Equal-length in-place changes after pagination cannot select a different history row.
    const altered = Buffer.from(history);
    const textOffset = altered.indexOf(Buffer.from("原文"));
    if (textOffset < 0) throw new Error("测试原文位置未确认");
    Buffer.from("假文").copy(altered, textOffset);
    await writeFile(historyPath, altered);
    await expect(reader.readImage(0, 1)).rejects.toThrow("历史来源已变化");
    await reader.close();
    await expect(reader.readImage(0, 1)).rejects.toThrow("已关闭");
    await writeFile(historyPath, history);

    const archived = await SessionHistoryReader.open(sessions, sessionId + ".arc-1", "archives");
    readers.push(archived);
    await archived.read(0);
    expect(await archived.readImage(0, 1)).toEqual({ mime: "image/png", bytes: tinyPng });
    expect(await readFile(historyPath)).toEqual(history);
    expect(await readFile(join(originalImages, imageName))).toEqual(tinyPng);
    expect(await readFile(join(originalImages, largeName))).toEqual(largePng);
  } finally {
    const closed = await Promise.allSettled(readers.map((reader) => reader.close()));
    if (closed.some((result) => result.status === "rejected"))
      throw new Error("原读取器关闭未确认；测试夹具保留。");
    // Never recurse or follow a substituted directory during cleanup.
    for (const directory of [root, ...createdDirs]) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(directory)) !== directory)
        throw new Error("测试夹具目录来源变化；原夹具保留。");
    }
    for (const path of createdFiles.reverse()) await unlink(path);
    for (const directory of createdDirs.reverse()) await rmdir(directory);
    await rmdir(root);
  }
}, 20_000);
