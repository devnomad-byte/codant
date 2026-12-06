import { link, lstat, mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { MemoryStore, memoryCardId } from "../src/memory/store.js";
import { topicSlug } from "../src/memory/card-file.js";
import { memoryCommitId } from "../src/memory/commit-plan.js";
import { MemoryCommitFiles } from "../src/memory/commit-files.js";

const input = {
  scope: "user",
  type: "feedback" as const,
  title: "Fixture residual",
  content: "This is a new automatic card.",
  manual: false,
};
const control = { assertCurrent() {}, async verifySource() {} };

async function withResidual(bytes: Buffer) {
  const root = await mkdtemp(join(tmpdir(), "codant-residual-add-"));
  const topics = join(root, "memory", "user", "topics");
  await mkdir(topics, { recursive: true });
  const shortId = memoryCardId(input);
  const original = join(topics, `${topicSlug(input.title)}-${shortId.slice(4)}.md`);
  await writeFile(original, bytes, { flag: "wx" });
  return { root, topics, shortId, original, store: new MemoryStore(root) };
}

describe("new automatic memory when an unindexed residual occupies the short path", () => {
  it("preserves an incomplete original and commits a separate long-ID card", async () => {
    const residual = Buffer.from([0, 45, 45, 10, 105, 100, 58, 32]);
    const { shortId, original, store } = await withResidual(residual);
    try {
      await store.validateAutomatic(input);
      const plan = await store.prepareAutomatic(
        { kind: "direct", scope: "user", key: "fixture", version: "1" },
        [{ kind: "ADD", input }],
      );
      const added = plan.ops[0]?.after;
      expect(added?.row.id).toMatch(/^mem-[a-f0-9]{32}$/u);
      expect(added?.row.id).not.toBe(shortId);
      expect(added?.logicalPath).not.toContain(shortId.slice(4) + ".md");
      expect((await store.commitAutomatic(plan, control)).added).toBe(1);
      expect(await readFile(original)).toEqual(residual);
      expect((await store.list("user")).map((card) => card.id)).toEqual([added?.row.id]);
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("keeps source-specific accepted plans distinct and preserves an empty original", async () => {
    const { original, store } = await withResidual(Buffer.alloc(0));
    try {
      const sourceA = { kind: "direct" as const, scope: "user", key: "source-a", version: "1" };
      const sourceB = { kind: "direct" as const, scope: "user", key: "source-b", version: "1" };
      const first = await store.prepareAutomatic(sourceA, [
        { kind: "ADD", input: { ...input, originSession: "source-a" } },
      ]);
      const sameSource = await store.prepareAutomatic(sourceA, [
        { kind: "ADD", input: { ...input, originSession: "source-a" } },
      ]);
      const second = await store.prepareAutomatic(sourceB, [
        { kind: "ADD", input: { ...input, originSession: "source-b" } },
      ]);
      expect(first.ops[0]?.after?.row.id).toBe(sameSource.ops[0]?.after?.row.id);
      expect(first.ops[0]?.after?.row.id).not.toBe(second.ops[0]?.after?.row.id);
      const interruptAfterAcceptance = () => {
        let checks = 0;
        return {
          assertCurrent() {},
          async verifySource() {
            checks++;
            if (checks === 3) throw new Error("fixture after acceptance");
          },
        };
      };
      await expect(store.commitAutomatic(first, interruptAfterAcceptance())).rejects.toThrow(
        "fixture after acceptance",
      );
      await expect(store.commitAutomatic(second, interruptAfterAcceptance())).rejects.toThrow(
        "fixture after acceptance",
      );
      expect((await store.knownAutomatic(sourceA))?.batchId).toBe(first.batchId);
      expect((await store.knownAutomatic(sourceB))?.batchId).toBe(second.batchId);
      expect((await store.commitAutomatic(first, control)).added).toBe(1);
      expect((await store.commitAutomatic(second, control)).added).toBe(1);
      expect(await readFile(original)).toEqual(Buffer.alloc(0));
      expect((await store.list("user")).map((card) => card.id).sort()).toEqual(
        [first.ops[0]?.after?.row.id, second.ops[0]?.after?.row.id].sort(),
      );
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("rejects duplicate additions in the same batch before accepting a plan", async () => {
    const residual = Buffer.from([0]);
    const { original, store } = await withResidual(residual);
    try {
      await expect(
        store.prepareAutomatic({ kind: "direct", scope: "user", key: "duplicate", version: "1" }, [
          { kind: "ADD", input },
          { kind: "ADD", input },
        ]),
      ).rejects.toThrow("重复新增身份");
      expect(await readFile(original)).toEqual(residual);
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("does not bypass an indexed card whose source has become incomplete", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-residual-add-"));
    const store = new MemoryStore(root);
    try {
      const card = await store.saveAutomatic(input);
      if (card === undefined) throw new Error("Expected an automatic fixture card");
      const path = join(root, "memory", "user", "topics", `${card.topic}-${card.id.slice(4)}.md`);
      const damaged = Buffer.from([0]);
      await writeFile(path, damaged);
      await expect(store.validateAutomatic(input)).rejects.toThrow("记忆源身份或标题已损坏");
      expect(await readFile(path)).toEqual(damaged);
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("refuses an occupied long-ID destination instead of selecting or overwriting another", async () => {
    const { topics, original, store } = await withResidual(Buffer.from([0]));
    const source = { kind: "direct" as const, scope: "user", key: "occupied", version: "1" };
    const identity = JSON.stringify([
      "codant-memory-residual-add-v1",
      memoryCommitId(source),
      input.scope,
      input.type,
      input.title,
      input.content,
    ]);
    const longId = createHash("sha256").update(identity).digest("hex").slice(0, 32);
    const target = join(topics, `${topicSlug(input.title)}-${longId}.md`);
    const occupied = Buffer.from("existing fixture");
    await writeFile(target, occupied, { flag: "wx" });
    try {
      await expect(store.prepareAutomatic(source, [{ kind: "ADD", input }])).rejects.toThrow(
        "记忆新增路径已有文件",
      );
      expect(await readFile(original)).toEqual(Buffer.from([0]));
      expect(await readFile(target)).toEqual(occupied);
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("keeps an accepted plan on its original path when that path becomes occupied", async () => {
    const { root, original, store } = await withResidual(Buffer.from([0]));
    const source = { kind: "direct" as const, scope: "user", key: "accepted", version: "1" };
    let checks = 0;
    try {
      const plan = await store.prepareAutomatic(source, [{ kind: "ADD", input }]);
      await expect(
        store.commitAutomatic(plan, {
          assertCurrent() {},
          async verifySource() {
            checks++;
            if (checks === 3) throw new Error("fixture after plan acceptance");
          },
        }),
      ).rejects.toThrow("fixture after plan acceptance");
      const accepted = await store.knownAutomatic(source);
      expect(accepted?.batchId).toBe(plan.batchId);
      const logicalPath = accepted?.ops[0]?.after?.logicalPath;
      if (logicalPath === undefined) throw new Error("Original accepted path is missing");
      const target = join(root, "memory", ...logicalPath.split("/"));
      const occupied = Buffer.from([0, 42]);
      await writeFile(target, occupied, { flag: "wx" });
      await expect(store.commitAutomatic(plan, control)).rejects.toThrow(
        "不是原计划完整before/after",
      );
      expect(await readFile(target)).toEqual(occupied);
      expect(await readFile(original)).toEqual(Buffer.from([0]));
      expect((await store.knownAutomatic(source))?.ops[0]?.after?.logicalPath).toBe(logicalPath);
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("rejects an invalid scope before it can index another bucket", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-residual-add-"));
    const topics = join(root, "memory", "user", "topics");
    await mkdir(topics, { recursive: true });
    const path = join(topics, "existing-12345678.md");
    const content =
      "---\nid: mem-12345678\ntype: feedback\ntitle: Existing card\nimportance: 5\n---\n\nOriginal card\n";
    await writeFile(path, content, { flag: "wx" });
    const store = new MemoryStore(root);
    const invalid = { ...input, scope: "../user" };
    try {
      await expect(store.validateAutomatic(invalid)).rejects.toThrow();
      await expect(
        store.prepareAutomatic({ kind: "direct", scope: "../user", key: "invalid", version: "1" }, [
          { kind: "ADD", input: invalid },
        ]),
      ).rejects.toThrow();
      expect((await store.list("user")).map((card) => card.id)).toEqual(["mem-12345678"]);
      expect(await readFile(path, "utf8")).toBe(content);
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("refuses a residual with another hard link", async () => {
    const { original, store } = await withResidual(Buffer.from([0]));
    const secondLink = original + ".fixture-link";
    await link(original, secondLink);
    try {
      await expect(store.validateAutomatic(input)).rejects.toThrow("单链接普通文件");
      expect(await readFile(original)).toEqual(Buffer.from([0]));
      expect(await readFile(secondLink)).toEqual(Buffer.from([0]));
    } finally {
      await store.drain();
      store.close();
    }
  });

  it("refuses bytes whose read handle has a different identity", async () => {
    const { original, store } = await withResidual(Buffer.from([0]));
    const actual = MemoryCommitFiles.prototype.readSourcePrefix;
    const read = vi
      .spyOn(MemoryCommitFiles.prototype, "readSourcePrefix")
      .mockImplementation(async function (relative, limit) {
        const result = await actual.call(this, relative, limit);
        if (result !== undefined)
          Object.defineProperty(result.source, "ino", { value: result.source.ino + 1n });
        return result;
      });
    try {
      await expect(store.validateAutomatic(input)).rejects.toThrow("来源在确认后变化");
      expect(await readFile(original)).toEqual(Buffer.from([0]));
    } finally {
      read.mockRestore();
      await store.drain();
      store.close();
    }
  });

  it("refuses an unresolved missing index in the fallback directory", async () => {
    const { root, topics, original, store } = await withResidual(Buffer.from([0]));
    const indexedPath = join(topics, "fixture-foreign.md");
    const keptPath = join(topics, "fixture-foreign.kept");
    const content =
      "---\nid: mem-foreign\ntype: feedback\ntitle: Foreign card\nimportance: 5\n---\n\nKept card\n";
    await writeFile(indexedPath, content, { flag: "wx" });
    try {
      expect((await store.list("user")).map((card) => card.id)).toEqual(["mem-foreign"]);
      await rename(indexedPath, keptPath);
      const database = new DatabaseSync(join(root, "memory.db"));
      try {
        database
          .prepare("UPDATE cards SET scope = ?, path = ? WHERE id = ?")
          .run("fixture-other", join(topics, "UNKNOWN~1.md"), "mem-foreign");
      } finally {
        database.close();
      }
      await expect(
        store.prepareAutomatic({ kind: "direct", scope: "user", key: "missing", version: "1" }, [
          { kind: "ADD", input },
        ]),
      ).rejects.toThrow("缺失索引");
      expect(await readFile(original)).toEqual(Buffer.from([0]));
      expect(await readFile(keptPath, "utf8")).toBe(content);
    } finally {
      await store.drain();
      store.close();
    }
  });

  it.skipIf(process.platform !== "win32")(
    "refuses an indexed residual reached through a non-ASCII case alias",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "codant-Ä-residual-"));
      const alias = root.replace("codant-Ä-residual-", "codant-ä-residual-");
      const originalRoot = await lstat(root, { bigint: true });
      const aliasRoot = await lstat(alias, { bigint: true });
      expect([aliasRoot.dev, aliasRoot.ino]).toEqual([originalRoot.dev, originalRoot.ino]);
      const topics = join(root, "memory", "user", "topics");
      await mkdir(topics, { recursive: true });
      const path = join(topics, `${topicSlug(input.title)}-${memoryCardId(input).slice(4)}.md`);
      const content =
        "---\nid: mem-foreign\ntype: feedback\ntitle: Existing indexed card\nimportance: 5\n---\n\nOriginal card\n";
      await writeFile(path, content, { flag: "wx" });
      const store = new MemoryStore(root);
      try {
        expect((await store.list("user")).map((card) => card.id)).toEqual(["mem-foreign"]);
        const database = new DatabaseSync(join(root, "memory.db"));
        try {
          database
            .prepare("UPDATE cards SET path = ? WHERE id = ?")
            .run(path.replace(root, alias), "mem-foreign");
        } finally {
          database.close();
        }
        await writeFile(path, Buffer.from([0]));
        await expect(store.validateAutomatic(input)).rejects.toThrow("可能已被索引");
        expect(await readFile(path)).toEqual(Buffer.from([0]));
      } finally {
        await store.drain();
        store.close();
      }
    },
  );
});
