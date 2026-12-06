import type * as FileSystem from "node:fs";
import type * as FilePromises from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import type * as Net from "node:net";
import type * as Http from "node:http";
import type * as Https from "node:https";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as ModelConfig from "../src/model/config.js";
import { ModelTargetChangedError } from "../src/model/client.js";
import type { ModelClient, ModelTargetIdentity } from "../src/model/client.js";
import type { SessionEntry } from "../src/ant/session-types.js";
import type { SessionModelRecord } from "../src/context/session-model-selection-schema.js";
import { SessionModelSelections } from "../src/ant/session-model-selection.js";

const io = vi.hoisted(() => {
  const calls: string[] = [];
  const deny = (): never => {
    throw new Error("External IO forbidden in target RAM test");
  };
  const block = (source: Record<string, unknown>, label: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function"
          ? () => {
              calls.push(`${label}.${key}`);
              return deny();
            }
          : value,
      ]),
    );
  return { calls, deny, block };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FilePromises>();
  return { ...io.block(actual, "fs/promises"), default: io.block(actual, "fs/promises") };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof FileSystem>(),
    blocked = io.block(actual, "fs");
  Object.assign(blocked.realpath as object, { native: io.deny });
  blocked.promises = io.block(actual.promises, "fs/promises");
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  return { ...io.block(actual, "child"), default: io.block(actual, "child") };
});
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return { ...io.block(actual, "net"), default: io.block(actual, "net") };
});
vi.mock("node:http", async (original) => {
  const actual = await original<typeof Http>();
  return { ...io.block(actual, "http"), default: io.block(actual, "http") };
});
vi.mock("node:https", async (original) => {
  const actual = await original<typeof Https>();
  return { ...io.block(actual, "https"), default: io.block(actual, "https") };
});
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));

const jobs: { original: Promise<unknown>; settled: boolean; failure?: { reason: unknown } }[] = [];
const expected = new Map<Promise<unknown>, unknown>();
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const row: (typeof jobs)[number] = { original, settled: false };
  jobs.push(row);
  void original.then(
    () => {
      row.settled = true;
    },
    (reason: unknown) => {
      row.settled = true;
      row.failure = { reason };
    },
  );
  return original;
}
function expectedRejection(original: Promise<unknown>): void {
  const failure = jobs.find((job) => job.original === original)?.failure;
  if (failure === undefined) throw new Error("Original target rejection was not observed");
  expected.set(original, failure.reason);
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  const unknown = jobs.filter(
    (job) =>
      !job.settled ||
      (job.failure !== undefined &&
        (!expected.has(job.original) || expected.get(job.original) !== job.failure.reason)),
  );
  if (
    unknown.length ||
    expected.size !== jobs.filter((job) => job.failure !== undefined).length ||
    io.calls.length
  ) {
    retained = new AggregateError(
      unknown.map((job) => job.failure?.reason ?? job.original),
      "Original target RAM work retained",
      { cause: { jobs, expected, denied: io.calls } },
    );
    throw retained;
  }
  jobs.length = 0;
  expected.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const target = (alias: string, hash = "a"): ModelTargetIdentity => ({
  version: 1,
  configSource: "/RAM/config.toml",
  alias,
  provider: "ram",
  model: alias,
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  capabilities: [],
  contextWindow: 128000,
  contextBudget: { source: "configured", serviceVerified: false },
  fingerprint: hash.repeat(64),
});
function applied(
  chosen: ModelTargetIdentity,
  selectionId = "confirmed-a",
): Extract<SessionModelRecord, { phase: "applied" }> {
  return {
    role: "system",
    name: "codant_session_model",
    version: 1,
    sessionId: "session-a",
    selectionId,
    previousSelectionId: null,
    phase: "applied",
    ts: 1,
    choice: { kind: "alias", alias: chosen.alias, sourceIdentity: chosen },
  };
}
function fixture() {
  const project = vi.spyOn(ModelConfig, "loadProjectConfig").mockResolvedValue({});
  const entry = {
    session: { id: "session-a", workspaceRoot: "/RAM/project", history: [] },
    historyWriter: { append: io.deny },
  } as unknown as SessionEntry;
  const entries = new Map([[entry.session.id, entry]]);
  const readTarget = vi
    .fn<ModelClient["readTarget"]>()
    .mockImplementation((alias) => Promise.resolve(target(alias ?? "global-default")));
  const bind = vi.fn<ModelClient["bind"]>(io.deny);
  const controller = new SessionModelSelections({
    signal: new AbortController().signal,
    entries,
    exits: new Map(),
    operations: { admit: io.deny, notify: io.deny } as unknown as ConstructorParameters<
      typeof SessionModelSelections
    >[0]["operations"],
    admission: { admit: io.deny, assertReady: io.deny } as unknown as ConstructorParameters<
      typeof SessionModelSelections
    >[0]["admission"],
    modelClient: { readTarget, bind } as unknown as ModelClient,
    assertSettled: io.deny,
    validate: io.deny,
  });
  return { entry, entries, project, readTarget, bind, controller };
}
function gate<T>() {
  let release!: (value: T) => void;
  const original = own(
    new Promise<T>((done) => {
      release = done;
    }),
  );
  return { original, release };
}

it("reads an explicit candidate separately from the confirmed session target without binding or changing the selection", async () => {
  const f = fixture(),
    confirmed = applied(target("session-model"));
  f.entry.modelSelection = { requests: new Map(), current: confirmed };
  const candidate = await own(f.controller.target("session-a", "candidate"));
  expect(candidate).toEqual({
    sessionId: "session-a",
    target: target("candidate"),
    source: "configured",
  });
  const current = await own(f.controller.target("session-a"));
  expect(current).toEqual({
    sessionId: "session-a",
    target: target("session-model"),
    source: "session",
  });
  expect(f.entry.modelSelection.current).toBe(confirmed);
  expect(f.readTarget.mock.calls).toEqual([["candidate"], ["session-model"]]);
  expect(f.project).not.toHaveBeenCalled();
  expect(f.bind).not.toHaveBeenCalled();
});

it.each(["project", "global"] as const)(
  "reports %s inheritance from the real worker mapping instead of assuming the global default",
  async (source) => {
    const f = fixture();
    f.project.mockResolvedValue(
      source === "project" ? { castes: { worker: "project-worker" } } : {},
    );
    const result = await own(f.controller.target("session-a"));
    expect(result).toEqual({
      sessionId: "session-a",
      source,
      target: target(source === "project" ? "project-worker" : "global-default"),
    });
    expect(f.project).toHaveBeenCalledOnce();
    expect(f.project.mock.calls[0]?.[0].replaceAll("\\", "/")).toBe("/RAM/project/codant.toml");
    expect(f.readTarget).toHaveBeenCalledWith(source === "project" ? "project-worker" : undefined);
    expect(f.entry.modelSelection).toBeUndefined();
    expect(f.bind).not.toHaveBeenCalled();
  },
);

it("rejects a changed confirmed destination while allowing an explicit refreshed candidate", async () => {
  const f = fixture(),
    confirmed = applied(target("session-model"));
  f.entry.modelSelection = { requests: new Map(), current: confirmed };
  f.readTarget.mockResolvedValue(target("session-model", "b"));
  const running = own(f.controller.target("session-a"));
  await expect(running).rejects.toBeInstanceOf(ModelTargetChangedError);
  expect(f.entry.modelSelection.current).toBe(confirmed);
  expect(await own(f.controller.target("session-a", "session-model"))).toEqual({
    sessionId: "session-a",
    target: target("session-model", "b"),
    source: "configured",
  });
  expect(f.bind).not.toHaveBeenCalled();
  expectedRejection(running);
});

it.each(["entry", "current"] as const)(
  "rejects a late target after the original %s changes during its await",
  async (changed) => {
    const f = fixture(),
      waiting = gate<ModelTargetIdentity>(),
      confirmed = applied(target("session-model"));
    f.entry.modelSelection = { requests: new Map(), current: confirmed };
    f.readTarget.mockReturnValue(waiting.original);
    const running = own(f.controller.target("session-a"));
    expect(f.readTarget).toHaveBeenCalledOnce();
    if (changed === "entry") f.entries.set("session-a", { ...f.entry });
    else
      f.entry.modelSelection = {
        requests: new Map(),
        current: applied(target("new-model"), "new-id"),
      };
    waiting.release(target("session-model"));
    await expect(running).rejects.toThrow(changed === "entry" ? "会话不存在" : "模型选择已变化");
    expect(f.readTarget).toHaveBeenCalledOnce();
    expect(f.bind).not.toHaveBeenCalled();
    expectedRejection(running);
  },
);
