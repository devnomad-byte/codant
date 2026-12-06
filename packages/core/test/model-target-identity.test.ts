import { mkdtemp, writeFile } from "node:fs/promises";
import type * as Files from "node:fs/promises";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelClient, ModelTargetChangedError } from "../src/model/client.js";
import { CredentialManager } from "../src/model/credential-manager.js";

const io = vi.hoisted(() => ({
  configs: new Set<string>(),
  reads: [] as string[],
  afterRead: undefined as (() => Promise<void>) | undefined,
  failures: [] as unknown[],
  deny: vi.fn((): never => {
    const reason = new Error("External model-target fixture IO forbidden");
    io.failures.push(reason);
    throw reason;
  }),
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof Files>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      if (typeof args[0] !== "string" || !io.configs.has(args[0])) return io.deny();
      io.reads.push(args[0]);
      return actual.readFile(...args).then(async (bytes) => {
        const action = io.afterRead;
        io.afterRead = undefined;
        await action?.();
        return bytes;
      });
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: io.deny,
  spawnSync: io.deny,
  exec: io.deny,
  execSync: io.deny,
  execFile: io.deny,
  execFileSync: io.deny,
  fork: io.deny,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: io.deny,
  connect: io.deny,
  createServer: io.deny,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));

const keyName = "CODANT_SESSION_MODEL_TARGET_KEY";
const firstKey = "RAM-target-first-credential",
  secondKey = "RAM-target-second-credential";
const text = [
  'default_model = "a"',
  "[providers.fixture]",
  'type = "openai-chat-completions"',
  'base_url = "https://fixture.invalid/v1"',
  'api_key_env = "' + keyName + '"',
  "[providers.other]",
  'type = "openai-responses"',
  'base_url = "https://other.invalid/v1"',
  'auth = "none"',
  "[models.a]",
  'provider = "fixture"',
  'model = "model-a"',
  "context_window = 16384",
  "max_output_tokens = 1024",
  'capabilities = ["streaming", "tool_use"]',
  "[models.b]",
  'provider = "fixture"',
  'model = "model-b"',
  "",
].join("\n");
type Work = { original: Promise<unknown>; settled: boolean; rejected: boolean; reason: unknown };
const work: Work[] = [],
  clients: ModelClient[] = [],
  roots: string[] = [];
const expected = new Map<Promise<unknown>, unknown>();
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const record = { original, settled: false, rejected: false, reason: undefined as unknown };
  work.push(record);
  void original.then(
    () => {
      record.settled = true;
    },
    (reason: unknown) => {
      record.settled = true;
      record.rejected = true;
      record.reason = reason;
    },
  );
  return original;
}
async function changed(original: Promise<unknown>): Promise<void> {
  let reason: unknown;
  try {
    await original;
  } catch (cause) {
    reason = cause;
  }
  expect(reason).toBeInstanceOf(ModelTargetChangedError);
  if (!(reason instanceof ModelTargetChangedError))
    throw new Error("Original target error missing");
  expect(reason.code).toBe("MODEL_TARGET_CHANGED");
  expect(reason.message).toBe("模型目标或配置来源已变化；请重新核实并选择，未绑定新模型。");
  expect(reason.cause).toBeUndefined();
  for (const secret of [firstKey, secondKey]) expect(reason.stack).not.toContain(secret);
  expected.set(original, reason);
}
async function fixture() {
  const root = await own(
    mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "model-target-")),
  );
  roots.push(root);
  const configFile = join(root, "config.toml"),
    authFile = join(root, "auth.toml");
  for (const key of ["TEMP", "TMP", "CODANT_DATA_DIR"]) vi.stubEnv(key, root);
  vi.stubEnv("CODANT_CONFIG_FILE", configFile);
  vi.stubEnv("CODANT_AUTH_FILE", authFile);
  io.configs.add(configFile);
  await own(writeFile(configFile, text, { flag: "wx" }));
  const client = new ModelClient({ configFile, authFile, fetchImpl: io.deny });
  clients.push(client);
  return { root, configFile, authFile, client };
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubEnv(keyName, firstKey);
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures = [...io.failures];
  for (const record of work) {
    if (!record.settled)
      failures.push(new Error("Original model-target work pending", { cause: record }));
    else if (
      record.rejected &&
      (!expected.has(record.original) || expected.get(record.original) !== record.reason)
    )
      failures.push(record.reason);
  }
  if (failures.length === 0) {
    const drains = clients.map((client) => own(client.drain()));
    const results = await Promise.allSettled(drains);
    for (const result of results) if (result.status === "rejected") failures.push(result.reason);
    for (const client of clients) {
      if (client.hasActiveWork || client.capacitySnapshot().status !== "closed")
        failures.push(
          new Error("Original model-target client close unconfirmed", { cause: client }),
        );
    }
  }
  if (failures.length) {
    retained = new AggregateError(failures, "Original model-target graph retained", {
      cause: { work, clients, roots, expected },
    });
    throw retained;
  }
  // Only confirmed originals are released; new fixture files remain for source/result evidence.
  work.length = 0;
  clients.length = 0;
  roots.length = 0;
  expected.clear();
  io.configs.clear();
  io.reads.length = 0;
  io.afterRead = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("S1a exact model target binding", () => {
  it("uses one original config snapshot for target verification and the resulting binding", async () => {
    const { client, configFile } = await fixture();
    const credentials = vi.spyOn(CredentialManager.prototype, "resolve");
    const target = await own(client.readTarget("a"));
    expect(credentials).not.toHaveBeenCalled();
    expect(target).toEqual({
      version: 1,
      configSource: configFile,
      alias: "a",
      provider: "fixture",
      model: "model-a",
      wire: "openai-chat-completions",
      baseUrl: "https://fixture.invalid/v1",
      capabilities: ["streaming", "tool_use"],
      contextWindow: 16384,
      maxOutputTokens: 1024,
      contextBudget: { source: "configured", serviceVerified: false },
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(target.capabilities)).toBe(true);
    io.reads.length = 0;
    // The disk changes after this actual read: a second config precheck/bind would see model-changed.
    io.afterRead = () =>
      own(writeFile(configFile, text.replace('model = "model-a"', 'model = "model-changed"')));
    const bound = await own(
      client.bind("a", undefined, { purpose: "conversation" }, undefined, target),
    );
    expect(io.reads).toEqual([configFile]);
    expect(credentials).toHaveBeenCalledTimes(1);
    expect(bound.model).toBe("model-a");
    expect(bound.baseUrl).toBe(target.baseUrl);
    expect(bound.apiKey).toBe(firstKey);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(io.deny).not.toHaveBeenCalled();
  });

  it("rejects changed target or source identity before credentials and without dispatch", async () => {
    const { client, configFile, root, authFile } = await fixture();
    const target = await own(client.readTarget("a"));
    const credentials = vi.spyOn(CredentialManager.prototype, "resolve");
    for (const [from, to] of [
      ['provider = "fixture"', 'provider = "other"'],
      ["https://fixture.invalid/v1", "https://changed.invalid/v1"],
      ['model = "model-a"', 'model = "changed"'],
      ['type = "openai-chat-completions"', 'type = "openai-responses"'],
      ['["streaming", "tool_use"]', '["streaming", "tool_use", "vision"]'],
      ["context_window = 16384", "context_window = 8192"],
      ["max_output_tokens = 1024", "max_output_tokens = 512"],
      ['api_key_env = "' + keyName + '"', 'api_key_env = "OTHER_CREDENTIAL_REFERENCE"'],
    ] as const) {
      await own(writeFile(configFile, text.replace(from, to)));
      io.reads.length = 0;
      await changed(own(client.bind("a", undefined, undefined, undefined, target)));
      expect(io.reads).toEqual([configFile]);
      expect(credentials).not.toHaveBeenCalled();
    }
    const otherConfig = join(root, "other-config.toml");
    io.configs.add(otherConfig);
    await own(writeFile(otherConfig, text, { flag: "wx" }));
    const other = new ModelClient({ configFile: otherConfig, authFile, fetchImpl: io.deny });
    clients.push(other);
    await changed(own(other.bind("a", undefined, undefined, undefined, target)));
    expect(credentials).not.toHaveBeenCalled();
    expect(io.deny).not.toHaveBeenCalled();
  });

  it("hot-reads credentials while selection metadata remains secret-free and fixed bindings remain fixed", async () => {
    const { client } = await fixture();
    const target = await own(client.readTarget("a"));
    const first = await own(client.bind("a", undefined, undefined, undefined, target));
    const originalCapacity = client.capacityFor(first);
    vi.stubEnv(keyName, secondKey);
    const latestTarget = await own(client.readTarget("a"));
    expect(latestTarget).toEqual(target);
    const second = await own(client.bind("a", undefined, undefined, undefined, target));
    expect(first.apiKey).toBe(firstKey);
    expect(second.apiKey).toBe(secondKey);
    const scoped = client.scopeBound(first);
    expect(scoped.apiKey).toBe(firstKey);
    expect(scoped.alias).toBe(first.alias);
    expect(client.capacityFor(scoped).binding).toBe(originalCapacity.binding);
    for (const secret of [firstKey, secondKey])
      expect(JSON.stringify(target)).not.toContain(secret);
    expect(Object.hasOwn(target, "apiKey")).toBe(false);
    expect(io.deny).not.toHaveBeenCalled();
  });

  it("preserves legacy three-argument calls and does not pin unrelated defaults or models", async () => {
    const { client, configFile } = await fixture();
    const target = await own(client.readTarget("a"));
    await own(
      writeFile(
        configFile,
        text
          .replace('default_model = "a"', 'default_model = "b"')
          .replace('model = "model-b"', 'model = "other-model-b"'),
      ),
    );
    expect(await own(client.readTarget("a"))).toEqual(target);
    const selected = await own(
      client.bind("a", undefined, { purpose: "conversation" }, undefined, target),
    );
    expect(selected.model).toBe("model-a");
    const legacy = await own(client.bind(undefined, undefined, { purpose: "conversation" }));
    expect(legacy.alias).toBe("b");
    expect(legacy.model).toBe("other-model-b");
    expect(legacy.apiKey).toBe(firstKey);
    expect(io.deny).not.toHaveBeenCalled();
  });
});
