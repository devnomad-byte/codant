import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type * as FsPromises from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryStore, memoryCardId, projectScope } from "../src/memory/store.js";
import { parseFrontmatter, topicSlug } from "../src/memory/card-file.js";
import { MemoryPipeline } from "../src/memory/pipeline.js";
import type { ModelClient } from "../src/model/client.js";
import { handleMemoryRequest } from "../../api/src/memory-rpc.js";

const fault = vi.hoisted(() => ({ mode: "" as "" | "partial" | "verification", failLstat: false }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FsPromises>();
  return {
    ...fs,
    async open(path: string, flags: string, mode?: number) {
      const file = await fs.open(path, flags, mode);
      if (typeof path !== "string" || !path.endsWith(".md") || flags !== "wx+" || !fault.mode)
        return file;
      const selected = fault.mode;
      fault.mode = "";
      let writes = 0;
      return {
        async write(buffer: Buffer, offset: number, length: number, position: number) {
          writes++;
          if (selected === "partial" && writes === 2) {
            await file.write(buffer, offset, Math.max(0, length - 6), position);
            throw Object.assign(new Error("fixture interrupted write"), { code: "EIO" });
          }
          return file.write(buffer, offset, length, position);
        },
        read: file.read.bind(file),
        stat: file.stat.bind(file),
        sync: file.sync.bind(file),
        async close() {
          await file.close();
          if (selected === "verification") fault.failLstat = true;
        },
      };
    },
    async lstat(path: string, options?: Parameters<typeof fs.lstat>[1]) {
      if (fault.failLstat && typeof path === "string" && path.endsWith(".md")) {
        fault.failLstat = false;
        throw Object.assign(new Error("fixture verification unavailable"), { code: "EIO" });
      }
      return fs.lstat(path, options);
    },
  };
});

// Test roots are newly created, identity checked before cleanup, and never send
// commands to a model or an execution tool.
const fixture = resolve(process.env.CODANT_ACCEPTANCE_TMP ?? tmpdir());
const stores: MemoryStore[] = [];
const roots: { path: string; parent: string; dev: bigint; ino: bigint }[] = [];
async function fresh() {
  const parent = await realpath(fixture);
  const root = await mkdtemp(join(parent, "memory-save-"));
  const info = await lstat(root, { bigint: true });
  roots.push({ path: root, parent, dev: info.dev, ino: info.ino });
  const store = new MemoryStore(root);
  stores.push(store);
  return { root, store };
}
afterEach(async () => {
  fault.mode = "";
  fault.failLstat = false;
  for (const store of stores.splice(0)) {
    await store.drain();
    store.close();
  }
  for (const root of roots.splice(0)) {
    const info = await lstat(root.path, { bigint: true });
    if (
      dirname(root.path) !== root.parent ||
      !basename(root.path).startsWith("memory-save-") ||
      (await realpath(root.path)) !== root.path ||
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.dev !== root.dev ||
      info.ino !== root.ino
    )
      throw new Error("Refusing cleanup of an unverified test fixture");
    await rm(root.path, { recursive: true });
  }
});
const input = {
  scope: "user",
  type: "feedback" as const,
  title: "Fixture preference",
  content: "Original fixture content",
  manual: true,
};
function cardPath(root: string, card: { topic: string; id: string }) {
  return join(root, "memory", "user", "topics", `${card.topic}-${card.id.slice(4)}.md`);
}

describe("explicit memory save preserves existing knowledge", () => {
  it("preserves a hand-edited card and makes the requested original a separate idempotent card", async () => {
    const { root, store } = await fresh();
    const original = await store.save(input);
    const path = cardPath(root, original);
    const edited = (await readFile(path, "utf8"))
      .replace("Original fixture content", "Hand edited fixture content")
      .replace("\n---\n\n", "\ncustom_field: retained\n---\n\n");
    await writeFile(path, edited, "utf8");
    const requested = await store.save(input);
    expect(await readFile(path, "utf8")).toBe(edited);
    expect(requested.id).not.toBe(original.id);
    expect(requested.manual).toBe(true);
    expect((await store.save(input)).id).toBe(requested.id);
    expect((await store.list("user")).map((card) => card.id).sort()).toEqual(
      [original.id, requested.id].sort(),
    );
  });

  it("does not rewrite or reset usage on an exact repeated manual save", async () => {
    const { root, store } = await fresh();
    const original = await store.save(input);
    await store.search("Original fixture content", "user");
    const before = await store.show(original.id);
    const bytes = await readFile(cardPath(root, original));
    const repeated = await store.save(input);
    expect(repeated.id).toBe(original.id);
    expect(await readFile(cardPath(root, original))).toEqual(bytes);
    expect((await store.show(original.id))?.strength).toBe(before?.strength);
  });

  it("retains the automatic card when explicitly saving the same knowledge", async () => {
    const { root, store } = await fresh();
    const automatic = await store.saveAutomatic({ ...input, manual: false });
    expect(automatic).toBeDefined();
    if (automatic === undefined) throw new Error("Expected a new automatic card");
    expect(automatic.id).toBe(memoryCardId(input));
    const bytes = await readFile(cardPath(root, automatic));
    const manual = await store.save(input);
    expect(manual.id).not.toBe(automatic.id);
    expect(manual.manual).toBe(true);
    expect(await readFile(cardPath(root, automatic))).toEqual(bytes);
    expect((await store.save(input)).id).toBe(manual.id);
  });

  it("treats an automatic ADD of identical manual knowledge as a no-op", async () => {
    const { root, store } = await fresh();
    const manual = await store.save(input);
    const bytes = await readFile(cardPath(root, manual));
    expect(await store.saveAutomatic({ ...input, manual: false })).toBeUndefined();
    const plan = await store.prepareAutomatic(
      { kind: "direct", scope: "user", key: "fixture", version: "1" },
      [{ kind: "ADD", input: { ...input, manual: false } }],
    );
    expect(plan.ops).toEqual([]);
    expect(await readFile(cardPath(root, manual))).toEqual(bytes);
  });

  it("continues to prepare updates of existing automatic cards", async () => {
    const { store } = await fresh();
    const automatic = await store.saveAutomatic({ ...input, manual: false });
    if (automatic === undefined) throw new Error("Expected an automatic card");
    const before = (await store.consolidationCards("user")).find(
      (card) => card.id === automatic.id,
    );
    if (before === undefined) throw new Error("Automatic card is missing");
    const plan = await store.prepareAutomatic(
      { kind: "direct", scope: "user", key: "fixture-update", version: "1" },
      [
        {
          kind: "UPDATE",
          before,
          input: {
            type: input.type,
            title: input.title,
            content: "Updated fixture content",
            importance: 5,
          },
        },
      ],
    );
    expect(plan.ops).toHaveLength(1);
    expect(plan.ops[0]?.kind).toBe("UPDATE");
    expect(plan.ops[0]?.after?.row.id).toBe(automatic.id);
  });

  it("reuses an existing legacy manual ID after an index rebuild", async () => {
    const { root, store } = await fresh();
    const id = memoryCardId(input);
    const dir = join(root, "memory", "user", "topics");
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${topicSlug(input.title)}-${id.slice(4)}.md`);
    const raw = `---\nid: ${id}\ntype: feedback\ntitle: ${input.title}\nimportance: 5\norigin: manual\nextra: preserved\n---\n\n${input.content}\n`;
    await writeFile(path, raw, { encoding: "utf8", flag: "wx" });
    const repeated = await store.save(input);
    expect(repeated.id).toBe(id);
    expect(await readFile(path, "utf8")).toBe(raw);
  });

  it("keeps automatic consolidation working after a legacy card was hand-edited", async () => {
    const { root, store } = await fresh();
    const workspace = join(root, "workspace");
    const scope = projectScope(workspace);
    const scoped = { ...input, scope };
    const id = memoryCardId(scoped);
    const dir = join(root, "memory", "projects", scope, "topics");
    await mkdir(dir, { recursive: true });
    const oldPath = join(dir, `${topicSlug(input.title)}-${id.slice(4)}.md`);
    const old = `---\nid: ${id}\ntype: feedback\ntitle: ${input.title}\nimportance: 5\norigin: manual\n---\n\nHand edited fixture content\n`;
    await writeFile(oldPath, old, { encoding: "utf8", flag: "wx" });
    const saved = await store.save(scoped);
    expect(saved.id).not.toBe(id);
    expect(await store.saveAutomatic({ ...scoped, manual: false })).toBeUndefined();
    const candidate = {
      title: input.title,
      type: input.type,
      content: input.content,
      importance: 5,
    };
    const model = {
      async bind() {
        return {
          alias: "fixture",
          provider: "fixture",
          wire: "openai-chat-completions",
          baseUrl: "fixture",
          model: "fixture",
          apiKey: "fixture",
          retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
          contextWindow: 32000,
        };
      },
      adapterFor() {
        return {
          wire: "openai-chat-completions",
          async complete() {
            return {
              text: JSON.stringify({ ops: [{ op: "ADD", candidate }] }),
              toolCalls: [],
              usage: {},
              finishReason: "stop",
              model: "fixture",
            };
          },
        };
      },
    } as unknown as ModelClient;
    const pipeline = new MemoryPipeline({ store, modelClient: model });
    try {
      expect(await pipeline.consolidate(workspace, [candidate])).toEqual({
        added: 0,
        updated: 0,
        deleted: 0,
      });
      expect(await readFile(oldPath, "utf8")).toBe(old);
      expect((await store.list(scope)).map((card) => card.id).sort()).toEqual(
        [id, saved.id].sort(),
      );
    } finally {
      await pipeline.drain();
    }
  });

  it("uses the actual memory/save handler and preserves the RPC receipt", async () => {
    const { root, store } = await fresh();
    const call = async () => {
      let result: unknown;
      await handleMemoryRequest(
        "memory/save",
        { text: input.content },
        store,
        (value) => {
          result = value;
        },
        (_code, message) => {
          throw new Error(message);
        },
      );
      return result as { id: string; title: string };
    };
    const first = await call();
    const saved = await store.show(first.id);
    if (saved === undefined) throw new Error("RPC did not create a readable card");
    const path = cardPath(root, saved);
    const edited = (await readFile(path, "utf8")).replace(input.content, "RPC fixture edited");
    await writeFile(path, edited, "utf8");
    const second = await call();
    expect(second.id).not.toBe(first.id);
    expect(second.title).toBe(input.content);
    expect(await readFile(path, "utf8")).toBe(edited);
    expect((await call()).id).toBe(second.id);
  });

  it("rejects an unsafe title before creating a card", async () => {
    const { store } = await fresh();
    await expect(store.save({ ...input, title: "bad\ntitle" })).rejects.toThrow();
    await expect(store.save({ ...input, title: "    " })).rejects.toThrow();
    expect(await store.list("user")).toEqual([]);
    const trimmed = await store.save({ ...input, title: `${" ".repeat(80)}有效标题` });
    expect((await store.show(trimmed.id))?.title).toBe("有效标题");
    const unicode = await store.save({ ...input, title: `${"a".repeat(79)}🙂` });
    expect((await store.show(unicode.id))?.title).toBe("a".repeat(79));
  });

  it("retains an interrupted file without indexing it after restart", async () => {
    const { root, store } = await fresh();
    fault.mode = "partial";
    await expect(store.save(input)).rejects.toThrow("记忆保存结果未确认");
    const dir = join(root, "memory", "user", "topics");
    const names = await readdir(dir);
    expect(names).toHaveLength(1);
    const name = names[0];
    if (name === undefined) throw new Error("Expected the interrupted fixture card");
    const partial = join(dir, name);
    const bytes = await readFile(partial);
    expect(bytes[0]).toBe(0);
    expect(bytes.toString("utf8")).toContain("title: Fixture preference");
    expect(parseFrontmatter(bytes.toString("utf8")).data.id).toBeUndefined();
    expect(await store.list("user")).toEqual([]);
    await store.drain();
    store.close();
    const reopened = new MemoryStore(root);
    stores.push(reopened);
    expect(await reopened.list("user")).toEqual([]);
    const saved = await reopened.save(input);
    expect((await reopened.list("user")).map((card) => card.id)).toEqual([saved.id]);
    expect(await readFile(partial)).toEqual(bytes);
  });

  it("recovers a complete write after verification failed", async () => {
    const { root, store } = await fresh();
    fault.mode = "verification";
    await expect(store.save(input)).rejects.toThrow("记忆保存结果未确认");
    await store.drain();
    store.close();
    const reopened = new MemoryStore(root);
    stores.push(reopened);
    const cards = await reopened.list("user");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.content).toBe(input.content);
    expect((await reopened.save(input)).id).toBe(cards[0]?.id);
  });

  it("does not truncate the other name of a hard-linked generated index", async () => {
    const { root, store } = await fresh();
    const scope = join(root, "memory", "user");
    await mkdir(scope, { recursive: true });
    const sentinel = join(root, "fixture-sentinel.txt");
    await writeFile(sentinel, "fixture content to retain", "utf8");
    await link(sentinel, join(scope, "MEMORY.md"));
    await store.save(input);
    expect(await readFile(sentinel, "utf8")).toBe("fixture content to retain");
  });

  it("does not reuse an ID already belonging to another scope", async () => {
    const { root, store } = await fresh();
    const other = { ...input, scope: "fixture-project" };
    const collision = memoryCardId(other);
    const dir = join(root, "memory", "user", "topics");
    await mkdir(dir, { recursive: true });
    const existingPath = join(dir, `${topicSlug("Existing card")}-${collision.slice(4)}.md`);
    const raw = `---\nid: ${collision}\ntype: reference\ntitle: Existing card\norigin: manual\n---\n\nExisting fixture knowledge\n`;
    await writeFile(existingPath, raw, { encoding: "utf8", flag: "wx" });
    await store.rebuildIfEmpty("user");
    const saved = await store.save(other);
    expect(saved.id).not.toBe(collision);
    expect(await readFile(existingPath, "utf8")).toBe(raw);
    expect((await store.show(collision))?.scope).toBe("user");
  });
});
