import type * as Files from "node:fs/promises";
import type * as Child from "node:child_process";
import type * as Net from "node:net";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelClient, ModelSetupCommitter } from "@codant/core/model";
import { ModelSetupOwner } from "../src/model-setup-owner.js";
import { ModelSetupDraft } from "../src/model-setup-draft.js";
import { ModelSetupRequests } from "../src/model-setup-rpc.js";
import {
  createModelSetupConnection,
  readModelSetupSource,
  ModelSetupRefusal,
} from "../src/model-setup-source.js";
import { modelSetupResponseSchema } from "../src/model-setup-protocol.js";
import type { ModelSetupParams } from "../src/model-setup-protocol.js";

const io = vi.hoisted(() => {
  const jobs: { original: Promise<unknown>; done: boolean; failed: boolean }[] = [];
  const failures: unknown[] = [];
  function observe<T>(original: Promise<T>): Promise<T> {
    const row = { original, done: false, failed: false };
    jobs.push(row);
    void original.then(
      () => {
        row.done = true;
      },
      (cause: unknown) => {
        row.done = true;
        row.failed = true;
        failures.push(cause);
      },
    );
    return original;
  }
  function deny(): never {
    const cause = new Error("External setup host IO forbidden");
    failures.push(cause);
    throw cause;
  }
  function block(source: Record<string, unknown>) {
    return Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
  }
  return { jobs, failures, observe, deny, block, parent: "", root: "" };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof Files>();
  const check = (path: unknown): void => {
    if (typeof path !== "string" || !io.root) return io.deny();
    const part = relative(io.root, resolve(path));
    if (isAbsolute(part) || part === ".." || part.startsWith(".." + sep)) io.deny();
  };
  return {
    ...io.block(actual),
    mkdtemp(prefix: string) {
      if (prefix !== join(io.parent, "model-setup-host-")) return io.deny();
      return io.observe(actual.mkdtemp(prefix));
    },
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      check(args[0]);
      return io.observe(actual.readFile(...args));
    },
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      check(args[0]);
      return io.observe(actual.writeFile(...args));
    },
    mkdir: (...args: Parameters<typeof actual.mkdir>) => {
      check(args[0]);
      return io.observe(actual.mkdir(...args));
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      check(args[0]);
      check(args[1]);
      return io.observe(actual.rename(...args));
    },
    realpath: (...args: Parameters<typeof actual.realpath>) => {
      if (args[0] !== io.parent) check(args[0]);
      return io.observe(actual.realpath(...args));
    },
    rm: (...args: Parameters<typeof actual.rm>) => {
      check(args[0]);
      return io.observe(actual.rm(...args));
    },
  };
});
vi.mock("node:child_process", async (original) => ({
  ...io.block(await original<typeof Child>()),
}));
vi.mock("node:net", async (original) => ({ ...io.block(await original<typeof Net>()) }));
vi.mock("../../core/dist/native-koffi.js", () => ({ loadKoffi: io.deny }));
// This RPC fixture uses actual D-archive config IO; physical write-lock behavior has its own tests.
vi.mock("../../core/dist/model/config-write-lock.js", () => ({
  acquireModelConfigWriteLock: async (path: string) => ({
    path,
    assertCurrent: async () => undefined,
    release: () => undefined,
  }),
  preflightModelConfigWriteTarget: async () => undefined,
  ModelConfigLockError: class extends Error {},
}));

const key = "public-setup-host-fixture-key";
let fixture:
  { root: string; client: ModelClient; close: () => Promise<void>; checked: boolean } | undefined;
let retained: unknown;
async function create(fetchImpl: typeof fetch) {
  const configured = process.env.CODANT_ACCEPTANCE_FIXTURE;
  if (!configured || !isAbsolute(configured) || !/^D:/iu.test(configured))
    throw new Error("An isolated D fixture parent is required");
  io.parent = resolve(configured);
  const root = await mkdtemp(join(io.parent, "model-setup-host-"));
  io.root = root;
  const configSource = join(root, "config.toml");
  await writeFile(configSource, "# original fixture config\n");
  const client = new ModelClient({
    configFile: configSource,
    authFile: join(root, "auth.toml"),
    fetchImpl,
  });
  const current = { root, client, close: () => client.drain(), checked: false };
  fixture = current;
  return { ...current, configSource, current };
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.stubEnv("DEEPSEEK_API_KEY", key);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(async () => {
  const current = fixture;
  if (!current?.checked || io.failures.length || io.jobs.some((row) => !row.done || row.failed)) {
    retained = { fixture, jobs: io.jobs, failures: io.failures };
    throw new Error("Original setup host graph retained", { cause: retained });
  }
  try {
    await io.observe(current.close());
    expect(current.client.hasActiveWork).toBe(false);
    const canonical = await realpath(current.root),
      part = relative(await realpath(io.parent), canonical);
    if (!part.startsWith("model-setup-host-") || part.includes(sep) || isAbsolute(part))
      throw new Error("Unsafe fixture cleanup boundary");
    await rm(canonical, { recursive: true });
  } catch (cause) {
    retained = { fixture, jobs: io.jobs, cause };
    throw new Error("Original setup host close failed", { cause: retained });
  }
  fixture = undefined;
  io.root = "";
  io.jobs.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("uses actual RPC, builtin env credentials, fixed checks and original config publication before rebinding the saved model", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key);
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "fixture-model" }] });
    const request = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      tools?: unknown;
      response_format?: unknown;
      messages?: { role?: string }[];
    };
    if (request.stream)
      return new Response(
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    const continuation = request.messages?.some((message) => message.role === "tool") ?? false;
    return Response.json({
      model: "fixture-model",
      choices: [
        {
          finish_reason: request.tools && !continuation ? "tool_calls" : "stop",
          message:
            request.tools && !continuation
              ? {
                  tool_calls: [
                    { id: "fixture-echo", function: { name: "echo", arguments: '{"text":"hi"}' } },
                  ],
                }
              : { content: continuation ? "hi" : request.response_format ? '{"ok":true}' : "OK" },
        },
      ],
    });
  });
  const f = await create(fetchImpl),
    owner = new ModelSetupOwner(f.client, f.configSource);
  f.current.close = async () => {
    await owner.drain();
    await f.client.drain();
  };
  let sequence = 0;
  const frames: unknown[] = [],
    operations: Promise<void>[] = [];
  const rpc = new ModelSetupRequests({
    owner,
    enabled: () => true,
    run(operation, failed) {
      const original = io.observe(operation());
      operations.push(original);
      void original.catch(failed);
    },
    send(frame) {
      frames.push(frame);
      return true;
    },
    fail(id, code) {
      frames.push({ jsonrpc: "2.0", id, error: { code } });
    },
  });
  async function call(params: ModelSetupParams) {
    const id = String(++sequence),
      previous = operations.length;
    expect(rpc.handle(id, "model/setup", params)).toBe(true);
    if (operations.length !== previous) await operations.at(-1);
    const frame = frames.at(-1) as { id: string; result?: unknown };
    expect(frame.id).toBe(id);
    expect(JSON.stringify(frame)).not.toContain(key);
    return modelSetupResponseSchema.parse(frame.result);
  }
  const identity = { ownerId: owner.id, draftId: "host-first" };
  const created = await call({
    action: "create",
    ...identity,
    provider: { kind: "existing", provider: "deepseek" },
  });
  if (!("snapshot" in created)) throw new Error("Original create snapshot missing");
  const credential = await call({
    action: "credential",
    ...identity,
    operationId: "credential-one",
    expectedRevision: created.snapshot.revision,
    credential: { kind: "configured" },
  });
  if (!("snapshot" in credential)) throw new Error("Original credential snapshot missing");
  const discovered = await call({
    action: "discover",
    ...identity,
    operationId: "discover-one",
    expectedRevision: credential.snapshot.revision,
  });
  if (!("snapshot" in discovered)) throw new Error("Original discovery snapshot missing");
  const page = await call({ action: "models", ...identity, discoveryOperationId: "discover-one" });
  expect(page.action === "models" && page.models).toEqual(["fixture-model"]);
  const tested = await call({
    action: "test",
    ...identity,
    operationId: "test-one",
    expectedRevision: discovered.snapshot.revision,
    model: { id: "fixture-model", contextWindow: 8192 },
    vision: false,
  });
  if (!("snapshot" in tested)) throw new Error("Original test snapshot missing");
  expect(tested.snapshot.canCommit).toBe(true);
  expect(tested.snapshot.checks.map((check) => check.status)).toEqual([
    "pass",
    "pass",
    "pass",
    "pass",
  ]);
  const commit = {
    action: "commit",
    ...identity,
    operationId: "commit-one",
    expectedRevision: tested.snapshot.revision,
    alias: "saved-fixture",
    makeDefault: true,
  } as const;
  const saved = await call(commit);
  expect("snapshot" in saved && saved.snapshot.commit).toMatchObject({
    status: "committed",
    configPublished: true,
    orphanCredential: false,
  });
  await call(commit);
  expect(fetchImpl).toHaveBeenCalledTimes(6);
  const text = await readFile(f.configSource, "utf8");
  expect(text).toContain('default_model = "saved-fixture"');
  expect(text).not.toContain(key);
  const bound = await io.observe(f.client.bind("saved-fixture"));
  expect(bound.provider).toBe("deepseek");
  expect(bound.model).toBe("fixture-model");
  const reply = await io.observe(
    f.client
      .adapterFor(bound)
      .complete(bound, { messages: [{ role: "user", content: "Reply with OK" }] }),
  );
  expect(reply.text).toBe("OK");
  f.current.checked = true;
});

it("keeps cancellation admission until the original physical close and rejects work inserted by an earlier completion observer", async () => {
  let fetched!: () => void, cancelling!: () => void, release!: () => void;
  const entered = io.observe(
    new Promise<void>((resolve) => {
      fetched = resolve;
    }),
  );
  const cancelEntered = io.observe(
    new Promise<void>((resolve) => {
      cancelling = resolve;
    }),
  );
  const originalCancel = io.observe(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"data":['));
    },
    cancel() {
      cancelling();
      return originalCancel;
    },
  });
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    fetched();
    return new Response(body);
  });
  const f = await create(fetchImpl),
    source = await readModelSetupSource(f.client, f.configSource);
  const createInput = {
    action: "create",
    ownerId: "fixture-owner",
    draftId: "cancel-first",
    provider: { kind: "existing", provider: "deepseek" },
  } as const;
  const committer = new ModelSetupCommitter({
    configSource: f.configSource,
    loginCredential: (...args) => f.client.loginCredential(...args),
    readCredentialMetadata: (...args) => f.client.readCredentialMetadata(...args),
  });
  const draft = new ModelSetupDraft(
    createInput.ownerId,
    createInput.draftId,
    source,
    createModelSetupConnection(source, createInput),
    f.client,
    committer,
  );
  f.current.close = async () => {
    draft.stop();
    await draft.drain();
    await committer.drain();
    await f.client.drain();
  };
  const credential = await io.observe(
    draft.execute({
      action: "credential",
      ownerId: createInput.ownerId,
      draftId: createInput.draftId,
      operationId: "credential",
      expectedRevision: 0,
      credential: { kind: "configured" },
    }),
  );
  const original = io.observe(
    draft.execute({
      action: "discover",
      ownerId: createInput.ownerId,
      draftId: createInput.draftId,
      operationId: "discover",
      expectedRevision: credential.revision,
    }),
  );
  let blocked = false;
  const observer = io.observe(
    original.then(() => {
      expect(() =>
        draft.execute({
          action: "credential",
          ownerId: createInput.ownerId,
          draftId: createInput.draftId,
          operationId: "must-not-enter",
          expectedRevision: draft.snapshot().revision,
          credential: { kind: "configured" },
        }),
      ).toThrow(ModelSetupRefusal);
      blocked = true;
    }),
  );
  await entered;
  const cancel = io.observe(
    draft.execute({
      action: "cancel",
      ownerId: createInput.ownerId,
      draftId: createInput.draftId,
      operationId: "cancel",
      expectedRevision: draft.snapshot().revision,
      targetOperationId: "discover",
    }),
  );
  await cancelEntered;
  expect(draft.snapshot()).toMatchObject({ status: "closing", operation: { settled: false } });
  expect(draft.hasActiveWork).toBe(true);
  release();
  await original;
  await observer;
  expect(await cancel).toMatchObject({
    status: "cancelled",
    operation: { operationId: "cancel", settled: true },
  });
  expect(blocked).toBe(true);
  expect(draft.hasActiveWork).toBe(false);
  expect(body.locked).toBe(false);
  expect(fetchImpl).toHaveBeenCalledOnce();
  f.current.checked = true;
});
