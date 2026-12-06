import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

import { HistoryAppendFile } from "../src/ant/history-append-file.js";

const memory = vi.hoisted(() => ({
  files: new Map<string, { bytes: Buffer; time: bigint; id: bigint; ctimeOffset?: bigint }>(),
  dirs: new Set<string>(),
  raw: "",
  next: 0n,
  closeMode: "time" as "time" | "fail-first" | "changed-bytes" | "sync-change" | "reader-stamp",
  pendingClose: false,
  hasOpenAppend: false,
  readsAcrossClose: 0,
  openReaders: 0,
}));
vi.mock("node:fs/promises", () => {
  const missing = () => Object.assign(new Error("No fixture entry"), { code: "ENOENT" });
  const lstat = async (path: string) => {
    const entry = memory.files.get(path);
    if (!entry && !memory.dirs.has(path)) throw missing();
    return {
      isFile: () => entry !== undefined,
      isDirectory: () => memory.dirs.has(path),
      isSymbolicLink: () => false,
      size: BigInt(entry?.bytes.length ?? 0),
      dev: 1n,
      ino: entry?.id ?? 0n,
      mtimeNs: entry?.time ?? 1n,
      ctimeNs: (entry?.time ?? 1n) + (entry?.ctimeOffset ?? 0n),
      birthtimeNs: 1n,
      uid: 1n,
      gid: 1n,
      mode: 0o100600n,
      nlink: 1n,
    };
  };
  return {
    lstat,
    realpath: async (path: string) => {
      await lstat(path);
      return path;
    },
    readdir: async (path: string) => {
      await lstat(path);
      return [...memory.files.keys()]
        .filter((entry) => dirname(entry) === path)
        .map((entry) => entry.slice(path.length + 1));
    },
    mkdir: async (path: string) => {
      for (let dir = path; !memory.dirs.has(dir) && dir !== dirname(dir); dir = dirname(dir))
        memory.dirs.add(dir);
    },
    open: async (path: string, flags: string | number) => {
      const readOnly = flags === "r";
      let entry = memory.files.get(path);
      if (!entry) {
        if (flags !== "wx+" && flags !== "ax+") throw missing();
        entry = { bytes: Buffer.alloc(0), time: 1n, id: ++memory.next };
        memory.files.set(path, entry);
      } else if (!readOnly && flags !== (constants.O_RDWR | constants.O_APPEND)) {
        throw new Error("Fixture refuses an exclusive overwrite");
      }
      const original = entry;
      if (readOnly && path === memory.raw) memory.openReaders++;
      let appended = false;
      let closed = false;
      return {
        stat: async () => {
          const info = await lstat(path);
          if (
            readOnly &&
            path === memory.raw &&
            memory.hasOpenAppend &&
            memory.closeMode === "reader-stamp"
          )
            return { ...info, mtimeNs: info.mtimeNs + 1n };
          return info;
        },
        read: async (output: Buffer, offset: number, length: number, position: number) => ({
          bytesRead: original.bytes.copy(output, offset, position, position + length),
        }),
        appendFile: async (bytes: Buffer) => {
          if (readOnly) throw new Error("Fixture rejects write on a read handle");
          appended = true;
          if (path === memory.raw) memory.hasOpenAppend = true;
          original.bytes = Buffer.concat([original.bytes, bytes]);
          original.time++;
        },
        sync: async () => {
          if (path === memory.raw && appended && memory.closeMode === "sync-change") {
            original.bytes[0] = 88;
            original.time++;
          }
        },
        close: async () => {
          if (closed) throw new Error("Fixture handle already closed");
          if (path === memory.raw && appended) {
            if (memory.closeMode === "fail-first" && !memory.pendingClose) {
              memory.pendingClose = true;
              throw new Error("Fixture original writer close unconfirmed");
            }
            memory.readsAcrossClose = memory.openReaders;
            memory.hasOpenAppend = false;
            if (memory.closeMode !== "sync-change" && memory.closeMode !== "reader-stamp")
              original.time++;
            if (memory.closeMode === "changed-bytes") original.bytes[0] = 88;
          }
          if (readOnly && path === memory.raw) memory.openReaders--;
          closed = true;
        },
      };
    },
  };
});

const dir = resolve("history-append-close-memory");
const original = "one\n";
const append = "two\n";

beforeEach(() => {
  memory.files.clear();
  memory.dirs.clear();
  memory.raw = join(dir, "test-session.jsonl");
  memory.next = 1n;
  memory.pendingClose = false;
  memory.hasOpenAppend = false;
  memory.readsAcrossClose = 0;
  memory.openReaders = 0;
  memory.dirs.add(dir);
  memory.files.set(memory.raw, { bytes: Buffer.from(original), time: 1n, id: memory.next });
});

it
  .runIf(process.platform === "win32")
  .each(["time", "fail-first", "changed-bytes", "sync-change", "reader-stamp"] as const)(
  "revalidates an owned append across Windows disk close: %s",
  async (mode) => {
    memory.closeMode = mode;
    const writer = new HistoryAppendFile(dir, "test-session");
    if (mode === "time" || mode === "reader-stamp") {
      await writer.append(append);
    } else {
      await expect(writer.append(append)).rejects.toThrow("历史保存收尾未确认");
      expect(writer.hasUnconfirmedWork).toBe(true);
      expect(writer.acceptedEnd).toBe(0);
      expect([...memory.files.keys()].some((path) => path.endsWith(".done"))).toBe(false);
      if (mode === "changed-bytes" || mode === "sync-change") {
        expect(memory.readsAcrossClose).toBe(mode === "changed-bytes" ? 1 : 0);
        await expect(writer.recover()).rejects.toThrow("历史追加恢复未确认");
        expect(memory.files.get(memory.raw)?.bytes.toString()).toBe("Xne\n" + append);
        return;
      }
      await writer.recover();
    }
    expect(memory.readsAcrossClose).toBe(1);
    expect(memory.openReaders).toBe(0);
    expect(memory.files.get(memory.raw)?.bytes.toString()).toBe(original + append);
    expect(writer.acceptedEnd).toBe(Buffer.byteLength(original + append));
    expect(writer.hasUnconfirmedWork).toBe(false);
  },
);

it.runIf(process.platform === "win32")(
  "rejects changed bytes concealed by ctime-only Windows history drift",
  async () => {
    memory.closeMode = "time";
    const writer = new HistoryAppendFile(dir, "test-session");
    await writer.append(append);
    const file = memory.files.get(memory.raw);
    if (!file) throw new Error("Fixture history was not written");

    file.bytes[0] = 88;
    file.ctimeOffset = 1n;

    await expect(writer.recover()).rejects.toMatchObject({
      cause: { message: "历史来源变更后完整原字节不符，未确认" },
    });
    expect(writer.acceptedEnd).toBe(Buffer.byteLength(original + append));
    expect(file.bytes.toString()).toBe("Xne\n" + append);
    expect(memory.openReaders).toBe(0);
  },
);
