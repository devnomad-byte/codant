// DDD15 S2: actual pure control leaves; virtual timers and Bus only, no execution or persistence.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

function virtualClock() {
  const tasks = new Map();
  let now = 0,
    sequence = 0;
  function add(callback, delay, periodic) {
    assert.ok(Number.isFinite(delay) && delay > 0 && typeof callback === "function");
    const handle = {
      callback,
      at: now + delay,
      period: periodic ? delay : 0,
      order: sequence++,
      unrefs: 0,
      unref() {
        this.unrefs++;
        return this;
      },
    };
    tasks.set(handle, handle);
    return handle;
  }
  return {
    tasks,
    now: () => now,
    timers: {
      setTimeout: (fn, delay) => add(fn, delay, false),
      setInterval: (fn, delay) => add(fn, delay, true),
      clearTimeout: (handle) => tasks.delete(handle),
      clearInterval: (handle) => tasks.delete(handle),
    },
    async advance(ms) {
      const target = now + ms;
      let steps = 0;
      while (true) {
        const next = [...tasks.values()]
          .filter((item) => item.at <= target)
          .sort((a, b) => a.at - b.at || a.order - b.order)[0];
        if (next === undefined) break;
        assert.ok(++steps <= 64, "Virtual advancement must remain bounded");
        now = next.at;
        if (next.period === 0) tasks.delete(next);
        else next.at += next.period;
        next.callback();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

test("DDD15 current controller and Queen resources follow physical-completion contracts", async (t) => {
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
  const errorSource = new URL("bus/command-draft.ts", core).href;
  const errorUrl = errorSource + "?ddd15-s2-error-only";
  allowed.add(errorUrl);
  const state = { loaded: new Set(), denied: 0 };
  const retained = [];
  const nativeTimers = { setTimeout, setInterval, clearTimeout, clearInterval },
    nativeNow = Date.now;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        if (specifier === "node:crypto") return nextResolve(specifier, context);
        if (specifier === "zod") return { url: pathToFileURL(lockedZod).href, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (url === errorSource) return { url: errorUrl, shortCircuit: true };
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        state.denied++;
        throw new Error("Unaudited controller lifecycle import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited controller lifecycle source: " + url);
      state.loaded.add(url);
      let source;
      if (url === errorUrl) {
        // Isolate the actual error class; do not initialize or execute BusCommands.
        const classes = [
          ...readFileSync(new URL(errorSource), "utf8").matchAll(
            /^export class BusStorageError extends Error \{[\s\S]*?^\}/gm,
          ),
        ];
        assert.equal(classes.length, 1);
        source = classes[0][0];
      } else source = readFileSync(new URL(url), "utf8");
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(source, {
          mode: "transform",
          sourceUrl: url,
        }),
      };
    },
  });
  try {
    const { AntRegistry } = await import(new URL("ant/registry.ts", core));
    const { Mailbox } = await import(new URL("ant/mailbox.ts", core));
    const { QueenAnt } = await import(new URL("ant/queen.ts", core));
    const { interruptAnt } = await import(new URL("ant/interrupt.ts", core));

    async function fresh(body) {
      assert.equal(retained.length, 0, "An original unknown fixture blocks later work");
      const clock = virtualClock(),
        registry = new AntRegistry(),
        mailbox = new Mailbox();
      const owned = [],
        gates = [],
        contexts = [],
        controllers = [],
        retireable = new Set();
      const bus = {
        calls: [],
        handler: undefined,
        assertExecution(task, agent, generation) {
          assert.deepEqual([task, agent, generation], ["fixture-nest", "queen", 3]);
        },
        renew(task, agent, generation) {
          this.assertExecution(task, agent, generation);
        },
        deposit(...args) {
          this.calls.push(args);
          return this.handler?.(...args);
        },
        subscribe() {
          state.denied++;
          throw new Error("Bus subscriptions are outside this fixture");
        },
      };
      const modelClient = new Proxy(
        {},
        {
          get() {
            state.denied++;
            throw new Error("Model access is outside this fixture");
          },
        },
      );
      Object.assign(globalThis, clock.timers);
      Date.now = clock.now;
      const queen = new QueenAnt({
        registry,
        mailbox,
        bus,
        modelClient,
        taskId: "fixture-nest",
        generation: 3,
        onReap: async (ant, isCurrent) => {
          if (!retireable.has(ant) || ant.status !== "completed" || !isCurrent()) return false;
          registry.unregister(ant.id, "idle-timeout");
          return true;
        },
      });
      function own(promise) {
        const entry = { promise, settled: false, value: undefined, error: undefined };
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
        return entry;
      }
      const f = {
        clock,
        registry,
        mailbox,
        bus,
        queen,
        retireable,
        own,
        ant(status = "running", caste = "scout") {
          const ant = registry.register(caste);
          registry.setStatus(ant.id, status);
          controllers.push(ant.abortController);
          return ant;
        },
        context(ant) {
          const ctx = {
            antId: ant.id,
            controller: ant.abortController,
            registry,
            bus,
            taskId: "fixture-task",
            generation: 3,
          };
          contexts.push(ctx);
          return ctx;
        },
        gate() {
          let resolve, reject;
          const promise = new Promise((done, fail) => {
            resolve = done;
            reject = fail;
          });
          own(promise);
          gates.push(resolve);
          return { promise, resolve, reject };
        },
        async result(entry) {
          await flush();
          assert.equal(
            entry.settled,
            true,
            "Observe settlement before awaiting; never hang a test on a missing completion",
          );
          if (entry.error !== undefined) throw entry.error;
          return entry.value;
        },
      };
      let primary;
      try {
        try {
          await body(f);
        } catch (cause) {
          primary = cause;
        }
        assert.ok(
          owned.every((entry) => entry.settled),
          "Original work is still unknown; retained",
        );
        assert.equal(queen.hasActiveWork, false, "Do not close an active original reaper");
        await Promise.all(owned.map((entry) => entry.observed));
        queen.close();
        await own(queen.drain()).promise;
        assert.equal(clock.tasks.size, 0);
        for (const controller of controllers)
          assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      } catch (cause) {
        retained.push({ queen, clock, gates, contexts, owned, controllers, primary, cause });
        globalThis[Symbol.for("codant.fixture.ant-control.retained")] = retained;
        throw primary === undefined
          ? cause
          : new AggregateError([primary, cause], "Original failure and unresolved owner retained");
      } finally {
        Object.assign(globalThis, nativeTimers);
        Date.now = nativeNow;
      }
      if (primary !== undefined) throw primary;
    }

    await t.test(
      "requests abort without premature terminal state, preserving cooperative and no-hook outcomes",
      async () => {
        for (const status of ["completed", "failed"])
          await fresh(async (f) => {
            const ant = f.ant(),
              ctx = f.context(ant);
            let forced = 0;
            const entry = f.own(
              interruptAnt(ctx, "gentle", async () => {
                forced++;
              }),
            );
            assert.equal(ctx.controller.signal.aborted, true);
            assert.equal(ant.status, "running");
            assert.equal(f.clock.tasks.size, 3);
            await f.clock.advance(20);
            assert.equal(entry.settled, false);
            f.registry.setStatus(ant.id, status);
            await f.clock.advance(10);
            assert.equal(await f.result(entry), status);
            assert.equal(forced, 0);
            assert.equal(f.bus.calls.length, 0);
            assert.equal(f.clock.tasks.size, 1);
          });
        for (const [status, urgency] of [
          ["running", "gentle"],
          ["pending-init", "urgent"],
        ])
          await fresh(async (f) => {
            const ant = f.ant(status),
              entry = f.own(interruptAnt(f.context(ant), urgency));
            if (urgency === "gentle") {
              await f.clock.advance(99);
              assert.equal(entry.settled, false);
              assert.equal(ant.status, status);
              await f.clock.advance(1);
            }
            assert.equal(await f.result(entry), status);
            assert.equal(ant.status, status);
            assert.equal(f.bus.calls.length, 0);
            assert.equal(f.clock.tasks.size, 1);
          });
      },
    );

    await t.test(
      "awaits only an explicit forced completion and preserves its failure or a concurrent winner",
      async () => {
        await fresh(async (f) => {
          const ant = f.ant(),
            ctx = f.context(ant),
            gate = f.gate();
          let forced = 0;
          const entry = f.own(
            interruptAnt(ctx, "gentle", async (id) => {
              assert.equal(id, ant.id);
              forced++;
              await gate.promise;
            }),
          );
          await f.clock.advance(99);
          assert.equal(forced, 0);
          assert.equal(ant.status, "running");
          await f.clock.advance(1);
          assert.equal(forced, 1);
          assert.equal(entry.settled, false);
          assert.equal(ant.status, "running");
          assert.equal(f.bus.calls.length, 0);
          assert.equal(f.clock.tasks.size, 1);
          gate.resolve();
          assert.equal(await f.result(entry), "interrupted");
          assert.deepEqual(f.bus.calls[0].slice(0, 5), ["fixture-task", "queen", 3, "alarm", 5]);
          assert.equal(f.bus.calls.length, 1);
        });
        await fresh(async (f) => {
          const ant = f.ant(),
            error = new Error("controlled forced callback failure");
          const entry = f.own(
            interruptAnt(f.context(ant), "urgent", async () => {
              throw error;
            }),
          );
          await flush();
          assert.equal(entry.settled, true);
          assert.equal(entry.error, error);
          assert.equal(ant.status, "running");
          assert.equal(f.bus.calls.length, 0);
        });
        for (const winner of ["completed", "new-controller"])
          await fresh(async (f) => {
            const ant = f.ant(),
              ctx = f.context(ant),
              gate = f.gate();
            const entry = f.own(interruptAnt(ctx, "urgent", () => gate.promise));
            if (winner === "completed") f.registry.setStatus(ant.id, "completed");
            else f.registry.resetAbort(ant.id);
            gate.resolve();
            assert.equal(await f.result(entry), winner === "completed" ? "completed" : "running");
            assert.equal(f.bus.calls.length, 0);
            if (winner === "new-controller")
              assert.equal(ant.abortController.signal.aborted, false);
          });
      },
    );

    await t.test(
      "rejects stale controllers and releases waiters for terminal, unregistered, or throwing eligibility",
      async () => {
        for (const kind of ["terminal", "missing", "old-controller", "isCurrent"])
          await fresh(async (f) => {
            const ant = f.ant(),
              ctx = f.context(ant);
            if (kind === "terminal") f.registry.setStatus(ant.id, "completed");
            if (kind === "missing") f.registry.unregister(ant.id);
            if (kind === "old-controller") f.registry.resetAbort(ant.id);
            if (kind === "isCurrent") ctx.isCurrent = () => false;
            let forced = 0;
            const entry = f.own(
              interruptAnt(ctx, "urgent", async () => {
                forced++;
              }),
            );
            const expected =
              kind === "terminal" ? "completed" : kind === "missing" ? "shutdown" : "running";
            assert.equal(await f.result(entry), expected);
            assert.equal(ctx.controller.signal.aborted, false);
            assert.equal(forced, 0);
            assert.equal(f.bus.calls.length, 0);
          });
        for (const kind of ["new-controller", "unregistered", "isCurrent", "throwing"])
          await fresh(async (f) => {
            const ant = f.ant(),
              ctx = f.context(ant),
              error = new Error("controlled eligibility read failure");
            let enabled = true,
              throwing = false,
              forced = 0;
            ctx.isCurrent = () => {
              if (throwing) throw error;
              return enabled;
            };
            const entry = f.own(
              interruptAnt(ctx, "gentle", async () => {
                forced++;
              }),
            );
            if (kind === "new-controller") f.registry.resetAbort(ant.id);
            if (kind === "unregistered") f.registry.unregister(ant.id);
            if (kind === "isCurrent") enabled = false;
            if (kind === "throwing") throwing = true;
            await f.clock.advance(10);
            if (kind === "throwing") {
              await flush();
              assert.equal(entry.settled, true);
              assert.equal(entry.error, error);
            } else
              assert.equal(await f.result(entry), kind === "unregistered" ? "shutdown" : "running");
            assert.equal(forced, 0);
            assert.equal(f.clock.tasks.size, 1);
            assert.equal(f.bus.calls.length, 0);
          });
      },
    );

    await t.test(
      "compensates only pending spawn and owns exactly one reaper with existing protections",
      async () => {
        for (const started of [false, true])
          await fresh(async (f) => {
            const error = new Error("controlled deposit failure"),
              changes = [];
            const unsubscribe = f.registry.setOnChange((change) => changes.push(change));
            try {
              f.bus.handler = () => {
                if (started) f.registry.setStatus(f.registry.list()[0].id, "running");
                throw error;
              };
              assert.throws(
                () => f.queen.spawn("scout"),
                (actual) => actual === error,
              );
              assert.equal(f.registry.list().length, started ? 1 : 0);
              if (started) {
                assert.equal(f.registry.list()[0].status, "running");
                assert.ok(!changes.some((change) => change.kind === "unregistered"));
              } else {
                assert.equal(changes.at(-1).reason, "spawn-failed");
                assert.equal(f.registry.capacityOf("scout").slotsFree, true);
              }
            } finally {
              unsubscribe();
            }
          });
        await fresh(async (f) => {
          const expired = f.ant("completed", "worker"),
            running = f.ant("running", "worker");
          const unread = f.ant("completed", "soldier"),
            protectedAnt = f.ant("completed", "queen");
          f.mailbox.send("/queen", unread.agentPath, "retain unread", "queue");
          f.retireable.add(expired); // Only this declared no-resource RAM host fixture can retire.
          f.queen.startReaperCycle();
          const lease = [...f.clock.tasks.keys()].find((handle) => handle.period === 30000);
          const first = [...f.clock.tasks.keys()].find((handle) => handle.period === 60000);
          assert.ok(lease);
          assert.ok(first);
          assert.equal(first.unrefs, 1);
          f.queen.startReaperCycle();
          assert.equal(f.clock.tasks.size, 2);
          assert.equal(f.clock.tasks.has(lease), true);
          assert.equal(f.clock.tasks.has(first), false);
          const replacement = [...f.clock.tasks.keys()].find((handle) => handle !== lease);
          assert.equal(replacement.unrefs, 1);
          await f.clock.advance(360000);
          assert.equal(f.registry.get(expired.id), undefined);
          assert.equal(f.registry.get(running.id), running);
          assert.equal(f.registry.get(unread.id), unread);
          assert.equal(f.registry.get(protectedAnt.id), protectedAnt);
          assert.equal(f.mailbox.hasUnread(unread.agentPath), true);
          f.queen.stopReaper();
          f.queen.stopReaper();
          assert.equal(f.clock.tasks.size, 1);
          assert.equal(f.clock.tasks.has(lease), true);
        });
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    Object.assign(globalThis, nativeTimers);
    Date.now = nativeNow;
    hook.deregister();
  }
});
