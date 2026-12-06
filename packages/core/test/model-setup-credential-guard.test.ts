import type * as Storage from "../src/model/auth-storage.js";
import type * as Files from "node:fs/promises";
import type * as Net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CredentialManager } from "../src/model/credential-manager.js";

const ram = vi.hoisted(() => {
  const jobs: { original: Promise<unknown>; done: boolean; reason?: unknown }[] = [];
  function observed<T>(original: Promise<T>): Promise<T> {
    const job: { original: Promise<T>; done: boolean; reason?: unknown } = {
      original,
      done: false,
    };
    jobs.push(job);
    void original.then(
      () => {
        job.done = true;
      },
      (reason: unknown) => {
        job.done = true;
        job.reason = reason;
      },
    );
    return original;
  }
  return {
    jobs,
    observed,
    record: {} as Record<string, unknown>,
    events: [] as string[],
    retained: undefined as unknown,
    deny: vi.fn((): never => {
      throw new Error("External credential guard IO forbidden");
    }),
    save: vi.fn(() => observed(Promise.resolve())),
    publish: vi.fn(() => observed(Promise.resolve())),
    finish: vi.fn(() => {
      ram.events.push("finish");
      return observed(Promise.resolve());
    }),
  };
});
vi.mock("../src/model/keyring.js", () => ({
  KeyringRuntime: class {
    readonly backend = { save: ram.save, load: ram.deny, delete: ram.deny };
    readonly hasActiveWork = false;
    drain() {
      return ram.observed(Promise.resolve());
    }
  },
}));
vi.mock("../src/model/auth-storage.js", async (original) => ({
  ...(await original<typeof Storage>()),
  AuthWriterGuard: {
    acquire() {
      ram.events.push("guard");
      return ram.observed(Promise.resolve({ originalHandle: undefined, finish: ram.finish }));
    },
  },
  readAuthSnapshot: () => {
    ram.events.push("read");
    return ram.observed(
      Promise.resolve({
        path: "/RAM/auth.toml",
        parent: undefined,
        identity: undefined,
        handle: undefined,
        bytes: Buffer.from("fixture"),
        record: ram.record,
      }),
    );
  },
  releaseAuthSnapshot: () => {
    ram.events.push("release");
    return ram.observed(Promise.resolve());
  },
  publishAuthSnapshot: ram.publish,
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof Files>();
  return Object.fromEntries(
    Object.entries(actual).map(([key, value]) => [
      key,
      typeof value === "function" ? ram.deny : value,
    ]),
  );
});
vi.mock("node:child_process", () => ({
  spawn: ram.deny,
  spawnSync: ram.deny,
  exec: ram.deny,
  execSync: ram.deny,
  execFile: ram.deny,
  execFileSync: ram.deny,
  fork: ram.deny,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: ram.deny,
  connect: ram.deny,
  createServer: ram.deny,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: ram.deny }));
beforeEach(() => {
  if (ram.retained !== undefined) throw ram.retained;
  vi.stubGlobal("fetch", ram.deny);
});
afterEach(() => {
  if (ram.jobs.some((job) => !job.done || job.reason !== undefined) || ram.deny.mock.calls.length) {
    ram.retained = { jobs: ram.jobs, record: ram.record };
    throw new Error("Original credential guard graph retained", { cause: ram.retained });
  }
  ram.jobs.length = 0;
  ram.events.length = 0;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
it.each([{ keyring: true }, { custom_note: "unknown but existing original section" }])(
  "rejects an existing original section under the writer guard before any backend or publication: %j",
  async (section) => {
    ram.record = { "setup-new": section };
    const manager = new CredentialManager({ authFile: "/RAM/auth.toml" });
    const original = ram.observed(
      manager.login("setup-new", "public-dummy", "keyring", { requireMissing: true }),
    );
    const result = await original;
    expect(result).toMatchObject({
      status: "failed",
      backendOutcome: "unmodified",
      referenceCommitted: false,
    });
    expect(ram.events).toEqual(["guard", "read", "release", "finish"]);
    expect(ram.save).not.toHaveBeenCalled();
    expect(ram.publish).not.toHaveBeenCalled();
    expect(ram.record["setup-new"]).toBe(section);
    await ram.observed(manager.drain());
    expect(manager.hasActiveWork).toBe(false);
  },
);
