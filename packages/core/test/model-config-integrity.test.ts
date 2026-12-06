import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ConfigError,
  ModelClient,
  ModelSetupCommitter,
  configureModelVision,
  discoverIntoConfig,
  discoverModelIds,
  loadProjectConfig,
  loadUserConfig,
  setDefaultModel,
} from "../src/model/index.js";
import type { WireType } from "../src/model/types.js";
import type { ProviderTable } from "../src/model/config.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";

const race = vi.hoisted(() => {
  const unexpected: Error[] = [];
  return {
    onTempWrite: undefined as (() => Promise<void>) | undefined,
    onRename: undefined as (() => Promise<void>) | undefined,
    unexpected,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in config integrity fixture");
      unexpected.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args);
      if (typeof args[0] === "string" && /\.config\.toml\..*\.tmp$/.test(args[0])) {
        await race.onTempWrite?.();
      }
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      await fs.rename(...args);
      await race.onRename?.();
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: race.deny,
  spawnSync: race.deny,
  exec: race.deny,
  execSync: race.deny,
  execFile: race.deny,
  execFileSync: race.deny,
  fork: race.deny,
}));
const clients = new Set<ModelClient>(),
  owners = new Set<ModelCapacityOwner>();
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(clients.size + owners.size).toBe(0);
  vi.stubGlobal("fetch", race.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const originals = [...clients, ...owners];
  const failures: unknown[] = [];
  for (const original of originals) {
    try {
      original.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const result of await Promise.allSettled(originals.map((original) => original.drain())))
    if (result.status === "rejected") failures.push(result.reason);
  for (const original of originals) {
    try {
      expect(original.hasActiveWork).toBe(false);
      expect(
        original instanceof ModelClient
          ? original.capacitySnapshot().status
          : original.snapshot().status,
      ).toBe("closed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...race.unexpected);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original config fixture owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  clients.clear();
  owners.clear();
  race.onTempWrite = undefined;
  race.onRename = undefined;
  race.unexpected.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const localProvider =
  '[providers.fixture]\ntype = "openai-chat-completions"\nbase_url = "http://127.0.0.1:11434/v1"\nauth = "none"\n';
const model = '[models.current]\nprovider = "fixture"\nmodel = "current"\n';
async function fixture(text = localProvider): Promise<{
  config: string;
  auth: string;
  capacityResolver: (provider: string, snapshot: ProviderTable) => Promise<ModelCapacityReference>;
}> {
  const root = await mkdtemp(join(tmpdir(), "codant-config-integrity-"));
  const config = join(root, "config.toml");
  const auth = join(root, "auth.toml");
  await mkdir(join(root, "data"));
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubEnv("CODANT_AUTH_FILE", auth);
  await writeFile(config, text);
  await writeFile(auth, "", { mode: 0o600 });
  const owner = new ModelCapacityOwner();
  owners.add(owner);
  return {
    config,
    auth,
    // Lazy: intentionally invalid configuration fixtures must still reach their original assertion.
    capacityResolver: async (provider, snapshot) => {
      expect(provider).toBe("fixture");
      owner.apply(1, resolveCapacityConfig(undefined, { [provider]: snapshot }, {}));
      return {
        owner,
        binding: owner.bind({ kind: "provider", name: provider }),
        configRevision: 1,
        context: { purpose: "discovery" },
      };
    },
  };
}

describe("configuration integrity", () => {
  it("changes the default while retaining comments, line endings and unrelated TOML values", async () => {
    const source =
      '# user header\r\ndefault_model = "a" # keep default\r\n' +
      '[providers.fixture]\r\ntype = "openai-chat-completions"\r\nbase_url = "http://127.0.0.1:11434/v1"\r\nauth = "none"\r\n' +
      '[models.a]\r\nprovider = "fixture"\r\nmodel = "a"\r\n' +
      '[models.b]\r\nprovider = "fixture"\r\nmodel = "b"\r\n' +
      "[scheduler]\r\nenabled = false # keep scheduling note\r\n" +
      '[hooks]\r\nnote = """inside # a string\r\n[not-a-table]\r\n"""\r\n' +
      "date = 1979-05-27T07:32:00.123456+02:00 # keep precise date\r\nfloat = 1.0\r\nnegative = -0.0\r\n";
    const paths = await fixture(source);
    await setDefaultModel("b", paths.config);
    const saved = await readFile(paths.config, "utf8");
    expect(saved).toContain('# user header\r\ndefault_model = "b" # keep default');
    expect(saved).toContain("enabled = false # keep scheduling note");
    expect(saved).toContain('note = """inside # a string\r\n[not-a-table]\r\n"""');
    expect(saved).toContain("date = 1979-05-27T07:32:00.123456+02:00 # keep precise date");
    expect(saved).toContain("float = 1.0\r\nnegative = -0.0");
    expect(saved).not.toContain("max_parallel_ants");
    expect(saved).not.toMatch(/(?<!\r)\n/);
    expect((await loadUserConfig(paths.config)).defaultModel).toBe("b");
  });

  it("adds discovered models to inline TOML without discarding existing comments", async () => {
    const source =
      '# user inline config\nmodels = { current = { provider = "fixture", model = "manual" } } # keep model\n' +
      localProvider;
    const paths = await fixture(source);
    const client = new ModelClient({
      configFile: paths.config,
      authFile: paths.auth,
      fetchImpl: async () => Response.json({ data: [{ id: "new-model" }] }),
    });
    clients.add(client);
    expect((await client.discover({ provider: "fixture" }))[0]?.status).toBe("discovered");
    const saved = await readFile(paths.config, "utf8");
    expect(saved).toContain("# user inline config");
    expect(saved).toContain("# keep model");
    expect((await loadUserConfig(paths.config)).models["fixture/new-model"]?.model).toBe(
      "new-model",
    );
  });

  it("retains repeated nested hook tables when changing the default model", async () => {
    const source =
      localProvider +
      model +
      '[[hooks.pre_tool_use]]\ncommand = "one"\n[hooks.pre_tool_use.extra]\ntag = "first" # keep first\n' +
      '[[hooks.pre_tool_use.extra.steps]]\nvalue = "a"\n[hooks.pre_tool_use.extra.steps.meta]\nnote = "alpha"\n' +
      '[[hooks.pre_tool_use]]\ncommand = "two"\n[hooks.pre_tool_use.extra]\ntag = "second" # keep second\n' +
      '[[hooks.pre_tool_use.extra.steps]]\nvalue = "b"\n[hooks.pre_tool_use.extra.steps.meta]\nnote = "beta"\n';
    const paths = await fixture(source);
    await setDefaultModel("current", paths.config);
    const saved = await readFile(paths.config, "utf8");
    expect(saved).toContain('tag = "first" # keep first');
    expect(saved).toContain('tag = "second" # keep second');
    expect(saved).toContain('note = "alpha"');
    expect(saved).toContain('note = "beta"');
    expect((await loadUserConfig(paths.config)).defaultModel).toBe("current");
  });

  it("preserves literal __proto__ keys when changing the default model", async () => {
    const source = localProvider + model + '[hooks.event]\n"__proto__" = "keep" # keep key\n';
    const paths = await fixture(source);
    await setDefaultModel("current", paths.config);
    const saved = await readFile(paths.config, "utf8");
    expect(saved).toContain('"__proto__" = "keep" # keep key');
    expect((await loadUserConfig(paths.config)).defaultModel).toBe("current");
  });

  it("does not mistake a hash in a model name for a deleted real comment", async () => {
    const source =
      'default_model = "a"\n' +
      localProvider +
      '[models.a]\nprovider = "fixture"\nmodel = "a"\n' +
      '[models."a# keep"]\nprovider = "fixture"\nmodel = "b"\ncapabilities = [\n  "vision", # keep"\n  "search",\n]\n';
    const paths = await fixture(source);
    await expect(
      configureModelVision("a# keep", false, { configFile: paths.config, makeDefault: true }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(paths.config, "utf8")).toBe(source);
  });

  it("refuses mixed line endings and invalid UTF-8 without changing the original file", async () => {
    const mixed = localProvider + model.replaceAll("\n", "\r\n");
    const paths = await fixture(mixed);
    await expect(setDefaultModel("current", paths.config)).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(paths.config, "utf8")).toBe(mixed);
    const invalid = Buffer.from([0x23, 0x20, 0xff, 0x0a]);
    await writeFile(paths.config, invalid);
    await expect(setDefaultModel("current", paths.config)).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(paths.config)).toEqual(invalid);
  });

  it("checks whether setup can preserve the source before saving a new credential", async () => {
    const mixed = localProvider + model.replaceAll("\n", "\r\n");
    const paths = await fixture(mixed);
    const loginCredential = vi.fn();
    const committer = new ModelSetupCommitter({
      configSource: paths.config,
      loginCredential,
      readCredentialMetadata: vi.fn(async () => ({
        source: "missing" as const,
        verification: "configured-unverified" as const,
        envNames: [],
      })),
    });
    const result = await committer.commit({
      commitId: "preserve-format",
      makeDefault: true,
      candidate: {
        configSource: paths.config,
        expectedConfigText: mixed,
        provider: "new-provider",
        alias: "new-model",
        providerConfig: {
          type: "openai-chat-completions",
          base_url: "https://example.invalid/v1",
          auth: "credential",
        },
        model: { provider: "new-provider", model: "new-model" },
        credential: { kind: "new", secret: "fixture-not-a-secret", storage: "auth-file" },
      },
    });
    expect(result).toMatchObject({
      status: "failed",
      configPublished: false,
      orphanCredential: false,
    });
    expect(loginCredential).not.toHaveBeenCalled();
    expect(await readFile(paths.config, "utf8")).toBe(mixed);
    await committer.drain();
  });

  it("keeps the original comments when setup adds a provider and a model", async () => {
    const source = "# user setup note\n" + localProvider + model;
    const paths = await fixture(source);
    const loginCredential = vi.fn(async (provider: string) => ({
      provider,
      operation: "login" as const,
      storage: "auth-file" as const,
      status: "completed" as const,
      phase: "complete" as const,
      backendOutcome: "unmodified" as const,
      referenceCommitted: true,
      envOverrides: false,
    }));
    const committer = new ModelSetupCommitter({
      configSource: paths.config,
      loginCredential,
      readCredentialMetadata: vi.fn(async () => ({
        source: "missing" as const,
        verification: "configured-unverified" as const,
        envNames: [],
      })),
    });
    const result = await committer.commit({
      commitId: "preserve-setup",
      makeDefault: true,
      candidate: {
        configSource: paths.config,
        expectedConfigText: source,
        provider: "new-provider",
        alias: "new-model",
        providerConfig: {
          type: "openai-chat-completions",
          base_url: "https://example.invalid/v1",
          auth: "credential",
        },
        model: { provider: "new-provider", model: "new-model" },
        credential: { kind: "new", secret: "fixture-not-a-secret", storage: "auth-file" },
      },
    });
    expect(result).toMatchObject({ status: "committed", configPublished: true });
    expect(loginCredential).toHaveBeenCalledOnce();
    const saved = await readFile(paths.config, "utf8");
    expect(saved).toContain("# user setup note");
    expect(saved).not.toContain("fixture-not-a-secret");
    expect((await loadUserConfig(paths.config)).defaultModel).toBe("new-model");
    await committer.drain();
  });

  it("serializes concurrent discovery publications and preserves both providers", async () => {
    const other = localProvider
      .replace("providers.fixture", "providers.other")
      .replace("11434", "11435");
    const paths = await fixture(localProvider + other);
    const firstWriting = Promise.withResolvers<undefined>(),
      releaseFirst = Promise.withResolvers<undefined>();
    const secondRequested = Promise.withResolvers<undefined>();
    let writes = 0;
    race.onTempWrite = async () => {
      writes++;
      if (writes === 1) {
        firstWriting.resolve(undefined);
        await releaseFirst.promise;
      }
    };
    const client = new ModelClient({
      configFile: paths.config,
      authFile: paths.auth,
      fetchImpl: async (url) => {
        if (String(url).includes("11435")) {
          secondRequested.resolve(undefined);
          return Response.json({ data: [{ id: "beta" }] });
        }
        return Response.json({ data: [{ id: "alpha" }] });
      },
    });
    clients.add(client);
    const first = client.discover({ provider: "fixture" });
    await firstWriting.promise;
    const second = client.discover({ provider: "other" });
    await secondRequested.promise;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(writes).toBe(1);
    } finally {
      releaseFirst.resolve(undefined);
    }
    await Promise.all([first, second]);
    const saved = await loadUserConfig(paths.config);
    expect(saved.models["fixture/alpha"]?.model).toBe("alpha");
    expect(saved.models["other/beta"]?.model).toBe("beta");
    expect(saved.defaultModel).toBe("fixture/alpha");
  });

  it("does not issue another publication after a dispatched rename has an unknown result", async () => {
    const paths = await fixture();
    let requests = 0;
    race.onRename = async () => {
      throw new Error("fixture: rename completion unconfirmed");
    };
    const client = new ModelClient({
      configFile: paths.config,
      authFile: paths.auth,
      fetchImpl: async () => Response.json({ data: [{ id: ++requests === 1 ? "alpha" : "beta" }] }),
    });
    clients.add(client);
    const failure: unknown = await client
      .discover({ provider: "fixture" })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ renameDispatched: true });
    expect(client.hasActiveWork).toBe(true);
    race.onRename = undefined;
    await expect(client.discover({ provider: "fixture" })).rejects.toBe(failure);
    expect(requests).toBe(1);
    expect((await loadUserConfig(paths.config)).models["fixture/beta"]).toBeUndefined();
    expect(client.hasActiveWork).toBe(true);
    client.close();
    await expect(client.drain()).rejects.toBe(failure);
    clients.delete(client);
  });

  it("cancels a queued discovery without overtaking the original publication", async () => {
    const other = localProvider
      .replace("providers.fixture", "providers.other")
      .replace("11434", "11435");
    const paths = await fixture(localProvider + other);
    const firstWriting = Promise.withResolvers<undefined>(),
      releaseFirst = Promise.withResolvers<undefined>();
    const secondRequested = Promise.withResolvers<undefined>();
    let writes = 0;
    race.onTempWrite = async () => {
      writes++;
      if (writes === 1) {
        firstWriting.resolve(undefined);
        await releaseFirst.promise;
      }
    };
    const client = new ModelClient({
      configFile: paths.config,
      authFile: paths.auth,
      fetchImpl: async (url) => {
        if (String(url).includes("11435")) {
          secondRequested.resolve(undefined);
          return Response.json({ data: [{ id: "beta" }] });
        }
        return Response.json({ data: [{ id: "alpha" }] });
      },
    });
    clients.add(client);
    const first = client.discover({ provider: "fixture" });
    await firstWriting.promise;
    const controller = new AbortController();
    const second = client.discover({ provider: "other", signal: controller.signal });
    await secondRequested.promise;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      controller.abort();
      await expect(second).rejects.toMatchObject({ reason: "unknown" });
      expect(writes).toBe(1);
      expect(client.hasActiveWork).toBe(true);
    } finally {
      releaseFirst.resolve(undefined);
    }
    await first;
    const saved = await loadUserConfig(paths.config);
    expect(saved.models["fixture/alpha"]?.model).toBe("alpha");
    expect(saved.models["other/beta"]).toBeUndefined();
  });

  it.each([
    "[models.bad",
    '[models.x]\nprovider = "deepseek"\nmodel = "m"\nunexpected = 1\n',
    '[models.x]\nprovider = "not-a-provider"\nmodel = "m"\n',
    'default_model = "absent"\n',
  ])("classifies user configuration failure with the public ConfigError", async (text) => {
    const { config } = await fixture(text);
    await expect(loadUserConfig(config)).rejects.toBeInstanceOf(ConfigError);
  });

  it("does not expose malformed TOML source in an error", async () => {
    const secret = "dummy-sensitive-source";
    const { config } = await fixture(`broken = [${secret}`);
    const error: unknown = await loadUserConfig(config).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ConfigError);
    expect(String(error)).not.toContain(secret);
  });

  it("classifies project denial and accepts an absent user file", async () => {
    const { config } = await fixture('api_key = "dummy"\n');
    await expect(loadProjectConfig(config)).rejects.toBeInstanceOf(ConfigError);
    expect((await loadUserConfig(`${config}.absent`)).models).toEqual({});
  });

  it("merges into the latest config without overwriting manual models, default or hooks", async () => {
    const paths = await fixture();
    const fetchImpl: typeof fetch = async () => {
      await writeFile(
        paths.config,
        'default_model = "fixture/manual"\n' +
          localProvider +
          '[models."fixture/manual"]\nprovider = "fixture"\nmodel = "user-chosen"\n' +
          '[hooks]\nturn_end = ["user-hook"]\n',
      );
      return Response.json({ data: [{ id: "manual" }, { id: "new-model" }] });
    };
    const reports = await discoverIntoConfig({
      configFile: paths.config,
      authFile: paths.auth,
      provider: "fixture",
      fetchImpl,
      capacityResolver: paths.capacityResolver,
    });
    const loaded = await loadUserConfig(paths.config);
    expect(loaded.models["fixture/manual"]?.model).toBe("user-chosen");
    expect(loaded.defaultModel).toBe("fixture/manual");
    expect(loaded.hooks).toEqual({ turn_end: ["user-hook"] });
    expect(reports[0]?.added.map((entry) => entry.alias)).toEqual(["fixture/new-model"]);
  });

  it("discards discovery for a provider changed during the remote request without writing", async () => {
    const paths = await fixture();
    const edited = localProvider.replace("11434", "1234");
    const fetchImpl: typeof fetch = async () => {
      await writeFile(paths.config, edited);
      return Response.json({ data: [{ id: "old-endpoint-model" }] });
    };
    expect(
      await discoverIntoConfig({
        configFile: paths.config,
        authFile: paths.auth,
        provider: "fixture",
        fetchImpl,
        capacityResolver: paths.capacityResolver,
      }),
    ).toEqual([
      {
        provider: "fixture",
        status: "skipped",
        reason: "invalid",
        added: [],
        skippedNonChat: [],
      },
    ]);
    expect(await readFile(paths.config, "utf8")).toBe(edited);
  });

  it("rejects newly malformed config instead of replacing it with the old snapshot", async () => {
    const paths = await fixture();
    const fetchImpl: typeof fetch = async () => {
      await writeFile(paths.config, "[unfinished");
      return Response.json({ data: [{ id: "new-model" }] });
    };
    await expect(
      discoverIntoConfig({
        configFile: paths.config,
        authFile: paths.auth,
        provider: "fixture",
        fetchImpl,
        capacityResolver: paths.capacityResolver,
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(paths.config, "utf8")).toBe("[unfinished");
  });

  it("refuses a late conflicting default write and preserves the external edit", async () => {
    const paths = await fixture(localProvider + model);
    const edited = localProvider + model + "\n# user edit during temp write\n";
    race.onTempWrite = () => writeFile(paths.config, edited);
    await expect(setDefaultModel("current", paths.config)).rejects.toBeInstanceOf(ConfigError);
    expect(await readFile(paths.config, "utf8")).toBe(edited);
  });

  it("auth:none bind and discovery never parse an unrelated malformed credential file", async () => {
    const paths = await fixture(localProvider + model);
    await writeFile(paths.auth, "[invalid", { mode: 0o600 });
    const client = new ModelClient({ configFile: paths.config, authFile: paths.auth });
    clients.add(client);
    expect((await client.bind("current")).apiKey).toBe("");
    await writeFile(paths.config, localProvider);
    let requested = false;
    const fetchImpl: typeof fetch = async (_url, init) => {
      requested = true;
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return Response.json({ data: [{ id: "local-model" }] });
    };
    expect(
      (
        await discoverIntoConfig({
          configFile: paths.config,
          authFile: paths.auth,
          provider: "fixture",
          fetchImpl,
          capacityResolver: paths.capacityResolver,
        })
      )[0]?.added[0]?.alias,
    ).toBe("fixture/local-model");
    expect(requested).toBe(true);
  });

  it("auth:none ignores stale stored keys and unknown capabilities stay unknown", async () => {
    const paths = await fixture(localProvider + model);
    await writeFile(paths.auth, '[fixture]\napi_key = "dummy-stale-key"\n', { mode: 0o600 });
    const client = new ModelClient({ configFile: paths.config, authFile: paths.auth });
    clients.add(client);
    expect((await client.bind("current")).apiKey).toBe("");
    expect((await client.list())[0]?.capabilities).toEqual([]);
  });

  it.each<WireType>(["openai-chat-completions", "anthropic-messages", "openai-responses"])(
    "%s discovery and completion omit auth headers for auth:none",
    async (wire) => {
      const paths = await fixture(localProvider.replace("openai-chat-completions", wire) + model);
      const client = new ModelClient({
        configFile: paths.config,
        authFile: paths.auth,
        fetchImpl: async (_url, init) => {
          const headers = new Headers(init?.headers);
          expect(headers.has("authorization")).toBe(false);
          expect(headers.has("x-api-key")).toBe(false);
          return Response.json(
            wire === "anthropic-messages"
              ? { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }
              : wire === "openai-responses"
                ? {
                    status: "completed",
                    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
                  }
                : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
          );
        },
      });
      clients.add(client);
      const bound = await client.bind("current");
      expect(
        (
          await client
            .adapterFor(bound)
            .complete(bound, { messages: [{ role: "user", content: "hi" }] })
        ).text,
      ).toBe("ok");
      await discoverModelIds(
        "fixture",
        { type: wire, base_url: bound.baseUrl, auth: "none" },
        "dummy-stale-key",
        async (_url, init) => {
          expect(new Headers(init?.headers).has("authorization")).toBe(false);
          expect(new Headers(init?.headers).has("x-api-key")).toBe(false);
          return Response.json({ data: [] });
        },
        {
          capacity: await paths.capacityResolver("fixture", {
            type: wire,
            base_url: bound.baseUrl,
            auth: "none",
          }),
        },
      );
    },
  );

  it("a normal default change keeps the other validated tables", async () => {
    const paths = await fixture(localProvider + model + "[skills]\nenabled = false\n");
    await setDefaultModel("current", paths.config);
    expect((await loadUserConfig(paths.config)).defaultModel).toBe("current");
    expect(parse(await readFile(paths.config, "utf8")).skills).toMatchObject({ enabled: false });
  });
});
