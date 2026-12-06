import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type * as Files from "node:fs/promises";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stringify } from "smol-toml";
import { parseUserConfig } from "../src/model/config.js";
import type { UserConfig } from "../src/model/config.js";
import { ModelSetupCommitter } from "../src/model/setup-commit.js";
import type { TestedModelSetupCandidate } from "../src/model/setup-commit.js";
import type { CredentialMutationResult } from "../src/model/credential-types.js";

const io = vi.hoisted(() => ({
  root: undefined as string | undefined,
  fault: undefined as "write" | "rename" | undefined,
  reason: new Error("Fixture publication outcome unavailable"),
  failures: [] as unknown[],
  jobs: [] as { original: Promise<unknown>; done: boolean; reason?: unknown }[],
  deny: (): never => {
    const error = new Error("External setup commit IO forbidden");
    io.failures.push(error);
    throw error;
  },
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof Files>();
  function observe<T>(promise: Promise<T>): Promise<T> {
    const job: { original: Promise<T>; done: boolean; reason?: unknown } = {
      original: promise,
      done: false,
    };
    io.jobs.push(job);
    void promise.then(
      () => {
        job.done = true;
      },
      (reason: unknown) => {
        job.done = true;
        job.reason = reason;
      },
    );
    return promise;
  }
  function check(path: unknown): void {
    if (typeof path !== "string" || io.root === undefined) return io.deny();
    const part = relative(io.root, resolve(path));
    if (isAbsolute(part) || part === ".." || part.startsWith(".." + sep)) io.deny();
  }
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      check(args[0]);
      return observe(actual.readFile(...args));
    },
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      check(args[0]);
      return observe(
        io.fault === "write" && String(args[0]).endsWith(".tmp")
          ? Promise.reject(io.reason)
          : actual.writeFile(...args),
      );
    },
    mkdir: (...args: Parameters<typeof actual.mkdir>) => {
      check(args[0]);
      return observe(actual.mkdir(...args));
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      check(args[0]);
      check(args[1]);
      const original = observe(actual.rename(...args));
      return io.fault === "rename"
        ? observe(
            original.then(() => {
              throw io.reason;
            }),
          )
        : original;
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
  connect: io.deny,
  createConnection: io.deny,
  createServer: io.deny,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));

let fixture: Awaited<ReturnType<typeof create>> | undefined;
let retained: unknown;
const baseline: UserConfig = {
  default_model: "old",
  providers: {
    old: { type: "openai-chat-completions", base_url: "https://old.invalid/v1", auth: "none" },
  },
  models: {
    old: { provider: "old", model: "old-model", capabilities: ["vision"], max_output_tokens: 42 },
  },
  memory: { extract_model: "old" },
};
const completed = (provider: string): CredentialMutationResult => ({
  provider,
  operation: "login",
  storage: "auth-file",
  status: "completed",
  phase: "complete",
  backendOutcome: "unmodified",
  referenceCommitted: true,
  envOverrides: false,
});
async function create() {
  const parent = resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir());
  const root = await mkdtemp(join(parent, "model-setup-commit-"));
  io.root = root;
  const configSource = join(root, "config.toml"),
    text = stringify(baseline);
  await writeFile(configSource, text);
  const host = {
    configSource,
    loginCredential: vi.fn(async (provider: string) => completed(provider)),
    readCredentialMetadata: vi.fn(async () => ({
      source: "missing" as const,
      verification: "configured-unverified" as const,
      envNames: [],
    })),
  };
  const candidate: TestedModelSetupCandidate = {
    configSource,
    expectedConfigText: text,
    provider: "setup-new",
    alias: "new-model",
    providerConfig: {
      type: "openai-chat-completions",
      base_url: "https://new.invalid/v1",
      auth: "credential",
    },
    model: {
      provider: "setup-new",
      model: "checked-model",
      capabilities: ["streaming", "tool_use", "json_output"],
    },
    credential: { kind: "new", secret: "public-fixture-not-a-key", storage: "auth-file" },
  };
  const committer = new ModelSetupCommitter(host);
  const created = {
    parent,
    root,
    configSource,
    text,
    candidate,
    host,
    committer,
    checked: false,
    keep: false,
  };
  fixture = created;
  return created;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  io.fault = undefined;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(async () => {
  const current = fixture;
  if (
    current === undefined ||
    !current.checked ||
    io.failures.length ||
    io.jobs.some((job) => !job.done || (job.reason !== undefined && job.reason !== io.reason))
  ) {
    retained = { fixture: current, jobs: io.jobs, failures: io.failures };
    throw new Error("Original setup commit graph retained", { cause: retained });
  }
  if (current.keep) {
    retained = { fixture: current, jobs: io.jobs };
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    return;
  } else {
    await current.committer.drain();
    const canonical = await realpath(current.root),
      part = relative(await realpath(current.parent), canonical);
    if (!part.startsWith("model-setup-commit-") || part.includes(sep) || isAbsolute(part))
      throw new Error("Fixture deletion boundary mismatch");
    await rm(canonical, { recursive: true });
  }
  fixture = undefined;
  io.root = undefined;
  io.jobs.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("publishes only after new-only credential confirmation and reuses the original commit Promise", async () => {
  const f = await create(),
    request = { commitId: "commit-new", candidate: f.candidate, makeDefault: true };
  const original = f.committer.commit(request);
  expect(f.committer.commit(request)).toBe(original);
  expect(f.committer.query(request.commitId)).toBe(original);
  const result = await original;
  expect(result).toMatchObject({
    status: "committed",
    configPublished: true,
    orphanCredential: false,
  });
  expect(f.host.loginCredential).toHaveBeenCalledExactlyOnceWith(
    "setup-new",
    "public-fixture-not-a-key",
    "auth-file",
    { requireMissing: true },
  );
  const raw = parseUserConfig(await readFile(f.configSource, "utf8"), f.configSource);
  expect(raw.providers?.old).toEqual(baseline.providers?.old);
  expect(raw.models?.old).toEqual(baseline.models?.old);
  expect(raw.memory).toEqual(baseline.memory);
  expect(raw.default_model).toBe("new-model");
  expect(raw.providers?.["setup-new"]?.api_key_env).toBeUndefined();
  expect(await readFile(f.configSource, "utf8")).not.toContain("public-fixture-not-a-key");
  await expect(
    f.committer.commit({ ...request, candidate: structuredClone(f.candidate) }),
  ).rejects.toThrow("已变化");
  f.checked = true;
});

it("appends a tested model to the unchanged original connection without replacing credentials or default", async () => {
  const f = await create();
  const providerConfig = baseline.providers?.old;
  if (providerConfig === undefined) throw new Error("Original fixture connection missing");
  const candidate: TestedModelSetupCandidate = {
    ...f.candidate,
    provider: "old",
    providerConfig,
    model: { provider: "old", model: "second-checked-model" },
    credential: { kind: "configured" },
  };
  const result = await f.committer.commit({ commitId: "append", candidate, makeDefault: false });
  expect(result.status).toBe("committed");
  expect(f.host.loginCredential).not.toHaveBeenCalled();
  expect(f.host.readCredentialMetadata).not.toHaveBeenCalled();
  const raw = parseUserConfig(await readFile(f.configSource, "utf8"), f.configSource);
  expect(raw.default_model).toBe("old");
  expect(raw.providers).toEqual(baseline.providers);
  expect(raw.models?.old).toEqual(baseline.models?.old);
  expect(raw.models?.["new-model"]).toEqual(candidate.model);
  f.checked = true;
});

it.each(["conflict", "cancel", "write"] as const)(
  "retains the old config and isolated new credential on prepublication %s",
  async (failure) => {
    const f = await create(),
      cancel = new AbortController();
    const changed = f.text + "\n# concurrent external edit\n";
    f.host.loginCredential.mockImplementationOnce(async (provider) => {
      if (failure === "conflict") await writeFile(f.configSource, changed);
      if (failure === "cancel") cancel.abort();
      if (failure === "write") io.fault = "write";
      return completed(provider);
    });
    const original = f.committer.commit({
      commitId: "before-rename",
      candidate: f.candidate,
      makeDefault: false,
      signal: cancel.signal,
    });
    const result = await original;
    expect(result).toMatchObject({
      status: "failed",
      configPublished: false,
      orphanCredential: true,
    });
    expect(await readFile(f.configSource, "utf8")).toBe(failure === "conflict" ? changed : f.text);
    expect(f.host.loginCredential).toHaveBeenCalledOnce();
    expect(f.committer.query("before-rename")).toBe(original);
    if (failure === "conflict")
      expect((await readdir(f.root)).some((name) => name.endsWith(".tmp"))).toBe(true);
    f.checked = true;
  },
);

it("retains the original unknown rename and root, blocks later commits, and never repeats credentials or publication", async () => {
  const f = await create();
  io.fault = "rename";
  const request = { commitId: "lost-confirmation", candidate: f.candidate, makeDefault: false };
  const original = f.committer.commit(request),
    result = await original;
  expect(result).toMatchObject({
    status: "unknown",
    configPublished: "unknown",
    orphanCredential: "unknown",
  });
  expect(f.committer.query(request.commitId)).toBe(original);
  expect(f.committer.commit(request)).toBe(original);
  await expect(f.committer.commit({ ...request, commitId: "must-not-replay" })).rejects.toThrow();
  expect(f.committer.hasActiveWork).toBe(true);
  expect(f.host.loginCredential).toHaveBeenCalledOnce();
  expect(
    parseUserConfig(await readFile(f.configSource, "utf8"), f.configSource).models?.["new-model"],
  ).toEqual(f.candidate.model);
  await expect(f.committer.drain()).rejects.toThrow("原保存结果未确认");
  f.keep = true;
  f.checked = true;
});
