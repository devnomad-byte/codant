// DDD15 S1: three actual pure leaves; no Worker, Bus, model, product IO, timers, or cleanup.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("DDD15 caste admission and read mailbox queues preserve their boundaries", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const zodUrl = new URL("../../packages/core/package.json", import.meta.url);
  const lockedZod = createRequire(zodUrl).resolve("zod");
  const allowed = new Set(
    [
      "ant/caste",
      "ant/registry",
      "ant/mailbox",
      "context/ant-mail-context",
      "context/estimate",
      "context/user-file-projection",
      "context/user-file-history",
      "context/file-attachment-schema",
      "model/types",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const NativeMap = globalThis.Map;
  const state = { denied: 0, loaded: new Set() };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        if (specifier === "node:crypto") return nextResolve(specifier, context);
        if (specifier === "zod") return { url: pathToFileURL(lockedZod).href, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        state.denied++;
        throw new Error("Unaudited caste/mailbox runtime import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited caste/mailbox source: " + url);
      state.loaded.add(url);
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
      };
    },
  });
  try {
    const { BUILTIN_CASTES, getCasteConfig, canUseTool } = await import(
      new URL("ant/caste.ts", core)
    );
    const { AntRegistry } = await import(new URL("ant/registry.ts", core));
    const { Mailbox, MAX_MESSAGE_BYTES } = await import(new URL("ant/mailbox.ts", core));

    await t.test(
      "accepts only own caste configs without changing registration or capacity on rejection",
      () => {
        const names = ["queen", "scout", "worker", "soldier", "nurse"];
        assert.deepEqual(Object.keys(BUILTIN_CASTES).sort(), [...names].sort());
        const configBefore = JSON.stringify(BUILTIN_CASTES);
        for (const name of names) {
          const original = BUILTIN_CASTES[name];
          assert.equal(getCasteConfig(name), original);
          for (const tool of original.tools) assert.equal(canUseTool(name, tool), true);
          assert.equal(canUseTool(name, "fixture-unknown-tool"), false);
        }
        const registry = new AntRegistry();
        const changes = [];
        const unsubscribe = registry.setOnChange((event) => changes.push(event));
        try {
          const existing = registry.register("scout");
          const handleBefore = { ...existing };
          const capacityBefore = names.map((name) => registry.capacityOf(name));
          const slotsBefore = names.map((name) => registry.hasSlot(name));
          const eventCount = changes.length;
          for (const name of [
            "constructor",
            "toString",
            "__proto__",
            "hasOwnProperty",
            "valueOf",
            "missing-caste",
          ]) {
            assert.throws(() => getCasteConfig(name), /未知蚁种/);
            assert.equal(canUseTool(name, "read_file"), false);
            assert.equal(canUseTool(name, "edit_file"), false);
            assert.throws(() => registry.register(name), /未知蚁种/);
            assert.throws(() => registry.capacityOf(name), /未知蚁种/);
            assert.throws(() => registry.hasSlot(name), /未知蚁种/);
            assert.equal(changes.length, eventCount);
            assert.deepEqual(registry.list(), [existing]);
            assert.equal(registry.get(existing.id), existing);
            assert.deepEqual(existing, handleBefore);
            assert.deepEqual(
              names.map((caste) => registry.capacityOf(caste)),
              capacityBefore,
            );
            assert.deepEqual(
              names.map((caste) => registry.hasSlot(caste)),
              slotsBefore,
            );
          }
          assert.equal(JSON.stringify(BUILTIN_CASTES), configBefore);
        } finally {
          unsubscribe();
        }
      },
    );

    await t.test(
      "drains FIFO with original delivery modes and keeps unread messages after UTF8 rejection",
      () => {
        const mailbox = new Mailbox();
        mailbox.send("/sender-a", "/recipient", "first", "trigger");
        mailbox.send("/sender-b", "/recipient", "second", "queue");
        mailbox.send("/sender-c", "/recipient", "third", "trigger");
        assert.equal(mailbox.hasUnread("/recipient"), true);
        const messages = mailbox.drain("/recipient");
        assert.deepEqual(
          messages.map((message) => [
            message.from,
            message.to,
            message.content,
            message.deliveryMode,
          ]),
          [
            ["/sender-a", "/recipient", "first", "trigger"],
            ["/sender-b", "/recipient", "second", "queue"],
            ["/sender-c", "/recipient", "third", "trigger"],
          ],
        );
        assert.equal(new Set(messages.map((message) => message.id)).size, 3);
        assert.ok(
          messages.every(
            (message) => typeof message.id === "string" && Number.isSafeInteger(message.sentAt),
          ),
        );
        assert.equal(mailbox.hasUnread("/recipient"), false);
        assert.deepEqual(mailbox.drain("/recipient"), []);
        assert.equal(MAX_MESSAGE_BYTES, 65536);
        for (const exact of ["x".repeat(65536), "中".repeat(21845) + "x", "😀".repeat(16384)]) {
          const bounded = new Mailbox();
          bounded.send("/sender", "/bounded", "already unread", "queue");
          assert.equal(Buffer.byteLength(exact, "utf8"), MAX_MESSAGE_BYTES);
          bounded.send("/sender", "/bounded", exact, "trigger");
          assert.throws(() => bounded.send("/sender", "/bounded", exact + "x", "queue"), /64KB/);
          assert.equal(bounded.hasUnread("/bounded"), true);
          assert.deepEqual(
            bounded.drain("/bounded").map((message) => [message.content, message.deliveryMode]),
            [
              ["already unread", "queue"],
              [exact, "trigger"],
            ],
          );
          assert.equal(bounded.hasUnread("/bounded"), false);
        }
      },
    );

    await t.test(
      "reclaims actual empty path maps while preserving other paths and same-path new mail",
      () => {
        const captures = [];
        class CapturedMap extends NativeMap {
          constructor(...argumentsList) {
            super(...argumentsList);
            captures.push(this);
          }
        }
        let mailbox;
        // Capture the actual private Map during one synchronous constructor only; methods stay native.
        try {
          globalThis.Map = CapturedMap;
          mailbox = new Mailbox();
        } finally {
          globalThis.Map = NativeMap;
        }
        assert.equal(globalThis.Map, NativeMap);
        assert.equal(captures.length, 2);
        mailbox.send("/sender", "/first", "a", "queue");
        mailbox.send("/sender", "/first", "b", "trigger");
        mailbox.send("/sender", "/other", "untouched", "queue");
        const matches = captures.filter((map) => map.has("/first"));
        assert.equal(matches.length, 1);
        const queues = matches[0];
        assert.ok(queues instanceof NativeMap);
        const originals = [...queues.get("/first").messages];
        const otherQueue = queues.get("/other");
        const first = mailbox.drain("/first");
        assert.equal(first[0], originals[0]);
        assert.equal(first[1], originals[1]);
        assert.equal(queues.has("/first"), false);
        assert.equal(queues.get("/other"), otherQueue);
        assert.equal(mailbox.hasUnread("/other"), true);
        assert.equal(queues.size, 1);
        mailbox.send("/sender", "/first", "new after drain", "trigger");
        assert.equal(queues.size, 2);
        assert.deepEqual(
          first.map((message) => message.content),
          ["a", "b"],
        );
        assert.deepEqual(
          mailbox.drain("/first").map((message) => [message.content, message.deliveryMode]),
          [["new after drain", "trigger"]],
        );
        assert.equal(queues.size, 1);
        assert.deepEqual(
          mailbox.drain("/other").map((message) => message.content),
          ["untouched"],
        );
        assert.equal(queues.size, 0);
        assert.deepEqual(mailbox.drain("/never-used"), []);
        assert.equal(queues.size, 0);
        for (let index = 0; index < 16; index++) {
          const path = "/retired-" + index;
          mailbox.send("/sender", path, "message-" + index, "queue");
          assert.equal(queues.size, 1);
          assert.equal(mailbox.drain(path)[0].content, "message-" + index);
          assert.equal(queues.size, 0);
        }
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    globalThis.Map = NativeMap;
    hook.deregister();
  }
});
