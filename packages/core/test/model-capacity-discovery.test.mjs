// DDD34 S4c1: actual ModelClient, config parser, discovery and shared capacity.
// Two new groups only. Product filesystem, credentials and transport use bounded RAM;
// unknown IO/imports are denied. No daemon, socket, process or cleanup is executed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import * as path from "node:path";
import test from "node:test";
import { domainToASCII } from "node:url";
import { types } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  { z } = require("zod"),
  { parse, stringify } = require("smol-toml"),
  { createParser } = require("eventsource-parser");
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
assert.equal(require("eventsource-parser/package.json").version, "4.1.1");
assert.equal(
  JSON.parse(
    readFileSync(
      path.resolve(path.dirname(require.resolve("smol-toml")), "../package.json"),
      "utf8",
    ),
  ).version,
  "1.8.0",
);
const sources = [
  "model/client",
  "model/config",
  "model/types",
  "model/token-budget",
  "model/budget-projection",
  "model/budget-usage",
  "model/budget-facts",
  "model/model-endpoint",
  "model/capacity-config",
  "mcp/user-config",
  "mcp/protocol",
  "mcp/http-headers",
  "mcp/request-error",
  "model/hunt-check-config",
  "search/kimi-input",
  "sandbox/network-policy",
  "context/project-doc-config",
  "model/model-budget-context",
  "search/plan",
  "model/anthropic",
  "model/failure",
  "model/image-request",
  "model/image",
  "model/image-validation",
  "model/image-tool-bridge",
  "model/http",
  "model/error-body",
  "model/sse",
  "model/tool-calls",
  "model/request-budget",
  "context/estimate",
  "context/user-file-projection",
  "context/user-file-history",
  "context/file-attachment-schema",
  "model/capacity-body",
  "model/json-body",
  "model/anthropic-search",
  "model/native-search",
  "context/native-search-schema",
  "model/anthropic-native",
  "model/native-citations",
  "model/chat",
  "model/responses",
  "model/responses-search",
  "model/responses-native",
  "model/capacity-owner",
  "model/capacity-admission",
  "model/capacity-registry",
  "model/capacity-window",
  "model/capacity-adaptive",
  "model/capacity-state",
  "model/discover",
  "model/capacity-probe",
  "model/capacity-view",
  "model/discover-service",
  "model/request-log-observer",
  "model/request-log",
  "model/usage-tokens",
  "model/capacity-request-state",
  "sandbox/git-metadata-policy",
  "platform",
];
const sourceUrl = (name) => new URL(`../src/${name}.ts`, import.meta.url).href;
const allowed = new Set(sources.map(sourceUrl));
const encoder = new TextEncoder();
const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = async () => {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
};
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function observe(promise) {
  const result = { status: "pending" };
  promise.then(
    (value) => {
      result.status = "fulfilled";
      result.value = value;
    },
    (error) => {
      result.status = "rejected";
      result.error = error;
    },
  );
  return result;
}
async function until(predicate) {
  for (let i = 0; i < 24 && !predicate(); i += 1) await flush();
  assert.ok(predicate(), "finite RAM stage must be reached");
}
const settled = (...results) => until(() => results.every((result) => result.status !== "pending"));
function ok(result) {
  assert.equal(result.status, "fulfilled");
  return result.value;
}
function failed(result, Type, code) {
  assert.equal(result.status, "rejected");
  if (Type !== undefined) assert.ok(result.error instanceof Type);
  if (code !== undefined) assert.equal(result.error.code, code);
}
function clock() {
  let now = 0,
    next = 0,
    callbacks = 0;
  const timers = new Map();
  const schedule = (callback, ms) => {
    assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 30_000);
    assert.ok(next < 128 && timers.size < 8);
    const id = ++next;
    timers.set(id, { callback, at: now + ms });
    return id;
  };
  const clear = (id) => {
    timers.delete(id);
  };
  return {
    now: () => now,
    schedule,
    clear,
    timers,
    delay(ms, value, { signal } = {}) {
      return new Promise((resolve, reject) => {
        let id;
        const abort = () => {
          clear(id);
          signal?.removeEventListener("abort", abort);
          reject(
            Object.assign(new Error("RAM delay aborted"), {
              name: "AbortError",
              cause: signal?.reason,
            }),
          );
        };
        id = schedule(() => {
          signal?.removeEventListener("abort", abort);
          resolve(value);
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    },
    async advance(target) {
      assert.ok(target >= now && target <= 60_000);
      for (;;) {
        const due = [...timers]
          .filter(([, value]) => value.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        assert.ok(++callbacks <= 128);
        clear(due[0]);
        now = due[1].at;
        due[1].callback();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

async function fixture(groupPatch = {}, selectedPatch = {}) {
  const deny = () => assert.fail("S4c1 unreviewed source or native IO");
  const ram = clock(),
    calls = [],
    replies = [];
  const configPath = path.resolve("/RAM/capacity-discovery/config.toml");
  const authPath = path.resolve("/RAM/capacity-discovery/auth.toml");
  const files = new Map();
  const fsState = {
    reads: 0,
    writes: 0,
    renames: 0,
    mkdirs: 0,
    readWait: undefined,
    renameWait: undefined,
  };
  const credentials = {
    calls: [],
    replies: [],
    pending: new Set(),
    key: "RAM-original-key",
    closed: false,
  };
  const raw = {
    providers: {
      selected: {
        type: "openai-chat-completions",
        base_url: "https://selected.example.test/v1",
        auth: "none",
        capacity_groups: ["g"],
        request_max_retries: 0,
        ...selectedPatch,
      },
      peer: {
        type: "openai-chat-completions",
        base_url: "https://peer.example.test/v1",
        auth: "none",
        capacity_groups: ["g"],
        request_max_retries: 0,
      },
    },
    models: {
      peer: { provider: "peer", model: "peer-model", context_window: 32768, max_output_tokens: 16 },
    },
    model_capacity: {
      max_wait_ms: 30_000,
      max_pending: 8,
      max_pending_per_principal: 1,
      groups: {
        g: {
          scope: "account",
          max_concurrency: 1,
          source_kind: "user",
          source: "Declared test capacity",
          observed_at: "2026-10-11",
          ...groupPatch,
        },
      },
    },
  };
  const setConfig = (value) => {
    const text = stringify(value);
    assert.ok(Buffer.byteLength(text) < 64 * 1024);
    files.set(configPath, text);
  };
  setConfig(raw);
  const fs = {
    async readFile(name, encoding) {
      assert.equal(name, configPath);
      assert.equal(encoding, "utf8");
      assert.ok(++fsState.reads <= 96);
      await fsState.readWait?.promise;
      assert.ok(files.has(name));
      return files.get(name);
    },
    async mkdir(name, options) {
      assert.equal(name, path.dirname(configPath));
      assert.equal(options.recursive, true);
      assert.ok(++fsState.mkdirs <= 4);
    },
    async writeFile(name, text, options) {
      assert.equal(path.dirname(name), path.dirname(configPath));
      assert.match(path.basename(name), /^\.config\.toml\.ram-discovery-\d+\.tmp$/);
      assert.equal(options.mode, 0o600);
      assert.equal(files.has(name), false);
      assert.ok(++fsState.writes <= 4 && Buffer.byteLength(text) < 64 * 1024);
      files.set(name, text);
    },
    async rename(from, to) {
      assert.equal(to, configPath);
      assert.equal(path.dirname(from), path.dirname(configPath));
      assert.ok(files.has(from) && ++fsState.renames <= 4);
      await fsState.renameWait?.promise;
      files.set(to, files.get(from));
      files.delete(from);
    },
    open: deny,
  };
  const fetchImpl = async (url, init) => {
    assert.ok(calls.length < 24);
    assert.equal(typeof url, "string");
    assert.ok(
      url.startsWith("https://selected.example.test/") ||
        url.startsWith("https://peer.example.test/"),
    );
    if (url.endsWith("/models")) {
      assert.equal(init.body, undefined);
      assert.equal(init.redirect, "error");
    } else {
      assert.equal(typeof init.body, "string");
      assert.ok(Buffer.byteLength(init.body) < 16 * 1024);
    }
    const response = replies.shift();
    assert.ok(response, "only configured RAM responses");
    calls.push({ url, ...init });
    return typeof response === "function" ? response(url, init) : response;
  };
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      AggregateError,
      DOMException,
      AbortController,
      AbortSignal,
      Headers,
      Response,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      URL,
      Buffer,
      structuredClone,
      // Only the config path's trusted environment exists; no native process methods are exposed.
      process: Object.freeze({ env: Object.freeze({}) }),
      performance: Object.freeze({ now: ram.now }),
      setTimeout: ram.schedule,
      clearTimeout: ram.clear,
      setInterval: deny,
      fetch: deny,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  let uuid = 0;
  const boundaries = [
    ["zod", { z }],
    ["smol-toml", { parse, stringify }],
    ["eventsource-parser", { createParser }],
    ["node:util", { types: Object.freeze({ isProxy: types.isProxy }) }],
    ["node:timers/promises", { setTimeout: ram.delay }],
    ["node:path", { ...path }],
    [
      "node:crypto",
      {
        createHash,
        randomUUID: () => {
          assert.ok(++uuid <= 32);
          return `ram-discovery-${uuid}`;
        },
      },
    ],
    ["node:os", { homedir: deny }],
    ["node:fs/promises", fs],
    ["node:net", { BlockList, isIP }],
    ["node:url", { domainToASCII }],
    [sourceUrl("model/auth"), { authFilePath: () => authPath, resolveCredential: deny }],
    [
      sourceUrl("model/credential-manager"),
      {
        classifyCredentialResolutionFailure: deny,
        CredentialManager: class {
          constructor(options) {
            assert.equal(options.authFile, authPath);
          }
          get hasActiveWork() {
            return credentials.pending.size > 0;
          }
          resolve(provider, apiKeyEnv) {
            assert.equal(credentials.closed, false);
            assert.equal(provider, "selected");
            assert.ok(credentials.calls.length < 8);
            credentials.calls.push({ provider, apiKeyEnv });
            const next = credentials.replies.shift();
            const job =
              next === undefined
                ? Promise.resolve({ apiKey: credentials.key, envNames: [apiKeyEnv] })
                : next.promise;
            credentials.pending.add(job);
            void job.then(
              () => credentials.pending.delete(job),
              () => credentials.pending.delete(job),
            );
            return job;
          }
          getMetadata() {
            return deny();
          }
          async drain() {
            credentials.closed = true;
            await Promise.allSettled([...credentials.pending]);
          }
        },
      },
    ],
  ];
  const cache = new Map(
    boundaries.map(([name, values]) => [
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    ]),
  );
  const load = (url) => {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unreviewed S4c1 source: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2023,
        },
      }).outputText,
      { context, identifier: url, importModuleDynamically: deny },
    );
    cache.set(url, module);
    return module;
  };
  const entry = new SourceTextModule(
    [
      `export {ModelClient} from "${sourceUrl("model/client")}";`,
      `export {ModelFailure,ConfigError} from "${sourceUrl("model/types")}";`,
      `export {ModelDiscoveryFailure,discoverModelIds,discoverIntoConfig} from "${sourceUrl("model/discover")}";`,
      `export {parseUserConfig} from "${sourceUrl("model/config")}";`,
      "Math.random = () => 0.5;",
    ].join("\n"),
    { context, identifier: "ram:///capacity-discovery-entry.js", importModuleDynamically: deny },
  );
  await entry.link((specifier, parent) =>
    load(
      specifier.startsWith(".")
        ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
        : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1000 });
  assert.equal(cache.size, sources.length + boundaries.length);
  const client = new entry.namespace.ModelClient({
    configFile: configPath,
    authFile: authPath,
    fetchImpl,
  });
  return {
    ...entry.namespace,
    client,
    ram,
    calls,
    replies,
    raw,
    files,
    fsState,
    credentials,
    configPath,
    fetchImpl,
    setConfig,
    config: () => plain(entry.namespace.parseUserConfig(files.get(configPath), configPath)),
    async bind(context = { purpose: "conversation", sessionId: "peer" }) {
      const bound = await client.bind("peer", undefined, context);
      return { bound, adapter: client.adapterFor(bound), reference: client.capacityFor(bound) };
    },
  };
}

const request = () => ({ messages: [{ role: "user", content: "Reply OK." }], tools: [] });
const modelPayload = (text) => ({
  choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage: { prompt_tokens: 4, completion_tokens: 2 },
});
const modelResponse = (text) => new Response(JSON.stringify(modelPayload(text)));
const directoryResponse = (ids = []) =>
  new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }));
function responsePort({
  status = 200,
  headers = {},
  steps = [],
  cancelWait,
  cancelFailure,
  closeFailure,
} = {}) {
  assert.ok(steps.length <= 4);
  const state = { reads: 0, readerCancels: 0, bodyCancels: 0, closes: 0, acquired: false };
  const cancel = () =>
    cancelFailure ? Promise.reject(cancelFailure) : (cancelWait?.promise ?? Promise.resolve());
  const reader = {
    read() {
      assert.ok(state.acquired && ++state.reads <= 6);
      return Promise.resolve(steps.shift() ?? { done: true });
    },
    cancel() {
      assert.equal(++state.readerCancels, 1);
      return cancel();
    },
    releaseLock() {
      assert.equal(++state.closes, 1);
      if (closeFailure) throw closeFailure;
    },
  };
  return {
    state,
    response: {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers(headers),
      body: {
        getReader() {
          assert.equal(state.acquired, false);
          state.acquired = true;
          return reader;
        },
        cancel() {
          assert.equal(state.acquired, false);
          assert.equal(++state.bodyCancels, 1);
          return cancel();
        },
      },
    },
  };
}
async function holdModel(f) {
  const selected = await f.bind({ purpose: "probe" });
  let controller;
  f.replies.push(
    new Response(
      new ReadableStream({
        start(value) {
          controller = value;
          controller.enqueue(encoder.encode(JSON.stringify(modelPayload("held"))));
        },
        cancel() {
          assert.fail("Held model must end through original RAM EOF");
        },
      }),
    ),
  );
  const result = observe(selected.adapter.complete(selected.bound, request()));
  await until(() => f.calls.length === 1);
  assert.equal(result.status, "pending");
  return { result, release: () => controller.close() };
}
async function drained(f) {
  await f.client.drain();
  assert.equal(f.client.hasActiveWork, false);
  assert.equal(f.ram.timers.size, 0);
  assert.equal(f.replies.length, 0);
  assert.equal(f.credentials.pending.size, 0);
}
function report(result, status, reason) {
  const entry = ok(result).find((row) => row.provider === "selected");
  assert.ok(entry);
  assert.equal(entry.status, status);
  if (reason !== undefined) assert.equal(entry.reason, reason);
  return entry;
}

test("S4c1 provider-only discovery uses the original client, token-free capacity, credential/config snapshot and complete commit owner", async () => {
  {
    const f = await fixture();
    f.fsState.readWait = deferred();
    const result = observe(f.client.discover({ provider: "selected" }));
    await until(() => f.fsState.reads === 1);
    const closing = observe(f.client.drain());
    await flush();
    assert.equal(closing.status, "pending");
    assert.equal(
      f.client.hasActiveWork,
      true,
      "original initial read remains part of discovery drain",
    );
    f.fsState.readWait.resolve();
    await settled(result, closing);
    failed(result, f.ModelDiscoveryFailure);
    assert.equal(result.error.reason, "unknown");
    ok(closing);
    assert.equal(f.calls.length, 0);
    assert.equal(f.fsState.writes, 0);
    await drained(f);
  }
  {
    const f = await fixture({ tpm: 1 });
    assert.deepEqual(Object.keys(f.config().models), ["peer"]);
    const missing = observe(
      f.discoverModelIds("selected", f.raw.providers.selected, "", f.fetchImpl),
    );
    await settled(missing);
    failed(missing, f.ModelDiscoveryFailure);
    assert.equal(missing.error.reason, "invalid");
    assert.equal(f.calls.length, 0);
    f.fsState.renameWait = deferred();
    f.replies.push(directoryResponse(["visible-model"]));
    const result = observe(f.client.discover({ bootstrap: true }));
    await until(() => f.fsState.renames === 1);
    assert.equal(result.status, "pending");
    assert.equal(
      f.calls.length,
      1,
      "token-free provider discovery must not invent an alias or token demand",
    );
    assert.equal(f.calls[0].url, "https://selected.example.test/v1/models");
    assert.equal(new Headers(f.calls[0].headers).has("authorization"), false);
    assert.equal(f.credentials.calls.length, 0);
    const peer = await f.bind();
    const limited = observe(peer.adapter.complete(peer.bound, request()));
    await settled(limited);
    failed(limited, f.ModelFailure, "INVALID");
    assert.equal(
      f.calls.length,
      1,
      "the same TPM=1 group still rejects a real model token request",
    );
    const closing = observe(f.client.drain());
    await flush();
    assert.equal(closing.status, "pending");
    assert.equal(
      f.client.hasActiveWork,
      true,
      "original discovery still owns its pending final RAM config commit",
    );
    f.fsState.renameWait.resolve();
    await settled(result, closing);
    const added = report(result, "discovered").added;
    assert.equal(added.length, 1);
    assert.equal(added[0].alias, "selected/visible-model");
    assert.equal(f.config().models[added[0].alias].origin, "discovered");
    assert.equal(f.config().default_model, added[0].alias);
    assert.equal(f.fsState.writes, 1);
    assert.equal(f.fsState.renames, 1);
    ok(closing);
    await drained(f);
  }
  {
    const f = await fixture({}, { auth: "credential", api_key_env: "SELECTED_KEY" });
    const held = await holdModel(f);
    f.replies.push(directoryResponse());
    const result = observe(f.client.discover({ provider: "selected" }));
    await until(() => f.credentials.calls.length === 1 && f.ram.timers.size === 2);
    assert.equal(result.status, "pending");
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.credentials.calls, [{ provider: "selected", apiKeyEnv: "SELECTED_KEY" }]);
    f.credentials.key = "RAM-next-key";
    held.release();
    await settled(held.result, result);
    report(result, "empty");
    assert.equal(f.calls.length, 2);
    assert.equal(new Headers(f.calls[1].headers).get("authorization"), "Bearer RAM-original-key");
    assert.equal(
      f.credentials.calls.length,
      1,
      "waiting for shared capacity must not resolve a replacement credential",
    );
    assert.deepEqual(Object.keys(f.config().models), ["peer"]);
    assert.equal(f.fsState.writes, 0);
    await drained(f);
  }
  {
    const f = await fixture({}, { auth: "credential", api_key_env: "SELECTED_OLD" });
    const credential = deferred();
    f.credentials.replies.push(credential);
    const result = observe(f.client.discover({ provider: "selected" }));
    await until(() => f.credentials.pending.size === 1);
    f.raw.providers.selected.api_key_env = "SELECTED_NEW";
    f.setConfig(f.raw);
    credential.resolve({ apiKey: "RAM-old-environment-key", envNames: ["SELECTED_OLD"] });
    await settled(result);
    report(result, "failed", "invalid");
    assert.equal(f.credentials.calls.length, 1);
    assert.equal(
      f.calls.length,
      0,
      "new provider configuration cannot borrow a credential from the prior snapshot",
    );
    assert.equal(f.fsState.writes, 0);
    await drained(f);
  }
  {
    const f = await fixture(),
      held = await holdModel(f);
    const result = observe(f.client.discover({ provider: "selected" }));
    await until(() => f.ram.timers.size === 2);
    await f.ram.advance(9999);
    assert.equal(result.status, "pending");
    await f.ram.advance(10000);
    await settled(result);
    report(result, "failed", "timeout");
    assert.equal(
      f.calls.length,
      1,
      "10-second discovery cancellation includes its shared capacity wait",
    );
    assert.equal(f.fsState.writes, 0);
    assert.equal(f.client.hasActiveWork, true);
    held.release();
    await settled(held.result);
    await drained(f);
  }
});

test("S4c1 discovery shares header/body failure facts and retains original fetch, read, cancellation and failed release", async () => {
  {
    const f = await fixture({ max_concurrency: 2 }),
      held = await holdModel(f),
      reading = deferred();
    const body = responsePort({
      status: 429,
      headers: { "retry-after": "5" },
      steps: [reading.promise],
    });
    f.replies.push(body.response);
    const result = observe(f.client.discover({ provider: "selected" }));
    await until(() => body.state.reads === 1);
    const peer = await f.bind();
    const waiting = observe(peer.adapter.complete(peer.bound, request()));
    held.release();
    await settled(held.result);
    await flush();
    assert.equal(result.status, "pending");
    assert.equal(waiting.status, "pending");
    assert.equal(
      f.calls.length,
      2,
      "real 429 headers cool the same group before the original error body ends",
    );
    reading.resolve({
      done: false,
      value: encoder.encode('{"error":{"code":"enforced_spend_limit_reached"}}'),
    });
    await settled(result, waiting);
    report(result, "failed", "unavailable");
    failed(waiting, f.ModelFailure, "QUOTA");
    assert.equal(body.state.closes, 1);
    assert.equal(body.state.readerCancels, 0);
    assert.equal(f.calls.length, 2);
    assert.equal(f.fsState.writes, 0);
    await drained(f);
  }
  {
    const f = await fixture(),
      caller = new AbortController(),
      fetching = deferred(),
      cancelling = deferred();
    f.replies.push(() => fetching.promise);
    const result = observe(f.client.discover({ provider: "selected", signal: caller.signal }));
    await until(() => f.calls.length === 1);
    caller.abort(new Error("Original directory caller cancelled"));
    await flush();
    assert.equal(
      result.status,
      "pending",
      "directory API retains its original full-settlement promise",
    );
    assert.equal(f.client.hasActiveWork, true);
    const peer = await f.bind();
    f.replies.push(modelResponse("peer-after-original-directory"));
    const waiting = observe(peer.adapter.complete(peer.bound, request()));
    await flush();
    assert.equal(waiting.status, "pending");
    const late = responsePort({ cancelWait: cancelling });
    fetching.resolve(late.response);
    await until(() => late.state.bodyCancels === 1);
    assert.equal(late.state.reads, 0);
    assert.equal(result.status, "pending");
    assert.equal(waiting.status, "pending");
    assert.equal(f.calls.length, 1);
    cancelling.resolve();
    await settled(result, waiting);
    report(result, "failed", "unknown");
    assert.equal(ok(waiting).text, "peer-after-original-directory");
    assert.equal(f.calls.length, 2);
    assert.equal(f.fsState.writes, 0);
    await drained(f);
  }
  {
    const f = await fixture(),
      reading = deferred(),
      cancelling = deferred();
    const body = responsePort({ steps: [reading.promise], cancelWait: cancelling });
    f.replies.push(body.response);
    const result = observe(f.client.discover({ provider: "selected" }));
    await until(() => body.state.reads === 1);
    await f.ram.advance(10000);
    assert.equal(body.state.readerCancels, 1);
    assert.equal(
      result.status,
      "pending",
      "10 seconds issues cancellation; uncooperative IO is not falsely completed",
    );
    const closing = observe(f.client.drain());
    await flush();
    assert.equal(closing.status, "pending");
    cancelling.resolve();
    await flush();
    assert.equal(closing.status, "pending");
    assert.equal(body.state.closes, 0);
    reading.resolve({ done: true });
    await settled(result, closing);
    report(result, "failed", "timeout");
    ok(closing);
    assert.equal(body.state.closes, 1);
    assert.equal(f.fsState.writes, 0);
    await drained(f);
  }
  for (const failure of ["cancel", "release"]) {
    const f = await fixture();
    const body = responsePort(
      failure === "cancel"
        ? {
            headers: { "content-length": "1048577" },
            cancelFailure: new Error("RAM original cancel failed"),
          }
        : {
            steps: [{ done: false, value: encoder.encode('{"data":[]}') }],
            closeFailure: new Error("RAM original release failed"),
          },
    );
    f.replies.push(body.response);
    const result = observe(f.client.discover({ provider: "selected" }));
    await settled(result);
    failed(result, f.ModelDiscoveryFailure);
    assert.equal(result.error.reason, "unknown");
    assert.equal(result.error.streamUnconfirmed, true);
    assert.equal(f.client.hasActiveWork, true);
    const closing = observe(f.client.drain());
    await flush();
    assert.equal(
      closing.status,
      "pending",
      "failed original release cannot return shared capacity",
    );
    assert.equal(f.calls.length, 1);
    assert.equal(f.fsState.writes, 0);
    assert.equal(f.ram.timers.size, 0);
    // Intentionally unresolved original owners are finite RAM only: no native timer or FD,
    // no repeated cancel/release and no cleanup or fabricated completion.
  }
});
