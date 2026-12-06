import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { executeMemoryToolV2 } from "@codant/core/ant";
import {
  listMemoryResiduals,
  MemoryPipeline,
  MemoryStore,
  projectMemoryScopes,
  projectScope,
} from "@codant/core/memory";
import type { ModelClient } from "@codant/core/model";

import { handleMemoryRequest } from "../src/memory-rpc.js";
import { DAILY_PROTOCOL_VERSION } from "../src/daily-protocol.js";
import { memoryCatalogResponseSchema } from "../src/protocol.js";

async function withProject(
  run: (root: string, workspace: string, alias: string, store: MemoryStore) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "codant-project-memory-"));
  const workspace = join(root, "SampleWorkspace");
  await mkdir(workspace);
  const store = new MemoryStore(join(root, "data"));
  try {
    await run(root, workspace, join(root, "SAMPLEWORKSPACE"), store);
  } finally {
    await store.drain();
    store.close();
  }
}

async function rpc(store: MemoryStore, method: string, params: unknown) {
  let result: unknown;
  let error: { code: number; message: string } | undefined;
  await handleMemoryRequest(
    method,
    params,
    store,
    (value) => {
      result = value;
    },
    (code, message) => {
      error = { code, message };
    },
    undefined,
    { id: "fixture", protocolVersion: DAILY_PROTOCOL_VERSION },
  );
  return { result, error };
}

it.runIf(process.platform === "win32")(
  "shares new Windows project memory across casing while preserving both exact old buckets",
  async () =>
    withProject(async (root, workspace, alias, store) => {
      const [shared, original] = projectMemoryScopes(workspace);
      const [same, alternate] = projectMemoryScopes(alias);
      expect(shared).toMatch(/^v3-/);
      expect(same).toBe(shared);
      expect(original).toMatch(/^v2-/);
      expect(alternate).toMatch(/^v2-/);
      expect(alternate).not.toBe(original);
      if (original === undefined || alternate === undefined) throw new Error("Missing old scopes");

      const legacy = await store.save({
        scope: original,
        type: "feedback",
        title: "Original project card",
        content: "Original marker",
      });
      const other = await store.save({
        scope: alternate,
        type: "feedback",
        title: "Alias project card",
        content: "Alternate marker",
      });
      const originalTopics = join(root, "data", "memory", "projects", original, "topics");
      const originalName = (await readdir(originalTopics))[0];
      if (originalName === undefined) throw new Error("Missing fixture card");
      const originalPath = join(originalTopics, originalName);
      const bytes = await readFile(originalPath);

      const note = { text: "Shared marker", title: "Shared project card" };
      const save = await rpc(store, "memory/save", { ...note, cwd: workspace });
      expect(save.error).toBeUndefined();
      expect(save.result).toEqual({ id: expect.stringMatching(/^mem-/), title: note.title });
      expect((await rpc(store, "memory/save", { ...note, cwd: alias })).result).toEqual(
        save.result,
      );
      const catalog = async (cwd: string, cursor?: string) => {
        const result = await rpc(store, "memory/catalog", { cwd, limit: 1, cursor });
        return memoryCatalogResponseSchema.parse(result.result);
      };
      const page = await catalog(workspace);
      expect(page.currentScope).toBe(shared);
      expect(page.nextCursor).toBeDefined();
      const next = await catalog(workspace, page.nextCursor);
      expect([...page.data, ...next.data].map((card) => card.title).sort()).toEqual([
        "Original project card",
        "Shared project card",
      ]);
      expect(
        (await rpc(store, "memory/catalog", { cwd: alias, cursor: page.nextCursor })).error,
      ).toMatchObject({ code: -32602 });
      expect((await rpc(store, "memory/list", { cwd: alias })).result).toMatchObject({
        currentScope: shared,
        cards: expect.arrayContaining([expect.objectContaining({ id: other.id })]),
      });
      expect(await store.summaryFor(alias)).toContain("Shared marker");
      expect(await store.summaryFor(alias)).not.toContain("Original marker");
      expect(
        await executeMemoryToolV2("memory_read", JSON.stringify({ id: legacy.id }), store, alias),
      ).not.toContain("Original marker");
      expect(
        await executeMemoryToolV2(
          "memory_read",
          JSON.stringify({ id: legacy.id }),
          store,
          workspace,
        ),
      ).toBe("Original marker");

      const sharedTopics = join(root, "data", "memory", "projects", shared, "topics");
      await writeFile(join(originalTopics, "partial.md"), Buffer.from([0]), { flag: "wx" });
      await writeFile(join(sharedTopics, "shared-partial.md"), Buffer.from([0]), { flag: "wx" });
      const residual = (cwd: string) =>
        listMemoryResiduals({ cwd, dataDirectory: join(root, "data") });
      expect((await residual(workspace)).data).toHaveLength(2);
      expect((await residual(alias)).data.map((item) => item.bucket)).toEqual([
        "projects/" + shared,
      ]);

      const linked = join(root, "LinkedWorkspace");
      await symlink(workspace, linked, "junction");
      expect(projectMemoryScopes(linked)).toEqual([expect.stringMatching(/^v2-/)]);
      expect((await catalog(linked)).data).toEqual([]);
      expect((await catalog(join(root, "NoDirectory"))).currentScope).toMatch(/^v2-/);
      expect(await readFile(originalPath)).toEqual(bytes);
    }),
);

it.runIf(process.platform === "win32")(
  "retains the original automatic scope and reuses its accepted plan",
  async () =>
    withProject(async (_root, workspace, _alias, store) => {
      const [scope, exact] = projectMemoryScopes(workspace);
      if (exact === undefined) throw new Error("Missing old scope");
      const source = {
        kind: "session" as const,
        key: "fixture.jsonl",
        scope: projectScope(workspace),
        version: "sha256-v1:" + "a".repeat(64),
      };
      expect(source.scope).toBe(exact);
      const older = await store.prepareAutomatic(source, [
        {
          kind: "ADD",
          input: {
            scope: source.scope,
            type: "feedback",
            title: "Accepted fixture",
            content: "Bound to the original scope.",
            originSession: source.key,
          },
        },
      ]);
      let checks = 0;
      const gate = {
        assertCurrent() {},
        async verifySource() {
          if (++checks === 3) throw new Error("Interrupted after acceptance");
        },
      };
      await expect(store.commitAutomatic(older, gate)).rejects.toThrow(
        "Interrupted after acceptance",
      );
      const [pending] = await store.pendingAutomatic(source);
      expect(pending?.batchId).toBe(older.batchId);
      if (pending === undefined) throw new Error("Missing original accepted plan");
      const completed = await store.commitAutomatic(pending, {
        assertCurrent() {},
        async verifySource() {},
      });
      expect(completed.plan.source.scope).toBe(exact);
      expect((await store.knownAutomatic(source))?.batchId).toBe(older.batchId);
      expect(await store.list(scope)).toEqual([]);

      const blockModel = () => {
        throw new Error("Model IO is forbidden in this fixture");
      };
      const modelClient = {
        complete: blockModel,
        readTarget: blockModel,
      } as unknown as ModelClient;
      const prepare = vi.spyOn(store, "prepareAutomatic");
      vi.spyOn(store, "ratchet").mockImplementation(async () => ({ archived: 0, deleted: 0 }));
      const pipeline = new MemoryPipeline({ modelClient, store });
      await pipeline.consolidate(workspace, []);
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({ scope: exact }),
        [],
        undefined,
      );
      await pipeline.drain();
    }),
);
