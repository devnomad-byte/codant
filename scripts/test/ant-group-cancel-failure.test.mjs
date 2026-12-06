// DDD15 S4: actual control/lease; bounded virtual intervals and a no-IO Bus spy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("DDD15 group cancellation attempts every target while preserving all failures", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const zodUrl = new URL("../../packages/core/package.json", import.meta.url);
  const lockedZod = createRequire(zodUrl).resolve("zod");
  const allowed = new Set(
    [
      "ant/caste",
      "ant/registry",
      "ant/mailbox",
      "ant/queen",
      "ant/interrupt",
      "ant/execution-lease",
      "context/ant-mail-context",
      "context/estimate",
      "context/user-file-projection",
      "context/user-file-history",
      "context/file-attachment-schema",
      "model/types",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const queenURL = new URL("ant/queen.ts", core).href;
  const errorURL = new URL("bus/command-draft.ts?ddd15-s4-error-only", core).href;
  const definitions = [
    ...readFileSync(new URL("bus/command-draft.ts", core), "utf8").matchAll(
      /^export class BusStorageError extends Error \{\r?\n[\s\S]*?^\}/gm,
    ),
  ];
  assert.equal(definitions.length, 1, "Extract one complete actual class; never load BusCommands");
  const state = { loaded: new Set(), denied: 0 };
  const queens = [],
    owned = [],
    intervals = new Map();
  const nativeTimers = { setInterval, clearInterval };
  function observe(promise) {
    const entry = { promise, settled: false };
    entry.observed = promise.then(
      (value) => {
        entry.value = value;
        entry.settled = true;
      },
      (error) => {
        entry.error = error;
        entry.settled = true;
      },
    );
    owned.push(entry);
    return promise;
  }

  function deny(specifier) {
    state.denied++;
    throw new Error("Unaudited group-cancel fixture import: " + specifier);
  }
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        if (specifier === "node:crypto") return nextResolve(specifier, context);
        if (specifier === "zod") return { url: pathToFileURL(lockedZod).href, shortCircuit: true };
        if (specifier === "../bus/command-draft.js") return { url: errorURL, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        return deny(specifier);
      }
      if (context.parentURL === errorURL) return deny(specifier);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url) && url !== errorURL) return deny(url);
      state.loaded.add(url);
      // A unique module URL keeps the class-only export out of the original module cache.
      const source = url === errorURL ? definitions[0][0] : readFileSync(new URL(url), "utf8");
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(source, { mode: "transform", sourceUrl: url }),
      };
    },
  });
  globalThis.setInterval = (callback, delay) => {
    assert.equal(delay, 30000);
    const handle = {
      callback,
      unref() {
        return this;
      },
    };
    intervals.set(handle, handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => intervals.delete(handle);
  try {
    const { AntRegistry } = await import(new URL("ant/registry.ts", core));
    const { Mailbox } = await import(new URL("ant/mailbox.ts", core));
    const { QueenAnt } = await import(queenURL);
    const { BusStorageError } = await import(errorURL);
    function fixture(broadcastFailure) {
      assert.ok(
        owned.every((entry) => entry.settled),
        "An original unknown blocks later fixtures",
      );
      const registry = new AntRegistry(),
        calls = [];
      const ants = [registry.register("scout"), registry.register("scout")];
      for (const ant of ants) registry.setStatus(ant.id, "running");
      const bus = {
        assertExecution(task, agent, generation) {
          assert.deepEqual([task, agent, generation], ["fixture-nest", "queen", 7]);
        },
        renew(task, agent, generation) {
          this.assertExecution(task, agent, generation);
        },
        deposit(...args) {
          calls.push(args);
          if (calls.length === 1 && broadcastFailure !== undefined) throw broadcastFailure;
        },
        subscribe() {
          return deny("Bus subscriptions");
        },
      };
      const modelClient = new Proxy(
        {},
        {
          get() {
            return deny("Model access");
          },
        },
      );
      const queen = new QueenAnt({
        registry,
        bus,
        mailbox: new Mailbox(),
        modelClient,
        taskId: "fixture-nest",
        generation: 7,
      });
      queens.push(queen);
      return {
        queen,
        ants,
        calls,
        interruptAll(...args) {
          const promise = queen.interruptAll(...args);
          return observe(promise);
        },
      };
    }
    const assertAllAborted = (ants) => {
      for (const ant of ants) assert.equal(ant.abortController.signal.aborted, true);
    };
    const assertOriginalErrors = (actual, expected) => {
      assert.equal(actual.length, expected.length);
      expected.forEach((error, index) => assert.equal(actual[index], error));
    };

    await t.test(
      "broadcast failure still aborts all targets and keeps single-error identity",
      async () => {
        for (const failure of [
          Object.assign(new Error("controlled broadcast refusal"), { code: "staleLease" }),
          new BusStorageError(new Error("controlled storage failure")),
        ]) {
          const f = fixture(failure);
          await assert.rejects(f.interruptAll("urgent"), (error) => error === failure);
          assertAllAborted(f.ants);
          assert.deepEqual(
            f.ants.map((ant) => ant.status),
            ["running", "running"],
          );
          assert.equal(f.calls.length, 1);
          assert.deepEqual(f.calls[0], [
            "fixture-nest",
            "queen",
            7,
            "alarm",
            4,
            "中断广播：urgent（2 只蚁受影响）",
          ]);
        }
      },
    );

    await t.test(
      "target failures preserve order, aggregation and fatal type without stopping later requests",
      async () => {
        const first = new Error("controlled first target failure"),
          second = new Error("controlled second target failure"),
          fatal = new BusStorageError(new Error("controlled broadcast storage failure"));
        for (const { broadcast, outcomes } of [
          { broadcast: undefined, outcomes: [first, undefined] },
          { broadcast: undefined, outcomes: [first, second] },
          { broadcast: fatal, outcomes: [first, undefined] },
        ]) {
          const f = fixture(broadcast),
            attempted = [];
          const expected = [broadcast, ...outcomes].filter((error) => error !== undefined);
          await assert.rejects(
            f.interruptAll("urgent", async (id) => {
              attempted.push(id);
              const failure = outcomes[attempted.length - 1];
              if (failure !== undefined) throw failure;
            }),
            (error) => {
              if (expected.length === 1) assert.equal(error, first);
              else {
                const aggregate = broadcast === fatal ? error.cause : error;
                if (broadcast === fatal) {
                  assert.ok(error instanceof BusStorageError);
                  assert.notEqual(error, fatal);
                } else assert.ok(!(error instanceof BusStorageError));
                assert.ok(aggregate instanceof AggregateError);
                assertOriginalErrors(aggregate.errors, expected);
              }
              return true;
            },
          );
          assert.deepEqual(
            attempted,
            f.ants.map((ant) => ant.id),
          );
          assertAllAborted(f.ants);
          assert.deepEqual(
            f.ants.map((ant) => ant.status),
            outcomes.map((failure) => (failure === undefined ? "interrupted" : "running")),
          );
          assert.equal(
            f.calls.length,
            1 + outcomes.filter((failure) => failure === undefined).length,
          );
          assert.deepEqual(f.calls[0].slice(0, 5), ["fixture-nest", "queen", 7, "alarm", 4]);
          if (f.calls.length === 2)
            assert.deepEqual(f.calls[1].slice(0, 5), ["fixture-nest", "queen", 7, "alarm", 5]);
        }
        const f = fixture();
        assert.equal(await f.interruptAll("urgent"), 2);
        assertAllAborted(f.ants);
        assert.deepEqual(
          f.ants.map((ant) => ant.status),
          ["running", "running"],
        );
        assert.equal(f.calls.length, 1); // Request count is not a claim that targets physically stopped.
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed, errorURL].sort());
  } finally {
    try {
      assert.ok(
        owned.every((entry) => entry.settled),
        "Original group work still unknown",
      );
      assert.ok(queens.every((queen) => !queen.hasActiveWork));
      await Promise.all(owned.map((entry) => entry.observed));
      for (const queen of queens) queen.close();
      for (const queen of queens) await observe(queen.drain());
      assert.equal(intervals.size, 0);
    } catch (cause) {
      globalThis[Symbol.for("codant.fixture.ant-group.retained")] = {
        queens,
        owned,
        intervals,
        cause,
      };
      throw cause;
    } finally {
      Object.assign(globalThis, nativeTimers);
      hook.deregister();
    }
  }
});
