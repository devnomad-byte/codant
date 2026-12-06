import { basename } from "node:path";
import type * as Fs from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionManager } from "../src/ant/session.js";
import { FakeClock } from "../src/bus/clock.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { ModelClient } from "../src/model/client.js";

const disk = vi.hoisted(() => ({
  files: new Map<string, { content: string; mtimeMs: number; size: number }>(),
  removed: [] as string[],
  failRead: "",
  failStat: "",
  failUnlink: "",
  failList: false,
}));
vi.mock("node:fs/promises", async (original) => {
  const memoryStat = async (path: string) => {
    const name = basename(path);
    const file = disk.files.get(name);
    if (!file || disk.failStat === name) throw new Error("memory stat failed");
    return {
      mtimeNs: BigInt(Math.trunc(file.mtimeMs * 1_000_000)),
      dev: 1n,
      ino: BigInt([...disk.files.keys()].indexOf(name) + 1),
      size: BigInt(Buffer.byteLength(file.content)),
      isFile: () => true,
    };
  };
  return {
    ...(await original<typeof Fs>()),
    opendir: async () => {
      if (disk.failList) throw new Error("memory directory unavailable");
      const names = [...disk.files.keys()];
      let index = 0;
      return {
        read: async () =>
          index < names.length ? { name: names[index++], isDirectory: () => false } : null,
        close: async () => undefined,
      };
    },
    open: async (path: string, flags: string) => {
      if (flags !== "r") throw new Error("This fixture only permits read handles");
      const file = disk.files.get(basename(path));
      if (!file || disk.failRead === basename(path)) throw new Error("memory read failed");
      const bytes = Buffer.from(file.content);
      return {
        stat: () => memoryStat(path),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
          bytesRead: bytes.copy(buffer, offset, position, position + length),
          buffer,
        }),
        close: async () => undefined,
      };
    },
    readdir: async () => {
      if (disk.failList) throw new Error("memory directory unavailable");
      return [...disk.files.keys()];
    },
    readFile: async (path: string) => {
      const name = basename(path);
      const file = disk.files.get(name);
      if (!file || disk.failRead === name) throw new Error("memory read failed");
      return file.content;
    },
    lstat: memoryStat,
    unlink: async (path: string) => {
      const name = basename(path);
      if (disk.failUnlink === name) throw new Error("memory unlink failed");
      disk.removed.push(name); // Record only; never call the filesystem implementation.
    },
  };
});

beforeEach(() => {
  disk.files.clear();
  disk.removed = [];
  disk.failRead = "";
  disk.failStat = "";
  disk.failUnlink = "";
  disk.failList = false;
  vi.spyOn(Date, "now").mockReturnValue(40 * 86400_000);
  vi.stubEnv("CODANT_DATA_DIR", "unused-session-history");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("SessionManager saved history behavior", () => {
  it("keeps the 20 newest sessions and the first user line, skipping archives and broken records", async () => {
    for (let i = 0; i < 22; i++)
      disk.files.set(`chat-${String(i).padStart(2, "0")}.jsonl`, {
        content: `{broken\n${JSON.stringify({ role: "user", content: "x".repeat(70) + "\nsecond" })}\n`,
        mtimeMs: i,
        size: 200,
      });
    disk.files.set("chat.arc-1.jsonl", { content: "archive", mtimeMs: 99, size: 1 });
    disk.files.set("notes.txt", { content: "unrelated", mtimeMs: 100, size: 1 });
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: new ModelClient(),
    });
    const saved = await manager.listSaved();
    expect(saved).toHaveLength(20);
    expect(saved[0]).toEqual({
      id: "chat-21",
      messages: 1,
      size: Buffer.byteLength(disk.files.get("chat-21.jsonl")!.content),
      updatedAt: 21,
      firstUserMessage: "x".repeat(60),
    });
    expect(saved.at(-1)?.id).toBe("chat-02");
    expect(disk.removed).toEqual([]);
  });

  it("retains stable ordering and reports stat/read/list failures instead of empty history", async () => {
    for (const name of ["a.jsonl", "b.jsonl", "c.jsonl"])
      disk.files.set(name, { content: "", mtimeMs: 1, size: 0 });
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: new ModelClient(),
    });
    disk.failStat = "c.jsonl";
    await expect(manager.listSaved()).rejects.toThrow("读取历史文件信息失败");
    disk.failStat = "";
    expect((await manager.listSaved()).map((row) => row.id)).toEqual(["c", "b", "a"]);
    disk.failRead = "b.jsonl";
    await expect(manager.listSaved()).rejects.toThrow("读取历史摘要失败");
    disk.failRead = "";
    disk.failList = true;
    await expect(manager.listSaved()).rejects.toThrow("读取历史目录失败");
    await expect(manager.sweepExpired()).rejects.toThrow("按期限自动删除已停用");
    expect(disk.removed).toEqual([]);
  });

  it("rejects retired expiry requests without deleting sessions or archives", async () => {
    const cutoff = 10 * 86400_000;
    for (const [name, mtimeMs] of [
      ["old.jsonl", 1],
      ["old.arc-1.jsonl", 1],
      ["edge.jsonl", cutoff],
      ["new.jsonl", cutoff + 1],
      ["stat.jsonl", 1],
      ["fail.jsonl", 1],
      ["other.txt", 1],
    ] as const)
      disk.files.set(name, { content: "", mtimeMs, size: 0 });
    disk.failStat = "stat.jsonl";
    disk.failUnlink = "fail.jsonl";
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: new ModelClient(),
    });
    await expect(manager.sweepExpired()).rejects.toThrow("未删除任何文件");
    await expect(manager.sweepExpired(0)).rejects.toThrow("未删除任何文件");
    expect(disk.removed).toEqual([]);
  });
});
