// DDD14 S5: actual Queue/Scheduler/Pipeline/source; memory SQL and controlled IO only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("DDD14 jobs fence stale owners and retain work until actual settlement", async (t) => {
  const packages = new URL("../../packages/", import.meta.url);
  const core = new URL("core/src/", packages);
  const allowed = new Set(
    ["jobs", "compaction-trace", "scheduler", "pipeline", "session-source"].map(
      (name) => new URL(`memory/${name}.ts`, core).href,
    ),
  );
  const key = Symbol.for("codant.ddd14.job-ownership"),
    previous = globalThis[key];
  const original = { now: Date.now, set: globalThis.setInterval, clear: globalThis.clearInterval };
  const state = { denied: 0, loaded: new Set(), sources: new Map(), reads: [] };
  const databases = new Set(),
    queues = new Set(),
    tasks = new Set(),
    gates = new Set();
  const controllers = new Set(),
    timers = new Set(),
    timerHistory = [];
  const workspace = resolve("/.codant-virtual-ddd14-jobs/workspace");
  let now = 10_000_000;
  const deny = () => {
    state.denied++;
    throw new Error("Outside job ownership fixture");
  };
  const controller = () => {
    const value = new AbortController();
    controllers.add(value);
    return value;
  };
  function gate() {
    let release;
    const promise = new Promise((done) => {
      release = done;
    });
    const value = { promise, release };
    gates.add(value);
    return value;
  }
  function own(promise) {
    const outcome = promise.then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
    tasks.add(outcome);
    return outcome;
  }
  const success = (outcome) => {
    assert.equal(outcome.ok, true, outcome.error?.stack);
    return outcome.value;
  };
  const reached = (entry, task) =>
    Promise.race([
      entry.promise,
      task.then((outcome) => {
        throw new Error("Work settled before expected gate", { cause: outcome.error });
      }),
    ]);
  const turn = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  state.stat = async (path) => {
    assert.ok(state.sources.has(path));
    return { isFile: () => true };
  };
  state.read = async (path, options) => {
    assert.ok(state.sources.has(path));
    assert.equal(options.encoding, "utf8");
    assert.ok(options.signal instanceof AbortSignal);
    state.reads.push({ path, signal: options.signal });
    return state.sources.get(path);
  };
  state.scope = (root) => {
    assert.equal(root, workspace);
    return "fixture-project";
  };
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.job-ownership")];
    const deny=()=>{s.denied++;throw new Error("Outside job ownership fixture");};`;
  const replacements = new Map([
    ["node:fs", `${shared} export const existsSync=deny,mkdirSync=deny;`],
    [
      "node:fs/promises",
      `${shared}
      export const lstat=(...a)=>s.stat(...a),readFile=(...a)=>s.read(...a);
      export const mkdir=deny,writeFile=deny,appendFile=deny,rename=deny,rm=deny,copyFile=deny;`,
    ],
    ["node:module", `${shared} export const createRequire=deny;`],
    ["node:os", `${shared} export const homedir=deny;`],
    ["../bus/command-draft.js", "export class BusStorageError extends Error {}"],
    ["./workspace.js", `${shared} export const generateDiffReport=deny,logChange=deny;`],
    [
      "./store.js",
      `${shared}
      export const MEMORY_TYPES=["user","feedback","project","reference","skill","antibody"];
      export const projectScope=(root)=>s.scope(root),memoryCardId=deny,redactSecrets=deny;`,
    ],
  ]);
  const virtual = new Map(
    [...replacements].map(([name, source], i) => [
      name,
      { url: `codant:job-ownership:${i}`, source },
    ]),
  );
  const sources = new Map([...virtual.values()].map(({ url, source }) => [url, source]));
  globalThis[key] = state;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        const replacement = virtual.get(specifier);
        if (replacement) return { url: replacement.url, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        if (specifier !== "node:path" && specifier !== "node:crypto")
          throw new Error("Unaudited job ownership import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(packages.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited job ownership source: " + url);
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
  Date.now = () => now;
  globalThis.setInterval = (callback, delay) => {
    assert.equal(delay, 300_000);
    const timer = {
      callback,
      delay,
      unrefs: 0,
      unref() {
        this.unrefs++;
        return this;
      },
    };
    timers.add(timer);
    timerHistory.push(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    assert.ok(timers.has(timer));
    timers.delete(timer);
  };
  try {
    const { JobQueue, runMigrations } = await import(new URL("memory/jobs.ts", core));
    const { MemoryScheduler, MEMORY_JOB_KIND: kind } = await import(
      new URL("memory/scheduler.ts", core)
    );
    const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
    function queueFixture() {
      const db = new DatabaseSync(":memory:");
      databases.add(db);
      runMigrations(db);
      const fixture = { db, fault: undefined };
      const proxy = new Proxy(db, {
        get(target, name) {
          if (name === "prepare")
            return (sql) => {
              fixture.fault?.(sql);
              return target.prepare(sql);
            };
          const value = Reflect.get(target, name, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      fixture.queue = new JobQueue(proxy);
      queues.add(fixture.queue);
      fixture.row = (name, jobKind = kind) =>
        db.prepare("SELECT * FROM jobs WHERE kind=? AND job_key=?").get(jobKind, name);
      return fixture;
    }
    function registry() {
      const active = new Set(),
        removed = [],
        details = [];
      let count = 0,
        max = 0;
      return {
        active,
        removed,
        details,
        get max() {
          return max;
        },
        register(caste) {
          assert.equal(caste, "nurse");
          const id = `nurse-${++count}`;
          active.add(id);
          max = Math.max(max, active.size);
          return { id };
        },
        setStatus(id, status) {
          assert.ok(active.has(id));
          assert.equal(status, "running");
        },
        setDetail(id, detail) {
          assert.ok(active.has(id));
          details.push(detail);
        },
        unregister(id, reason) {
          assert.ok(active.has(id));
          active.delete(id);
          removed.push(reason);
        },
      };
    }
    function scheduler(f, processor, options = {}) {
      const signal = options.signal ?? controller().signal,
        ui = registry();
      const maintenance = {
        calls: 0,
        async pruneByUsage() {
          this.calls++;
          return 0;
        },
      };
      const value = new MemoryScheduler({
        queue: f.queue,
        processor,
        store: maintenance,
        registry: ui,
        signal,
        maxJobsPerTick: 1,
      });
      return { value, ui, maintenance };
    }

    await t.test(
      "actual Queue guards token/state/exact expiry and retains original retry/lease limits",
      () => {
        const f = queueFixture(),
          q = f.queue;
        q.enqueue(kind, "one");
        const first = q.claim(kind);
        assert.equal(first.status, "running");
        assert.equal(first.retry_remaining, 3);
        assert.equal(first.lease_until, now + 600_000);
        assert.deepEqual(first, f.row("one"));
        assert.equal(q.claim(kind), null);
        function stale(token) {
          const before = f.row("one");
          assert.equal(q.isCurrent(kind, "one", token), false);
          assert.equal(q.heartbeat(kind, "one", token), false);
          assert.equal(q.complete(kind, "one", token), false);
          assert.equal(q.fail(kind, "one", token), false);
          assert.equal(q.setWatermark(kind, "one", "bad", token), false);
          assert.deepEqual(f.row("one"), before);
        }
        stale("foreign-owner");
        now += 300_000;
        assert.equal(q.heartbeat(kind, "one", first.ownership_token), true);
        assert.equal(f.row("one").lease_until, now + 600_000);
        assert.equal(q.setWatermark(kind, "one", "kept", first.ownership_token), true);
        now = f.row("one").lease_until;
        stale(first.ownership_token);
        assert.equal(q.pendingCount(), 1);
        const current = q.claim(kind);
        assert.notEqual(current.ownership_token, first.ownership_token);
        assert.equal(current.input_watermark, "kept");
        stale(first.ownership_token);
        assert.equal(q.complete(kind, "one", current.ownership_token), true);
        assert.equal(f.row("one").ownership_token, null);
        assert.equal(f.row("one").lease_until, null);
        stale(current.ownership_token);
        q.enqueue(kind, "retry");
        for (const remaining of [2, 1, 0]) {
          const job = q.claim(kind);
          assert.equal(job.job_key, "retry");
          assert.equal(q.fail(kind, job.job_key, job.ownership_token), true);
          assert.equal(q.fail(kind, job.job_key, job.ownership_token), false);
          assert.equal(f.row("retry").retry_remaining, remaining);
          assert.equal(f.row("retry").status, remaining ? "pending" : "failed");
          assert.equal(f.row("retry").ownership_token, null);
          assert.equal(f.row("retry").lease_until, null);
        }
        assert.equal(q.claim(kind), null);
      },
    );

    await t.test(
      "actual Scheduler serializes ticks, renews ownership and waits for failed heartbeats to settle",
      async () => {
        const f = queueFixture(),
          entered = gate(),
          release = gate(),
          calls = [];
        let bAttempts = 0;
        const a = resolve("virtual-a"),
          b = resolve("virtual-b");
        const s = scheduler(f, {
          async listPending(dir) {
            calls.push(`list:${dir}`);
            return [dir === a ? "a.jsonl" : "b.jsonl"];
          },
          async processOne(name, dir, owner, job) {
            assert.equal(owner, undefined);
            job.assertCurrent();
            calls.push(`start:${dir}`);
            if (name === "a.jsonl") {
              entered.release();
              await release.promise;
            } else if (++bAttempts === 1) throw new Error("ordinary processing failure");
            return 0;
          },
        });
        const first = own(s.value.tick(a, false)),
          second = own(s.value.tick(b, true));
        await reached(entered, first);
        assert.deepEqual(calls, [`list:${a}`, `start:${a}`]);
        assert.equal(timers.size, 1);
        const timer = [...timers][0];
        assert.equal(timer.unrefs, 1);
        now += 300_000;
        timer.callback();
        assert.equal(f.row("a.jsonl").lease_until, now + 600_000);
        release.release();
        assert.deepEqual(success(await first), { enqueued: 1, done: 1, failed: 0, pruned: 0 });
        assert.deepEqual(success(await second), { enqueued: 1, done: 0, failed: 1, pruned: 0 });
        assert.equal(s.maintenance.calls, 1);
        assert.equal(f.row("b.jsonl").retry_remaining, 2);
        assert.equal(success(await own(s.value.tick(b, false))).done, 1);
        assert.equal(s.ui.max, 1);
        assert.equal(s.ui.active.size, 0);
        assert.equal(timers.size, 0);

        for (const failureKind of ["false", "sql"]) {
          const f = queueFixture(),
            entered = gate(),
            release = gate();
          let control,
            discoveries = 0,
            settled = false;
          const s = scheduler(f, {
            async listPending() {
              return discoveries++ === 0 ? ["held.jsonl"] : [];
            },
            async processOne(_name, _dir, _owner, job) {
              control = job;
              entered.release();
              await release.promise;
              return 0;
            },
          });
          const first = own(s.value.tick(a, false));
          first.then(() => {
            settled = true;
          });
          const next = own(s.value.tick(b, false));
          await reached(entered, first);
          const timer = [...timers][0],
            failure = new Error("fixture heartbeat SQL failure");
          if (failureKind === "false") {
            now = f.row("held.jsonl").lease_until;
            f.queue.claim(kind);
          } else
            f.fault = (sql) => {
              if (sql.startsWith("UPDATE jobs SET lease_until")) throw failure;
            };
          const before = f.row("held.jsonl");
          timer.callback();
          assert.equal(control.signal.aborted, true);
          await turn();
          assert.equal(settled, false);
          assert.equal(s.ui.active.size, 1);
          assert.equal(timers.size, 1);
          assert.equal(discoveries, 1);
          assert.deepEqual(f.row("held.jsonl"), before);
          release.release();
          const outcome = await first;
          assert.equal(outcome.ok, false);
          if (failureKind === "sql") assert.equal(outcome.error, failure);
          else assert.match(outcome.error.message, /续租失败/);
          assert.equal(success(await next).done, 0);
          assert.deepEqual(f.row("held.jsonl"), before);
          assert.equal(s.ui.active.size, 0);
          assert.equal(timers.size, 0);
          assert.deepEqual(s.ui.removed, ["failed", "completed"]);
          assert.equal(s.ui.details.filter((text) => text.includes("整理完成")).length, 1);
          f.fault = undefined;
        }
      },
    );

    await t.test(
      "actual Pipeline fences late models and waits for different controls on the same source",
      async () => {
        const answer = (value) => ({
          text: JSON.stringify(value),
          finishReason: "stop",
          toolCalls: [],
          usage: {},
        });
        const candidate = {
          title: "约定",
          type: "project",
          content: "保持现有项目的命名约定",
          importance: 7,
        };
        function pipelineFixture(name, replies) {
          const dir = resolve(`/.codant-virtual-ddd14-jobs/${name}`),
            path = join(dir, `${name}.jsonl`);
          const raw =
            [
              {
                role: "system",
                name: "codant_session_context",
                version: 1,
                workspaceRoot: workspace,
              },
              {
                role: "user",
                content: "请保持这个项目中现有而稳定的编码约定，并且不要擅自修改用户文件。",
              },
            ]
              .map((record) => JSON.stringify(record))
              .join("\r\n") + "\r\n";
          state.sources.set(path, raw);
          const marked = [],
            requests = [],
            controls = [],
            global = controller();
          const store = {
            root: "virtual-memory",
            writeEnabled: true,
            async listUnprocessed() {
              return [`${name}.jsonl`];
            },
            hasProcessed: () => false,
            markProcessed: (file) => marked.push(file),
            async consolidationCards(scope) {
              assert.equal(scope, "fixture-project");
              return [];
            },
            validateAutomatic: deny,
            saveAutomatic: deny,
            save: deny,
            update: deny,
            forget: deny,
            resolveConflict: deny,
            ratchet: deny,
          };
          const bound = { alias: "fixed-no-network" };
          const pipeline = new MemoryPipeline({
            store,
            signal: global.signal,
            modelClient: {
              async bind() {
                return bound;
              },
              adapterFor(model) {
                assert.equal(model, bound);
                return {
                  async complete(_model, request) {
                    assert.deepEqual(request.tools, []);
                    assert.ok(request.signal instanceof AbortSignal);
                    requests.push(request);
                    const reply = replies.shift();
                    assert.ok(reply, "unexpected model request");
                    return typeof reply === "function" ? reply(request) : answer(reply);
                  },
                };
              },
            },
          });
          const processor = {
            listPending: (sessions) => {
              assert.equal(sessions, dir);
              return pipeline.listPending(sessions);
            },
            processOne: (...args) => {
              controls.push(args[3]);
              return pipeline.processOne(...args);
            },
            runForSession: (...args) => {
              assert.equal(args[1], workspace);
              controls.push(args[2]);
              return pipeline.runForSession(...args);
            },
          };
          return { dir, path, raw, pipeline, processor, global, marked, requests, controls };
        }
        const normal = pipelineFixture("normal", [[]]),
          normalQueue = queueFixture();
        const normalScheduler = scheduler(normalQueue, normal.processor);
        assert.equal(success(await own(normalScheduler.value.tick(normal.dir, false))).done, 1);
        assert.deepEqual(normal.marked, ["normal.jsonl"]);

        const cancelEntered = gate(),
          cancelRelease = gate(),
          cancelledQueue = queueFixture();
        const cancelled = pipelineFixture("cancelled", [
          async () => {
            cancelEntered.release();
            await cancelRelease.promise;
            return answer([]);
          },
        ]);
        const cancelledScheduler = scheduler(cancelledQueue, cancelled.processor, {
          signal: cancelled.global.signal,
        });
        const cancelledTask = own(cancelledScheduler.value.tick(cancelled.dir, false));
        await reached(cancelEntered, cancelledTask);
        const reason = new Error("fixture shutdown while model pending");
        cancelled.global.abort(reason);
        assert.equal(cancelled.requests[0].signal.reason, reason);
        assert.equal(state.reads.find(({ path }) => path === cancelled.path).signal.reason, reason);
        cancelRelease.release();
        assert.equal((await cancelledTask).error, reason);
        assert.deepEqual(cancelled.marked, []);
        assert.equal(cancelledQueue.row("cancelled.jsonl").status, "running");

        const addEntered = gate(),
          addRelease = gate(),
          expiredQueue = queueFixture();
        const expired = pipelineFixture("expired", [
          [candidate],
          async () => {
            addEntered.release();
            await addRelease.promise;
            return answer({ ops: [{ op: "ADD", candidate }] });
          },
        ]);
        const expiredScheduler = scheduler(expiredQueue, expired.processor);
        const expiredTask = own(expiredScheduler.value.tick(expired.dir, false));
        await reached(addEntered, expiredTask);
        now = expiredQueue.row("expired.jsonl").lease_until;
        // Deliberately do not fire the timer: the synchronous current-owner gate must catch expiry.
        assert.equal(expired.controls[0].signal.aborted, false);
        addRelease.release();
        const expiredOutcome = await expiredTask;
        assert.equal(expiredOutcome.ok, false);
        assert.match(expiredOutcome.error.message, /归属已失效/);
        assert.equal(expired.controls[0].signal.aborted, true);
        assert.deepEqual(expired.marked, []);
        assert.equal(expired.requests.length, 2);
        assert.equal(state.denied, 0);

        const sharedEntered = gate(),
          sharedRelease = gate(),
          secondEntered = gate(),
          sharedQueue = queueFixture();
        const shared = pipelineFixture("shared", [
          async () => {
            sharedEntered.release();
            await sharedRelease.promise;
            return answer([]);
          },
          [],
        ]);
        const firstShutdown = controller();
        const firstScheduler = scheduler(sharedQueue, shared.processor, {
          signal: firstShutdown.signal,
        });
        const secondScheduler = scheduler(sharedQueue, {
          ...shared.processor,
          processOne: (...args) => {
            secondEntered.release();
            return shared.processor.processOne(...args);
          },
        });
        firstScheduler.value.enqueueExit("shared.jsonl", workspace);
        const first = own(firstScheduler.value.tick(shared.dir, false));
        await reached(sharedEntered, first);
        const same = own(
          shared.pipeline.processOne("shared.jsonl", shared.dir, workspace, shared.controls[0]),
        );
        const second = own(secondScheduler.value.tick(shared.dir, false));
        await reached(secondEntered, second);
        assert.equal(shared.controls.length, 2);
        assert.notEqual(shared.controls[0], shared.controls[1]);
        assert.equal(shared.requests.length, 1);
        assert.equal(state.reads.filter(({ path }) => path === shared.path).length, 1);
        const lost = new Error("fixture old source owner stopped");
        firstShutdown.abort(lost);
        await turn();
        assert.equal(shared.requests.length, 1);
        assert.deepEqual(shared.marked, []);
        sharedRelease.release();
        assert.equal((await first).error, lost);
        assert.equal((await same).error, lost);
        assert.equal(success(await second).done, 1);
        assert.equal(shared.requests.length, 2);
        assert.equal(state.reads.filter(({ path }) => path === shared.path).length, 2);
        assert.deepEqual(shared.marked, ["shared.jsonl"]);
        assert.equal(sharedQueue.row("shared.jsonl").status, "done");
        for (const fixture of [normal, cancelled, expired, shared])
          assert.equal(state.sources.get(fixture.path), fixture.raw);
        for (const s of [
          normalScheduler,
          cancelledScheduler,
          expiredScheduler,
          firstScheduler,
          secondScheduler,
        ])
          assert.equal(s.ui.active.size, 0);
        assert.equal(timers.size, 0);
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
    assert.ok(timerHistory.every(({ unrefs }) => unrefs === 1));
  } finally {
    for (const value of controllers) value.abort(new Error("fixture final settlement"));
    for (const value of gates) value.release();
    await Promise.allSettled([...tasks]);
    const failures = [];
    try {
      timers.clear();
      for (const queue of queues) {
        try {
          queue.close();
        } catch (error) {
          failures.push(error);
        }
      }
      for (const db of databases) {
        try {
          if (db.isOpen) db.close();
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      Date.now = original.now;
      globalThis.setInterval = original.set;
      globalThis.clearInterval = original.clear;
      try {
        hook.deregister();
      } finally {
        if (previous === undefined) delete globalThis[key];
        else globalThis[key] = previous;
      }
    }
    if (failures.length) throw new AggregateError(failures, "In-memory job fixture close failed");
  }
});
