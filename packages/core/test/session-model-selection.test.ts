import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelClient, ModelTargetIdentity } from "../src/model/client.js";
import type { BoundModel } from "../src/model/types.js";
import type { SessionEntry } from "../src/ant/session-types.js";
import type { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import type { SessionModelRecord } from "../src/context/session-model-selection-schema.js";
import { SessionOperations } from "../src/ant/session-operations.js";
import { SessionOperationAdmission } from "../src/ant/session-operation-admission.js";
import { SessionModelHistory } from "../src/ant/session-model-history.js";
import {
  SessionModelSelections,
  getSessionModelTarget,
} from "../src/ant/session-model-selection.js";

const target = (alias: string, hash: string): ModelTargetIdentity => ({
  version: 1,
  configSource: resolve("session-model-fixture/config.toml"),
  alias,
  provider: "fixture",
  model: alias,
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  capabilities: [],
  contextWindow: 128000,
  contextBudget: { source: "configured", serviceVerified: false },
  fingerprint: hash.repeat(64),
});
function gate() {
  let release!: () => void;
  const original = new Promise<void>((done) => {
    release = done;
  });
  return { original, release };
}
function fixture(failApplied = false) {
  const chosen = target("fixture/b", "b"),
    failure = new Error("original selection append close");
  const bound: BoundModel = {
    ...chosen,
    apiKey: "public-fixture-not-a-key",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const accepted = new SessionModelHistory("fixture-session"),
    writes: string[] = [],
    errors: unknown[] = [];
  let unconfirmed = false;
  const append = vi.fn((payload: string): Promise<void> => {
    writes.push(payload);
    const record = JSON.parse(payload) as SessionModelRecord;
    if (failApplied && record.phase === "applied") {
      failApplied = false;
      unconfirmed = true;
      return Promise.reject(failure);
    }
    accepted.accept(record);
    unconfirmed = false;
    return Promise.resolve();
  });
  // Bounded RAM ports replace only this controller's writer and configuration/credential dependency.
  const writer = {
    append,
    get hasUnconfirmedWork() {
      return unconfirmed;
    },
  } as unknown as SessionHistoryWriter;
  const entry = {
    session: {
      id: "fixture-session",
      workspaceRoot: resolve("session-model-fixture"),
      history: [],
    },
    historyWriter: writer,
  } as unknown as SessionEntry;
  const entries = new Map([[entry.session.id, entry]]),
    exits = new Map<string, Promise<void>>();
  const controller = new AbortController();
  const operations = new SessionOperations(controller.signal, (reason) => errors.push(reason));
  const admission = new SessionOperationAdmission(operations, {
    signal: controller.signal,
    entries,
    exits,
    closed: () => false,
    assertReady: () => undefined,
    recover: () => Promise.resolve(),
  });
  const readTarget = vi.fn<ModelClient["readTarget"]>().mockResolvedValue(chosen);
  const bind = vi.fn<ModelClient["bind"]>().mockResolvedValue(bound);
  const validate = vi
    .fn<ConstructorParameters<typeof SessionModelSelections>[0]["validate"]>()
    .mockResolvedValue(undefined);
  const selection = new SessionModelSelections({
    signal: controller.signal,
    entries,
    exits,
    operations,
    admission,
    modelClient: { readTarget, bind } as unknown as ModelClient,
    assertSettled: () => undefined,
    validate,
  });
  return {
    entry,
    writer,
    accepted,
    operations,
    selection,
    chosen,
    bound,
    readTarget,
    bind,
    validate,
    writes,
    errors,
    failure,
    unconfirmed: () => unconfirmed,
  };
}
let original: ReturnType<typeof fixture> | undefined;
beforeEach(() => {
  if (original !== undefined) throw new Error("Original selection RAM graph remains owned");
});
afterEach(() => {
  if (original === undefined) return;
  if (original.operations.active !== 0 || original.unconfirmed())
    throw new Error("Original selection RAM gate/writer remains unconfirmed");
  original = undefined;
});
function until(f: ReturnType<typeof fixture>, predicate: () => boolean): Promise<void> {
  return new Promise<void>((done) => {
    const check = (): void => {
      if (predicate()) {
        unsubscribe();
        done();
      }
    };
    const unsubscribe = f.operations.observe(f.entry.session.id, check);
    check();
  });
}
const input = (f: ReturnType<typeof fixture>, id = "selection-b") => ({
  selectionId: id,
  expectedCurrentId: null,
  choice: { kind: "alias" as const, alias: f.chosen.alias, sourceIdentity: f.chosen },
});

it("holds selection behind original physical done, commits through the writer and keeps same-ID requests idempotent", async () => {
  const f = (original = fixture()),
    physical = gate();
  const turn = f.operations.admit(f.entry.session.id, () => "business returned", {
    afterSettled: () => physical.original,
  });
  expect(await turn.result).toBe("business returned");
  expect(f.selection.select(f.entry.session.id, input(f)).pending?.status).toBe("queued");
  expect(() => f.selection.select(f.entry.session.id, input(f, "another"))).toThrow("原模型选择");
  await Promise.resolve();
  expect(f.readTarget).not.toHaveBeenCalled();
  expect(f.writes).toHaveLength(0);
  expect(getSessionModelTarget(f.entry)).toBeUndefined();
  physical.release();
  await turn.done;
  await f.operations.drain();
  expect(f.accepted.snapshot()?.current?.selectionId).toBe("selection-b");
  expect(f.writes.map((payload) => (JSON.parse(payload) as SessionModelRecord).phase)).toEqual([
    "requested",
    "applied",
  ]);
  expect(f.bind).toHaveBeenCalledWith(
    f.chosen.alias,
    undefined,
    { purpose: "conversation", sessionId: f.entry.session.id },
    undefined,
    f.chosen,
  );
  expect(f.validate).toHaveBeenCalledWith(f.entry, f.chosen, f.bound);
  expect(getSessionModelTarget(f.entry)).toEqual(f.chosen);
  expect(f.selection.select(f.entry.session.id, input(f)).selection?.status).toBe("applied");
  expect(f.writes).toHaveLength(2);
  expect(JSON.stringify(f.selection.query(f.entry.session.id))).not.toContain(f.bound.apiKey);
  expect(() =>
    f.selection.select(f.entry.session.id, { ...input(f), choice: { kind: "inherit" } }),
  ).toThrow("内容不符");
  expect(f.errors).toEqual([]);
});

it("retains an unknown applied payload and original FIFO until explicit recovery confirms that same writer", async () => {
  const f = (original = fixture(true));
  f.selection.select(f.entry.session.id, input(f));
  await until(
    f,
    () => f.selection.query(f.entry.session.id, "selection-b").selection?.status === "unconfirmed",
  );
  await until(f, () => f.errors.length === 1);
  expect(f.selection.query(f.entry.session.id).current).toBeNull();
  expect(() => getSessionModelTarget(f.entry)).toThrow("尚未确认");
  expect(f.errors).toEqual([f.failure]);
  const attempted = f.writes.at(-1);
  let next = 0;
  const following = f.operations.admit(f.entry.session.id, () => {
    next++;
  });
  await Promise.resolve();
  expect(next).toBe(0);
  await f.selection.recover(f.entry);
  await following.result;
  await f.operations.drain();
  expect(next).toBe(1);
  expect(f.entry.historyWriter).toBe(f.writer);
  expect(f.writes.at(-1)).toBe(attempted);
  expect(f.writes).toHaveLength(3);
  expect(f.accepted.snapshot()?.current?.selectionId).toBe("selection-b");
  expect(f.selection.query(f.entry.session.id, "selection-b").selection?.status).toBe("applied");
});

it("recovers all original IDs for old-request lookup and rejects conflicting content without writing or binding", () => {
  const f = (original = fixture()),
    a = target("fixture/a", "a");
  const request: Extract<SessionModelRecord, { phase: "requested" }> = {
    role: "system",
    name: "codant_session_model",
    version: 1,
    sessionId: f.entry.session.id,
    selectionId: "old-a",
    previousSelectionId: null,
    choice: { kind: "alias", alias: a.alias, sourceIdentity: a },
    phase: "requested",
    ts: 1,
  };
  f.accepted.accept(request);
  f.accepted.accept({ ...request, phase: "applied", ts: 2 });
  const latest: typeof request = {
    ...request,
    selectionId: "latest-b",
    previousSelectionId: "old-a",
    choice: input(f).choice,
    ts: 3,
  };
  f.accepted.accept(latest);
  f.accepted.accept({ ...latest, phase: "applied", ts: 4 });
  const recovered = f.accepted.snapshot();
  if (recovered === undefined) throw new Error("Original selection records were not recovered");
  f.entry.modelSelection = recovered;
  expect(
    f.selection.select(f.entry.session.id, {
      selectionId: "old-a",
      expectedCurrentId: null,
      choice: request.choice,
    }).selection?.record.selectionId,
  ).toBe("old-a");
  expect(() =>
    f.selection.select(f.entry.session.id, { ...input(f), selectionId: "old-a" }),
  ).toThrow("内容不符");
  expect(() => f.selection.select(f.entry.session.id, input(f))).toThrow("当前模型选择已变化");
  expect(f.selection.query(f.entry.session.id).current?.selectionId).toBe("latest-b");
  expect(f.writes).toHaveLength(0);
  expect(f.bind).not.toHaveBeenCalled();
  expect(f.readTarget).not.toHaveBeenCalled();
});
