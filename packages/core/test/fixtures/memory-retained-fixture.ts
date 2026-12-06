import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import type { MemoryStore, MemoryCard } from "../../src/memory/store.js";
import type { MemoryPipeline } from "../../src/memory/pipeline.js";

// Only these two legacy suites use this fixture. Production SQLite and file IO
// stay real; deletion of an explicitly registered card retains its original file.
const roots = new Map<string, { dev: bigint; ino: bigint }>();
const cards = new Map<string, { root: string; dev: bigint; ino: bigint }>();
const stores = new Set<MemoryStore>();
const pipelines = new Set<MemoryPipeline>();
const denied: string[] = [];
export const retainedCards: string[] = [];

export function deny(operation: string): never {
  denied.push(operation);
  throw new Error(`Memory fixture denied ${operation}`);
}

function directory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path)
    deny("noncanonical directory");
}

function ownedFile(path: string, root: string) {
  if (!roots.has(root) || !isAbsolute(path) || resolve(path) !== path)
    return deny("unregistered path");
  const inside = relative(root, path);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return deny("outside fixture");
  directory(root);
  const original = roots.get(root);
  if (original === undefined) return deny("unregistered root");
  const current = lstatSync(root, { bigint: true });
  if (original.dev !== current.dev || original.ino !== current.ino)
    return deny("changed fixture root");
  let parent = root;
  for (const part of inside.split(sep).slice(0, -1)) {
    parent = join(parent, part);
    directory(parent);
  }
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(path) !== path)
    return deny("noncanonical regular file");
  return stat;
}

function retain(path: unknown, options?: unknown): Promise<void> {
  if (typeof path !== "string") return deny("non-string deletion");
  const card = cards.get(path);
  if (card === undefined) return deny("unregistered deletion");
  if (
    options !== undefined &&
    (typeof options !== "object" ||
      options === null ||
      Object.keys(options).join() !== "force" ||
      !("force" in options) ||
      typeof options.force !== "boolean")
  )
    return deny("unsupported rm options");
  const stat = ownedFile(path, card.root);
  if (stat.dev !== card.dev || stat.ino !== card.ino) return deny("changed card identity");
  // mkdtemp creates a private, previously absent directory. Its only destination
  // cannot collide with an older retained file; never move into the memory tree.
  const retained = mkdtempSync(join(card.root, "retained-card-"));
  directory(retained);
  const target = join(retained, basename(path));
  try {
    lstatSync(target);
    return deny("retained destination exists");
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT")
      throw error;
  }
  renameSync(path, target);
  retainedCards.push(target);
  cards.delete(path);
  return Promise.resolve();
}

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FsPromises>();
  const guard = {
    ...actual,
    rm: retain,
    unlink: (path: unknown) => retain(path),
    rmdir: () => deny("rmdir"),
  };
  return { ...guard, default: guard };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  const guard = {
    ...actual,
    promises: {
      ...actual.promises,
      rm: retain,
      unlink: (path: unknown) => retain(path),
      rmdir: () => deny("rmdir"),
    },
    rm: () => deny("callback rm"),
    rmSync: () => deny("rmSync"),
    unlink: () => deny("callback unlink"),
    unlinkSync: () => deny("unlinkSync"),
    rmdir: () => deny("callback rmdir"),
    rmdirSync: () => deny("rmdirSync"),
  };
  return { ...guard, default: guard };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  const guard = Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? () => deny(`child_process.${name}`) : value,
    ]),
  );
  return { ...guard, default: guard };
});

export function memoryRoot(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codant-memory-retained-"));
  const stat = lstatSync(root, { bigint: true });
  roots.set(root, { dev: stat.dev, ino: stat.ino });
  directory(root);
  return root;
}

export function ownStore(store: MemoryStore): MemoryStore {
  stores.add(store);
  return store;
}

export function ownPipeline(pipeline: MemoryPipeline): MemoryPipeline {
  pipelines.add(pipeline);
  return pipeline;
}

function topics(memoryRoot: string, scope: string): string {
  return scope === "user"
    ? join(memoryRoot, "user", "topics")
    : join(memoryRoot, "projects", scope, "topics");
}

export function registerDeletion(store: MemoryStore, card: MemoryCard): string {
  const root = dirname(store.root);
  const path = join(topics(store.root, card.scope), `${card.topic}-${card.id.slice(4)}.md`);
  const stat = ownedFile(path, root);
  cards.set(path, { root, dev: stat.dev, ino: stat.ino });
  return path;
}

export async function closeStore(store: MemoryStore): Promise<void> {
  await store.drain();
  store.close();
  stores.delete(store);
}

export function copyCardToFreshRoot(store: MemoryStore, card: MemoryCard): string {
  const from = join(topics(store.root, card.scope), `${card.topic}-${card.id.slice(4)}.md`);
  ownedFile(from, dirname(store.root));
  const root = memoryRoot();
  const to = topics(join(root, "memory"), card.scope);
  mkdirSync(to, { recursive: true });
  copyFileSync(from, join(to, basename(from)), constants.COPYFILE_EXCL);
  return root;
}

beforeEach(() => {
  if (stores.size || pipelines.size) throw new Error("Previous memory owner is not closed");
  denied.length = 0;
  retainedCards.length = 0;
  vi.stubGlobal("fetch", () => deny("fetch"));
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    const drained = await Promise.allSettled(
      [...pipelines].map(async (pipeline) => {
        await pipeline.drain();
        pipelines.delete(pipeline);
      }),
    );
    for (const result of drained) if (result.status === "rejected") failures.push(result.reason);
    const closed = await Promise.allSettled([...stores].map(closeStore));
    for (const result of closed) if (result.status === "rejected") failures.push(result.reason);
    try {
      expect(denied).toEqual([]);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length)
      throw new AggregateError(failures, "Memory fixture owners failed to close");
    cards.clear();
    roots.clear(); // Forget only the registrations, never remove retained files.
  } finally {
    vi.unstubAllGlobals();
  }
});
