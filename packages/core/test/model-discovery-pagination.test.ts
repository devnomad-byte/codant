import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { discoverIntoConfig, discoverModelIds } from "../src/model/discover.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { parseUserConfig } from "../src/model/config.js";
import type { ProviderTable } from "../src/model/config.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import type { FetchLike } from "../src/model/http.js";
import type { ModelRequestLogEvent } from "../src/model/request-log.js";

// Real discovery/config/capacity code; only config storage, credentials and HTTP
// are RAM ports. Capacity persistence is never initialized. No native cleanup runs.
const ram = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writes: 0,
  deny: () => {
    throw new Error("native IO forbidden in discovery pagination test");
  },
}));
vi.mock("node:fs/promises", () => ({
  readFile: async (path: string, encoding?: string) => {
    const value = ram.files.get(path);
    if (value === undefined) throw Object.assign(new Error("RAM missing"), { code: "ENOENT" });
    return encoding === "utf8" ? value : Buffer.from(value);
  },
  mkdir: async () => undefined,
  writeFile: async (path: string, text: string) => {
    ram.writes++;
    ram.files.set(path, text);
  },
  rename: async (from: string, to: string) => {
    const value = ram.files.get(from);
    if (value === undefined) throw new Error("RAM temporary config missing");
    ram.files.set(to, value);
    ram.files.delete(from);
  },
  open: ram.deny,
  unlink: ram.deny,
  rm: ram.deny,
  stat: ram.deny,
  lstat: ram.deny,
}));
vi.mock("../src/model/auth.js", () => ({ authFilePath: ram.deny, resolveCredential: ram.deny }));
vi.mock("../src/model/credential-manager.js", () => ({
  classifyCredentialResolutionFailure: ram.deny,
}));
// The catalog test uses RAM storage; real configuration lock behavior has its own fixture.
vi.mock("../src/model/config-write-lock.js", () => ({
  acquireModelConfigWriteLock: async (path: string) => ({
    path,
    assertCurrent: async () => undefined,
    release: () => undefined,
  }),
  ModelConfigLockError: class extends Error {},
}));
vi.mock("node:child_process", () => ({ spawn: ram.deny, exec: ram.deny, execFile: ram.deny }));
const owners: ModelCapacityOwner[] = [];
beforeEach(() => {
  ram.files.clear();
  ram.writes = 0;
  vi.stubGlobal("fetch", ram.deny);
});
afterEach(() => {
  // close cancels only RAM admission/timers. An intentionally unknown response keeps
  // its original rejected close with its owner; do not fake finish or await its drain.
  for (const owner of owners.splice(0)) owner.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  ram.files.clear();
});
const provider: ProviderTable = {
  type: "anthropic-messages",
  base_url: "https://catalog.invalid",
  auth: "none",
};
function capacity() {
  const events: ModelRequestLogEvent[] = [];
  const owner = new ModelCapacityOwner(undefined, {
    runtimeId: "0dced09a-a0b1-4ae7-a779-df7a76c7f41f",
    emit: (event) => {
      events.push(event);
    },
  });
  owners.push(owner);
  owner.apply(1, resolveCapacityConfig(undefined, { fixture: provider }, {}));
  const reference: ModelCapacityReference = {
    owner,
    binding: owner.bind({ kind: "provider", name: "fixture" }),
    configRevision: 1,
    context: { purpose: "discovery" },
  };
  return { owner, events, reference };
}
function page(ids: string[], more: boolean) {
  return {
    data: ids.map((id) => ({ id })),
    has_more: more,
    first_id: ids[0] ?? null,
    last_id: ids.at(-1) ?? null,
  };
}
function response(payload: unknown) {
  const value = new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json" },
  });
  if (value.body === null) throw new Error("RAM response needs body");
  const original = value.body.getReader.bind(value.body);
  let released = false;
  vi.spyOn(value.body, "getReader").mockImplementation(() => {
    const reader = original();
    const release = reader.releaseLock.bind(reader);
    vi.spyOn(reader, "releaseLock").mockImplementation(() => {
      release();
      released = true;
    });
    return reader;
  });
  return { value, released: () => released };
}

it("collects every service page with separate closed tickets before committing the complete config", async () => {
  const configFile = resolve("ram-discovery", "config.toml");
  const initial =
    'default_model = "manual"\n[providers.fixture]\ntype = "anthropic-messages"\nbase_url = "https://catalog.invalid"\nauth = "none"\n[models.manual]\nprovider = "fixture"\nmodel = "chosen"\ncontext_window = 8192\n';
  ram.files.set(configFile, initial);
  const owned = capacity(),
    pages = [
      response(page(["alpha", "cursor/slash?"], true)),
      response(page(["alpha", "omega"], false)),
    ];
  const urls: string[] = [];
  const fetcher: FetchLike = async (input, init) => {
    const index = urls.length;
    urls.push(String(input));
    expect(init?.redirect).toBe("error");
    expect(ram.files.get(configFile)).toBe(initial);
    expect(ram.writes).toBe(0);
    if (index > 0) {
      expect(pages[index - 1]?.released()).toBe(true);
      expect(owned.events.filter((event) => event.phase === "finished")).toHaveLength(index);
    }
    const current = pages[index];
    if (current === undefined) throw new Error("unexpected third page");
    return current.value;
  };
  const reports = await discoverIntoConfig({
    configFile,
    authFile: resolve("ram-auth.toml"),
    provider: "fixture",
    fetchImpl: fetcher,
    capacityResolver: async () => owned.reference,
  });
  expect(urls).toEqual([
    "https://catalog.invalid/v1/models?limit=1000",
    "https://catalog.invalid/v1/models?limit=1000&after_id=cursor%2Fslash%3F",
  ]);
  expect(reports[0]?.added.map((item) => item.model)).toEqual(["alpha", "cursor/slash?", "omega"]);
  const saved = parseUserConfig(ram.files.get(configFile) ?? "", configFile);
  expect(saved.default_model).toBe("manual");
  expect(saved.models?.manual).toEqual({
    provider: "fixture",
    model: "chosen",
    context_window: 8192,
  });
  expect(Object.keys(saved.models ?? {})).toHaveLength(4);
  expect(owned.events.filter((event) => event.phase === "sent")).toHaveLength(2);
  expect(
    new Set(owned.events.filter((event) => event.phase === "sent").map((event) => event.requestId))
      .size,
  ).toBe(2);
  expect(pages.every((entry) => entry.released())).toBe(true);
  expect(owned.owner.hasActiveWork).toBe(false);
  await owned.owner.drain();

  // Existing providers without pagination markers keep their single-page contract.
  const single = capacity();
  const fetchSingle = vi.fn<FetchLike>(async (url) => {
    expect(String(url)).toBe("https://catalog.invalid/models");
    return new Response(JSON.stringify({ models: [{ id: "local" }] }));
  });
  expect(
    await discoverModelIds(
      "fixture",
      { ...provider, type: "openai-chat-completions" },
      "",
      fetchSingle,
      { capacity: single.reference },
    ),
  ).toEqual(["local"]);
  expect(fetchSingle).toHaveBeenCalledOnce();
});

it("uses the standard data directory while keeping secondary models metadata bounded", async () => {
  const localProvider = { ...provider, type: "openai-chat-completions" as const };
  const discover = (payload: unknown, selectedProvider: ProviderTable = localProvider) => {
    const owned = capacity();
    return discoverModelIds(
      "fixture",
      selectedProvider,
      "",
      async () => new Response(JSON.stringify(payload)),
      { capacity: owned.reference },
    );
  };

  // llama.cpp exposes the OpenAI directory alongside Ollama-shaped metadata.
  await expect(
    discover({ data: [{ id: "local" }], models: [{ name: "local", model: "local" }] }),
  ).resolves.toEqual(["local"]);
  await expect(
    discover({ data: [{ id: "primary" }], models: [{ id: "metadata-only" }] }),
  ).resolves.toEqual(["primary"]);
  await expect(discover({ data: [], models: [{ id: "metadata-only" }] })).resolves.toEqual([]);
  await expect(discover({ data: [{ id: "local" }], models: null })).resolves.toEqual(["local"]);
  await expect(discover({ models: [{ id: "legacy" }] })).resolves.toEqual(["legacy"]);
  await expect(discover({ data: null, models: [{ id: "legacy" }] })).rejects.toMatchObject({
    reason: "protocol",
  });
  await expect(
    discover({ data: [{ name: "invalid" }], models: [{ id: "legacy" }] }),
  ).rejects.toMatchObject({ reason: "protocol" });
  await expect(
    discover({ data: [{ id: "primary" }], models: Array.from({ length: 4096 }, () => ({})) }),
  ).rejects.toMatchObject({ reason: "protocol" });
  await expect(
    discover({ ...page(["primary"], false), models: [{ name: "primary" }] }, provider),
  ).rejects.toMatchObject({ reason: "protocol" });

  const configFile = resolve("ram-discovery", "invalid-standard-data.toml");
  const initial =
    '[providers.fixture]\ntype="openai-chat-completions"\nbase_url="https://catalog.invalid"\nauth="none"\n';
  ram.files.set(configFile, initial);
  const owned = capacity();
  const reports = await discoverIntoConfig({
    configFile,
    authFile: resolve("ram-auth.toml"),
    provider: "fixture",
    capacityResolver: async () => owned.reference,
    fetchImpl: async () => new Response(JSON.stringify({ data: null, models: [{ id: "legacy" }] })),
  });
  expect(reports).toMatchObject([{ status: "failed", reason: "protocol", added: [] }]);
  expect(ram.files.get(configFile)).toBe(initial);
  expect(ram.writes).toBe(0);
});

it("rejects bad progress, later failure, cumulative limits and unconfirmed closure without a partial commit", async () => {
  for (const second of [
    page(["alpha"], true),
    { ...page(["beta"], true), last_id: "wrong" },
    { ...page(["beta"], false), has_more: "false" },
  ]) {
    const owned = capacity();
    let calls = 0;
    await expect(
      discoverModelIds(
        "fixture",
        provider,
        "",
        async () => new Response(JSON.stringify(calls++ === 0 ? page(["alpha"], true) : second)),
        { capacity: owned.reference },
      ),
    ).rejects.toMatchObject({ reason: "protocol" });
    expect(calls).toBe(2);
    expect(owned.owner.hasActiveWork).toBe(false);
  }
  const configFile = resolve("ram-discovery", "failure.toml");
  const initial =
    '[providers.fixture]\ntype="anthropic-messages"\nbase_url="https://catalog.invalid"\nauth="none"\n';
  ram.files.set(configFile, initial);
  const failed = capacity();
  let calls = 0;
  const reports = await discoverIntoConfig({
    configFile,
    authFile: resolve("ram-auth.toml"),
    provider: "fixture",
    capacityResolver: async () => failed.reference,
    fetchImpl: async () =>
      calls++ === 0
        ? new Response(JSON.stringify(page(["alpha"], true)))
        : new Response('{"error":"unavailable"}', { status: 503 }),
  });
  expect(reports).toMatchObject([{ status: "failed", added: [] }]);
  expect(ram.files.get(configFile)).toBe(initial);
  expect(ram.writes).toBe(0);
  expect(failed.owner.hasActiveWork).toBe(false);

  const bounded = capacity();
  let boundedCalls = 0;
  await expect(
    discoverModelIds(
      "fixture",
      provider,
      "",
      async () => {
        const ids = Array.from({ length: 2049 }, () => "duplicate");
        return new Response(JSON.stringify(page(ids, boundedCalls++ === 0)));
      },
      { capacity: bounded.reference },
    ),
  ).rejects.toMatchObject({ reason: "protocol" });
  expect(boundedCalls).toBe(2);
  expect(bounded.owner.hasActiveWork).toBe(false);

  const cancelled = capacity(),
    abort = new AbortController();
  let abortCalls = 0;
  await expect(
    discoverModelIds(
      "fixture",
      provider,
      "",
      async () => {
        abortCalls++;
        abort.abort();
        return new Response(JSON.stringify(page(["alpha"], true)));
      },
      { capacity: cancelled.reference, signal: abort.signal },
    ),
  ).rejects.toMatchObject({ reason: "unknown" });
  expect(abortCalls).toBe(1);
  expect(cancelled.owner.hasActiveWork).toBe(false);

  const unknown = capacity();
  let unknownCalls = 0;
  const broken = new Response(JSON.stringify(page(["alpha"], true)));
  if (broken.body === null) throw new Error("RAM response needs body");
  const original = broken.body.getReader.bind(broken.body);
  vi.spyOn(broken.body, "getReader").mockImplementation(() => {
    const reader = original();
    vi.spyOn(reader, "releaseLock").mockImplementation(() => {
      throw new Error("RAM release unconfirmed");
    });
    return reader;
  });
  await expect(
    discoverModelIds(
      "fixture",
      provider,
      "",
      async () => {
        unknownCalls++;
        return broken;
      },
      { capacity: unknown.reference },
    ),
  ).rejects.toMatchObject({ reason: "unknown", streamUnconfirmed: true });
  expect(unknownCalls).toBe(1);
  expect(unknown.owner.hasActiveWork).toBe(true);
});
