import { createHash } from "node:crypto";
import { Dir } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { listMemoryResiduals, readMemoryResidual } from "../src/memory/residual.js";
import { projectScope } from "../src/memory/store.js";
import { MemoryCommitFiles } from "../src/memory/commit-files.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codant-residual-browse-"));
  const cwd = join(root, "work-a");
  const other = join(root, "work-b");
  const user = join(root, "memory", "user", "topics");
  const project = join(root, "memory", "projects", projectScope(cwd), "topics");
  const otherProject = join(root, "memory", "projects", projectScope(other), "topics");
  for (const path of [user, project, otherProject]) await mkdir(path, { recursive: true });
  return { root, cwd, other, user, project, otherProject };
}

describe("local unfinished memory candidate browsing", () => {
  it("finds user, current project and other project candidates without changing files", async () => {
    const f = await fixture();
    const original = Buffer.from([0, 65, 27, 66]);
    await writeFile(join(f.user, "user.md"), original);
    await writeFile(join(f.project, "project.md"), Buffer.alloc(0));
    await writeFile(join(f.otherProject, "other.md"), Buffer.from([0, 67]));
    await writeFile(join(f.user, "complete.md"), "---\nid: complete\n");
    const options = { cwd: f.cwd, dataDirectory: f.root };
    const project = await listMemoryResiduals(options);
    expect(project.data.map((item) => item.path)).toEqual([join(f.project, "project.md")]);
    const user = await listMemoryResiduals({ ...options, scope: "user" });
    expect(user.data.map((item) => item.path)).toEqual([join(f.user, "user.md")]);
    const all = await listMemoryResiduals({ ...options, scope: "all" });
    expect(all.data).toHaveLength(3);
    const candidate = user.data[0];
    if (candidate?.token === undefined) throw new Error("Missing fixture token");
    const preview = await readMemoryResidual(candidate.token, f.root);
    expect(preview).toMatchObject({ size: 4, readBytes: 4, truncated: false, encoding: "utf8" });
    expect(preview.content).toBe("\0A\u001bB");
    expect(await readFile(join(f.user, "user.md"))).toEqual(original);
    await expect(lstat(join(f.root, "memory.db"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a changed candidate, a different data root, and forged parent paths", async () => {
    const f = await fixture();
    const path = join(f.user, "change.md");
    await writeFile(path, Buffer.from([0, 65]));
    const page = await listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" });
    const token = page.data[0]?.token;
    if (token === undefined) throw new Error("Missing fixture token");
    await expect(readMemoryResidual(token, f.other)).rejects.toThrow("数据根不匹配");
    await writeFile(path, Buffer.from([0, 65, 66]));
    await expect(readMemoryResidual(token, f.root)).rejects.toThrow("已变化");
    const rootKey = createHash("sha256").update(join(f.root, "memory")).digest("hex");
    const forged = Buffer.from(
      JSON.stringify([
        1,
        rootKey,
        "projects/..",
        "secret.md",
        ["1", "1"],
        ["1", "1"],
        "1:1:1:1:1:1",
      ]),
    ).toString("base64url");
    await expect(readMemoryResidual(forged, f.root)).rejects.toThrow("令牌");
    expect(await readFile(path)).toEqual(Buffer.from([0, 65, 66]));
  });

  it("reports binary and truncated previews without presenting them as complete", async () => {
    const f = await fixture();
    const binary = Buffer.from([0, 0xff, 0x1b]);
    const long = Buffer.concat([Buffer.from([0]), Buffer.alloc(5000, 65)]);
    await writeFile(join(f.user, "binary.md"), binary);
    await writeFile(join(f.user, "long.md"), long);
    const page = await listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" });
    const binaryToken = page.data.find((item) => item.path.endsWith("binary.md"))?.token;
    const longToken = page.data.find((item) => item.path.endsWith("long.md"))?.token;
    if (!binaryToken || !longToken) throw new Error("Missing fixture token");
    expect(await readMemoryResidual(binaryToken, f.root)).toMatchObject({
      encoding: "hex",
      content: binary.toString("hex"),
      truncated: false,
    });
    expect(await readMemoryResidual(longToken, f.root)).toMatchObject({
      encoding: "utf8",
      size: 5001,
      readBytes: 4096,
      truncated: true,
    });
    expect(await readFile(join(f.user, "long.md"))).toEqual(long);
  });

  it("reports a hard-linked file as uncertain and invalidates pages after a change", async () => {
    const f = await fixture();
    const target = join(f.user, "hard.md");
    await writeFile(target, Buffer.from([0]));
    await link(target, join(f.user, "hard.fixture"));
    await writeFile(join(f.user, "another.md"), Buffer.from([0, 65]));
    const options = { cwd: f.cwd, dataDirectory: f.root, scope: "user" as const, limit: 1 };
    const first = await listMemoryResiduals(options);
    expect(first.nextCursor).toBeDefined();
    const second = await listMemoryResiduals({ ...options, cursor: first.nextCursor });
    expect(second.data[0]?.status).toBe("uncertain");
    await writeFile(join(f.user, "another.md"), Buffer.from([0, 65, 66]));
    await expect(listMemoryResiduals({ ...options, cursor: first.nextCursor })).rejects.toThrow(
      "列表已变化",
    );
    expect(await readFile(target)).toEqual(Buffer.from([0]));
  });

  it("does not create a missing memory directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-residual-empty-"));
    expect((await listMemoryResiduals({ cwd: root, dataDirectory: root })).data).toEqual([]);
    await expect(lstat(join(root, "memory"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a changed preview prefix even when the observed file identity is unchanged", async () => {
    const f = await fixture();
    const path = join(f.user, "prefix.md");
    await writeFile(path, Buffer.from([0, 65]));
    const page = await listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" });
    const token = page.data[0]?.token;
    if (token === undefined) throw new Error("Missing fixture token");
    const actual = MemoryCommitFiles.prototype.readSourcePrefix;
    const read = vi
      .spyOn(MemoryCommitFiles.prototype, "readSourcePrefix")
      .mockImplementation(async function (relative, limit, prefixBytes) {
        const result = await actual.call(this, relative, limit, prefixBytes);
        if (result !== undefined && result.bytes.length > 1) result.bytes[1] = 66;
        return result;
      });
    try {
      await expect(readMemoryResidual(token, f.root)).rejects.toThrow("已变化");
      expect(await readFile(path)).toEqual(Buffer.from([0, 65]));
    } finally {
      read.mockRestore();
    }
  });

  it("retains the directory owner when close fails and retries it on the next query", async () => {
    const f = await fixture();
    const actual = Dir.prototype.close;
    const seen: Dir[] = [];
    let failures = 2;
    const close = vi.spyOn(Dir.prototype, "close").mockImplementation(function (this: Dir) {
      seen.push(this);
      if (failures-- > 0) return Promise.reject(new Error("controlled directory close failure"));
      // Node's promise implementation calls this.close(callback); restore the original first.
      close.mockRestore();
      return Reflect.apply(actual, this, []) as Promise<void>;
    } as typeof Dir.prototype.close);
    try {
      await expect(
        listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" }),
      ).rejects.toThrow("句柄关闭均未确认");
      expect(
        (await listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" })).data,
      ).toEqual([]);
      expect(seen[0]).toBe(seen[1]);
      expect(seen[1]).toBe(seen[2]);
    } finally {
      close.mockRestore();
    }
  });

  it("retains a failed file owner and serially retries it before the next query", async () => {
    const f = await fixture();
    const actual = MemoryCommitFiles.prototype.drain;
    const seen: MemoryCommitFiles[] = [];
    let failures = 2;
    const drain = vi
      .spyOn(MemoryCommitFiles.prototype, "drain")
      .mockImplementation(async function () {
        seen.push(this);
        if (failures-- > 0) throw new Error("controlled file drain failure");
        await actual.call(this);
      });
    try {
      await expect(
        listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" }),
      ).rejects.toThrow("记忆只读资源关闭未确认");
      await expect(
        listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" }),
      ).rejects.toThrow("上次记忆只读句柄关闭仍未确认");
      expect(
        (await listMemoryResiduals({ cwd: f.cwd, dataDirectory: f.root, scope: "user" })).data,
      ).toEqual([]);
      expect(seen[0]).toBe(seen[1]);
      expect(seen[1]).toBe(seen[2]);
    } finally {
      drain.mockRestore();
    }
  });
});
