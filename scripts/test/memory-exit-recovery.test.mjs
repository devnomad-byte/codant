import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

const EXIT = "memory-session-exit";
const empty = () => ({
  text: "[]",
  toolCalls: [],
  finishReason: "stop",
  usage: {},
  model: "fixture",
});
async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Exit-recovery fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function until(predicate) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error("Exit-recovery condition timed out");
    await new Promise((done) => setTimeout(done, 5));
  }
}

test("DDD12 S12: durable exit acceptance and owned recovery in retained fixtures", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url),
    api = new URL("../../packages/api/src/", import.meta.url);
  const [
    schedulerText,
    pipelineText,
    scoutText,
    connectionText,
    exitRpcText,
    startupText,
    chatText,
  ] = await Promise.all([
    readFile(new URL("memory/scheduler.ts", core), "utf8"),
    readFile(new URL("memory/pipeline.ts", core), "utf8"),
    ...["scout-memory", "connection", "session-lifecycle-rpc", "default-swarm", "chat"].map(
      (name) => readFile(new URL(name + ".ts", api), "utf8"),
    ),
  ]);
  // Every real runtime import is below the safety and production wiring gates.
  assert.match(
    schedulerText,
    /const pruned = pruneUsage\s*\?\s*await this\.#store\.pruneByUsage\(/,
  );
  assert.match(
    schedulerText,
    /this\.#queue\.claim\(EXIT_JOB_KIND\) \?\? this\.#queue\.claim\(MEMORY_JOB_KIND\)/,
  );
  assert.match(schedulerText, /if \(source\.version|source\.version !== 1/);
  assert.match(scoutText, /sweepMemories\(sessionsDir, false\)/);
  assert.doesNotMatch(scoutText, /#timers|setTimeout\(/);
  const processStart = pipelineText.indexOf("  async #processSource("),
    processEnd = pipelineText.indexOf("/** 会话静止", processStart);
  assert.ok(processStart > 0 && processEnd > processStart);
  assert.match(
    pipelineText.slice(processStart, processEnd),
    /if \(candidates !== undefined && candidates\.length > 0\)/,
  );
  assert.doesNotMatch(
    pipelineText.slice(processStart, processEnd),
    /\b(?:ratchet|forget|pruneByUsage)\s*\(/,
  );
  assert.match(connectionText, /new SessionLifecycleRequests\(/);
  assert.match(connectionText, /sessionLifecycle\.handle\(id, method, params\)/);
  const delegatedAt = connectionText.indexOf("sessionLifecycle.handle(id, method, params)");
  assert.ok(connectionText.indexOf("if (!drain.accepting) break;") < delegatedAt);
  assert.ok(connectionText.indexOf("else if (!initialized)") < delegatedAt);
  assert.match(connectionText, /get runtime\(\)\s*\{\s*return swarm\.scoutRuntime;/);
  const releaseStart = connectionText.indexOf("    releaseSession: (sessionId) => {"),
    releaseEnd = connectionText.indexOf("\n    },", releaseStart),
    release = connectionText.slice(releaseStart, releaseEnd);
  assert.ok(releaseStart > 0 && releaseEnd > releaseStart);
  assert.match(release, /if \(currentSessionId !== sessionId\) return;/);
  assert.match(release, /attachment\.dispose\(\)/);
  assert.match(release, /swarm\.sessionEvents\?\.unbind\(sessionWriter\)/);
  assert.match(release, /currentSessionId = undefined/);
  const exitStart = exitRpcText.indexOf("const entry = runtime.sessions.get?.("),
    exitEnd = exitRpcText.indexOf("(error) => o.failOperation", exitStart),
    exit = exitRpcText.slice(exitStart, exitEnd);
  assert.ok(exitStart > 0 && exitEnd > exitStart);
  const savedAt = exit.indexOf("await runtime.sessions.exit("),
    acceptedAt = exit.indexOf("await runtime.scheduleConsolidation?.("),
    ackAt = exit.indexOf("result: { ok: true }");
  assert.ok(savedAt >= 0 && acceptedAt > savedAt && ackAt > acceptedAt);
  assert.match(exit, /o\.releaseSession\(parsed\.data\.sessionId\)/);
  assert.match(exit, /o\.notifyStorageFailure\(error\)/);
  assert.match(exit, /会话已保存退出，记忆整理未确认受理/);
  assert.match(exit, /\{ cause: error \}/);
  assert.match(exit, /throw new Error\(/);
  assert.match(exitRpcText.slice(exitEnd), /\(error\) => o\.failOperation\(id, error\)/);
  assert.match(
    startupText,
    /void scoutRuntime\.sweepMemories\(join\(memoryDirBase, "sessions"\), false\)/,
  );
  assert.ok(
    startupText.indexOf("memory.restoreSettings()") < startupText.indexOf("new ScoutRuntime("),
  );
  assert.ok(
    startupText.indexOf("new ScoutRuntime(") <
      startupText.indexOf('sweepMemories(join(memoryDirBase, "sessions"), false)'),
  );
  assert.match(chatText, /channel\.call\("session\/exit", \{ sessionId \}\)\.catch/);
  assert.match(chatText, /会话退出未全部确认/);

  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore } = await import(new URL("memory/store.ts", core));
  const { JobQueue } = await import(new URL("memory/jobs.ts", core));
  const { MemoryScheduler, MEMORY_JOB_KIND } = await import(new URL("memory/scheduler.ts", core));
  const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
  const { ScoutMemory } = await import(new URL("scout-memory.ts", api));
  const { BusStorageError } = await import("codant:control-bus");

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-exit-recovery-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const store = new MemoryStore(root),
      sessions = join(root, "sessions"),
      pending = new Set(),
      releases = [],
      owners = [],
      requests = [],
      handlers = [],
      denied = [],
      registered = new Set(),
      registryCalls = [],
      fatal = [];
    let queue, queueDb;
    const adapter = new Proxy(store, {
      get(target, property) {
        if (["ratchet", "forget", "pruneByUsage", "resolveConflict"].includes(property))
          return () => {
            denied.push(property);
            throw new Error("Dangerous maintenance is outside exit-recovery tests");
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let serial = 0;
    const registry = {
      register(caste) {
        assert.equal(caste, "nurse");
        const id = `nurse-${++serial}`;
        registered.add(id);
        registryCalls.push(["register", id]);
        return { id };
      },
      setStatus(id, status) {
        assert.ok(registered.has(id));
        registryCalls.push(["status", id, status]);
      },
      setDetail(id, detail) {
        assert.ok(registered.has(id));
        registryCalls.push(["detail", id, detail]);
      },
      unregister(id, reason) {
        assert.ok(registered.delete(id));
        registryCalls.push(["unregister", id, reason]);
      },
    };
    const modelClient = {
      async bind() {
        return { alias: "fixture", model: "fixture" };
      },
      adapterFor() {
        return {
          complete: async (_bound, request) => {
            requests.push(request);
            return handlers.length ? handlers.shift()(request) : empty();
          },
        };
      },
    };
    function own(operation) {
      pending.add(operation);
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
      );
      const bounded = within(operation);
      void bounded.then(
        () => undefined,
        () => undefined,
      );
      return bounded;
    }
    function gate(value = empty()) {
      let resolve;
      const promise = new Promise((done) => {
        resolve = done;
      });
      releases.push(() => resolve(value));
      return { promise, resolve };
    }
    function owner(options = {}) {
      const memory = new ScoutMemory({
        bus: {},
        modelClient,
        memory: adapter,
        jobQueue: queue,
        registry,
        onFatal: (error) => fatal.push(error),
        ...options,
      });
      const item = { memory, expected: new Set() };
      owners.push(item);
      return item;
    }
    const rows = () =>
      queueDb
        .prepare("SELECT * FROM jobs ORDER BY created_at, job_key")
        .all()
        .map((value) => ({ ...value }));
    const scheduler = (options = {}) =>
      new MemoryScheduler({
        queue,
        store: adapter,
        processor: new MemoryPipeline({ store: adapter, modelClient }),
        registry,
        ...options,
      });
    async function source(id, { legacy = false, short = false, workspaceRoot = root } = {}) {
      const records = [
        ...(!legacy
          ? [
              {
                role: "system",
                name: "codant_session_context",
                version: 1,
                workspaceRoot,
              },
            ]
          : []),
        {
          role: "user",
          content: short ? "ok" : "请记住这个项目长期稳定的开发约定，原始历史必须保留。",
        },
      ];
      const path = join(sessions, `${id}.jsonl`),
        raw = Buffer.from(records.map((record) => JSON.stringify(record)).join("\n") + "\n");
      await writeFile(path, raw, { flag: "wx" });
      return { id, name: `${id}.jsonl`, path, raw };
    }
    let failure;
    const cleanupErrors = [];
    try {
      queue = JobQueue.open(root);
      queueDb = [...fixture.databases].at(-1);
      await mkdir(sessions);
      await body({
        root,
        sessions,
        store,
        queue,
        queueDb,
        rows,
        scheduler,
        source,
        owner,
        own,
        gate,
        requests,
        handlers,
        registryCalls,
        registered,
        fatal,
      });
      assert.deepEqual(denied, [], "even maintenance boundary replacements must remain uncalled");
    } catch (error) {
      failure = error;
    } finally {
      for (const release of releases) release();
      for (const item of owners) item.memory.stop();
      try {
        await within(Promise.allSettled([...pending]));
      } catch (error) {
        cleanupErrors.push(error);
      }
      for (const item of owners) {
        try {
          await within(item.memory.drain());
        } catch (error) {
          if (
            !(error instanceof AggregateError) ||
            error.errors.some((cause) => !item.expected.has(cause))
          )
            cleanupErrors.push(error);
        }
      }
      if (registered.size !== 0) cleanupErrors.push(new Error("Nurse registration leaked"));
      fixture.faults.clear();
      try {
        queue?.close();
        store.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      for (const database of fixture.databases) {
        try {
          if (database.isOpen) database.close();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      fixture.databases.clear();
      if (previous === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = previous;
      t.diagnostic("Retained exit-recovery fixture: " + root);
    }
    if (cleanupErrors.length)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "Exit-recovery cleanup failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
  }

  await t.test(
    "durable acceptance returns before the model and resumed legacy exits get independent owner jobs",
    () =>
      fresh(
        async ({ root, store, rows, source, owner, own, gate, handlers, requests, registered }) => {
          const item = await source("resumed", { legacy: true }),
            service = owner(),
            ready = gate(undefined),
            wait = gate();
          store.markProcessed(item.name);
          handlers.push(async () => {
            ready.resolve();
            return wait.promise;
          });
          await own(service.memory.scheduleConsolidation(item.id, root));
          assert.equal(rows().length, 1);
          const first = rows()[0],
            key = JSON.parse(first.job_key);
          assert.equal(first.kind, EXIT);
          assert.deepEqual(
            {
              version: key.version,
              name: key.name,
              workspaceRoot: key.workspaceRoot,
            },
            { version: 1, name: item.name, workspaceRoot: root },
          );
          assert.ok(key.requestId.length > 0);
          await own(ready.promise);
          assert.equal(service.memory.hasActiveWork, true);
          assert.equal(requests.length, 1);
          assert.deepEqual(requests[0].tools, []);
          assert.equal(rows()[0].status, "running");
          wait.resolve(empty());
          await until(() => !service.memory.hasActiveWork);
          assert.equal(rows()[0].status, "done");
          assert.equal(registered.size, 0);
          const added = Buffer.from(
            JSON.stringify({
              role: "user",
              content: "恢复后追加的新约定同样需要再次抽取。",
            }) + "\n",
          );
          await appendFile(item.path, added);
          await own(service.memory.scheduleConsolidation(item.id, root));
          await until(() => !service.memory.hasActiveWork);
          assert.equal(requests.length, 2);
          assert.equal(rows().length, 2);
          assert.ok(rows().every((job) => job.status === "done"));
          assert.notEqual(rows()[0].job_key, rows()[1].job_key);
          assert.deepEqual(await readFile(item.path), Buffer.concat([item.raw, added]));
        },
      ),
  );

  await t.test(
    "new service instances recover pending/expired work, discover stationary sources and share the twenty-job budget",
    () =>
      fresh(
        async ({
          root,
          sessions,
          store,
          queue,
          queueDb,
          rows,
          scheduler,
          source,
          owner,
          own,
          requests,
        }) => {
          const expired = await source("expired"),
            pending = await source("pending"),
            stationary = await source("stationary");
          const schedule = scheduler();
          schedule.enqueueExit(expired.name, root);
          const claimed = queue.claim(EXIT);
          assert.equal(claimed.status, "running");
          queueDb
            .prepare("UPDATE jobs SET lease_until = ? WHERE kind = ? AND job_key = ?")
            .run(Date.now() - 1, EXIT, claimed.job_key);
          schedule.enqueueExit(pending.name, root);
          // Only mtime is substituted; discovery and all source bytes/parsing stay actual.
          fixture.faults.set("stat:" + stationary.path, () => ({
            mtimeMs: Date.now() - 11 * 60_000,
          }));
          const previous = owner();
          previous.memory.stop();
          await own(previous.memory.drain());
          const restarted = owner({ jobQueue: new JobQueue(queueDb) });
          await own(restarted.memory.sweepMemories(sessions, false));
          assert.equal(requests.length, 3);
          assert.ok(rows().every((job) => job.status === "done"));
          for (const item of [expired, pending, stationary]) {
            assert.equal(store.hasProcessed(item.name), true);
            assert.deepEqual(await readFile(item.path), item.raw);
          }
          const exitSource = await source("budget-exit", { short: true }),
            legacySource = await source("budget-phase1", { short: true });
          for (let index = 0; index < 20; index++) schedule.enqueueExit(exitSource.name, root);
          queue.enqueue(MEMORY_JOB_KIND, legacySource.name);
          const report = await own(schedule.tick(sessions, false));
          assert.equal(report.done, 20);
          assert.equal(report.failed, 0);
          assert.equal(report.pruned, 0);
          assert.equal(
            rows().find((job) => job.kind === MEMORY_JOB_KIND && job.job_key === legacySource.name)
              .status,
            "pending",
          );
          assert.equal((await own(schedule.tick(sessions, false))).done, 1);
          assert.equal(
            requests.length,
            3,
            "budget fixtures use the legitimate short-source quality gate",
          );
          const foreign = await source("owner-conflict");
          schedule.enqueueExit(foreign.name, join(root, "other-project"));
          const mismatch = await own(scheduler({ maxJobsPerTick: 1 }).tick(sessions, false));
          assert.equal(mismatch.done, 0);
          assert.equal(mismatch.failed, 1);
          assert.equal(store.hasProcessed(foreign.name), false);
          assert.equal(requests.length, 3);
          assert.deepEqual(await readFile(foreign.path), foreign.raw);
        },
      ),
  );

  await t.test(
    "write off leaves pending work and stop waits for late model settlement without marking done",
    () =>
      fresh(
        async ({
          root,
          sessions,
          store,
          rows,
          scheduler,
          source,
          owner,
          own,
          gate,
          handlers,
          requests,
          registered,
          registryCalls,
        }) => {
          const item = await source("stopped"),
            service = owner();
          scheduler().enqueueExit(item.name, root);
          await own(store.setEnabled(false));
          await own(service.memory.sweepMemories(sessions, false));
          await own(service.memory.scheduleConsolidation(item.id, root));
          assert.equal(rows().length, 1);
          assert.equal(rows()[0].status, "pending");
          assert.equal(requests.length, 0);
          await own(service.memory.setEnabled(true));
          const ready = gate(undefined),
            wait = gate();
          handlers.push(async () => {
            ready.resolve();
            return wait.promise;
          });
          const outgoing = own(service.memory.sweepMemories(sessions, false)).catch(
            (error) => error,
          );
          await own(ready.promise);
          assert.equal(rows()[0].status, "running");
          service.memory.stop();
          const reason = requests[0].signal.reason;
          assert.ok(reason instanceof Error);
          await assert.rejects(
            own(service.memory.scheduleConsolidation("stopped-again", root)),
            (error) => error === reason,
          );
          assert.equal(rows().length, 1);
          assert.equal(requests.length, 1);
          let settled = false;
          void outgoing.then(() => {
            settled = true;
          });
          await Promise.resolve();
          assert.equal(settled, false);
          wait.resolve(empty());
          assert.equal(await outgoing, reason);
          assert.equal(rows()[0].status, "running");
          assert.equal(store.hasProcessed(item.name), false);
          assert.equal(registered.size, 0);
          assert.ok(registryCalls.some((call) => call[0] === "unregister" && call[2] === "failed"));
          assert.deepEqual(await readFile(item.path), item.raw);
        },
      ),
  );

  await t.test(
    "model and enqueue causes remain failures; invalid exit metadata never becomes file work",
    () =>
      fresh(
        async ({
          root,
          sessions,
          store,
          queue,
          queueDb,
          rows,
          scheduler,
          source,
          owner,
          own,
          handlers,
          requests,
          fatal,
        }) => {
          const item = await source("failure"),
            service = owner(),
            modelFailure = new BusStorageError("fixture model storage failure", {
              cause: new Error("original storage cause"),
            });
          service.expected.add(modelFailure);
          handlers.push(async () => {
            throw modelFailure;
          });
          await own(service.memory.scheduleConsolidation(item.id, root));
          await until(() => !service.memory.hasActiveWork);
          assert.deepEqual(fatal, [modelFailure]);
          assert.equal(rows()[0].status, "running");
          assert.equal(store.hasProcessed(item.name), false);
          await assert.rejects(
            own(service.memory.drain()),
            (error) => error.cause === modelFailure && error.errors.includes(modelFailure),
          );
          const narrow = scheduler({ maxJobsPerTick: 1 }),
            before = rows().length;
          assert.throws(() => narrow.enqueueExit("../outside.jsonl", root), /来源无效/);
          assert.throws(() => narrow.enqueueExit("normal.jsonl", "relative-root"), /来源无效/);
          assert.equal(rows().length, before);
          const bad = JSON.stringify({
            version: 2,
            requestId: "invalid",
            name: "normal.jsonl",
            workspaceRoot: root,
          });
          queue.enqueue(EXIT, bad);
          const readCount = fixture.calls.filter((value) => value.startsWith("readFile:")).length;
          const invalid = await own(narrow.tick(sessions, false));
          assert.equal(invalid.done, 0);
          assert.equal(invalid.failed, 1);
          assert.equal(
            fixture.calls.filter((value) => value.startsWith("readFile:")).length,
            readCount,
          );
          assert.notEqual(rows().find((job) => job.job_key === bad).status, "done");
          queueDb.exec(
            "CREATE TRIGGER fixture_enqueue_failure BEFORE INSERT ON jobs WHEN NEW.kind = 'memory-session-exit' BEGIN SELECT RAISE(ABORT, 'fixture enqueue denied'); END;",
          );
          const sqlOwner = owner(),
            count = rows().length;
          const sqlError = await own(sqlOwner.memory.scheduleConsolidation(item.id, root)).catch(
            (error) => error,
          );
          assert.ok(sqlError instanceof Error);
          assert.match(sqlError.message, /fixture enqueue denied/);
          sqlOwner.expected.add(sqlError);
          assert.equal(rows().length, count);
          await assert.rejects(own(sqlOwner.memory.drain()), (error) =>
            error.errors.includes(sqlError),
          );
          const unavailable = owner({ jobQueue: undefined });
          const missing = await own(unavailable.memory.scheduleConsolidation(item.id, root)).catch(
            (error) => error,
          );
          assert.match(missing.message, /持久整理队列不可用/);
          unavailable.expected.add(missing);
          assert.equal(requests.length, 1);
          assert.deepEqual(await readFile(item.path), item.raw);
        },
      ),
  );

  await t.test(
    "actual session hook and Ink show partial exit feedback without a server or bootstrap",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "codant-ddd12-exit-frames-")),
        previous = new Map(
          ["DEV", "NO_COLOR", "FORCE_COLOR"].map((name) => [name, process.env[name]]),
        );
      Object.assign(process.env, {
        DEV: "false",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      });
      try {
        const { renderAudit } = await import("./fixtures/session-feedback-render-loader.mjs");
        const { createElement } = await import("react"),
          { render } = await import("ink");
        const { useDaemonSessions } = await import("../../packages/cli/src/tui/daemon-sessions.ts");
        const { TuiView, fitScreenModel } = await import("../../packages/cli/src/tui/view.tsx");
        const { computeLayout } = await import("../../packages/cli/src/tui/layout.ts");
        for (const action of ["exit", "new"]) {
          const chunks = [],
            errors = [],
            calls = [],
            accepted = new Set(),
            feedback = "会话已保存退出，记忆整理未确认受理：fixture enqueue denied",
            messages = [],
            state = {
              status: "connected",
              sessionId: "saved-session",
              model: "fixture",
              permissionMode: "plan",
              busy: false,
              phase: undefined,
              reconnectAttempt: 0,
              elapsedMs: 0,
            },
            refs = {
              clientRef: { current: undefined },
              sessionIdRef: { current: state.sessionId },
              sessionChangeRef: { current: undefined },
              busyRef: { current: false },
              requestInFlightRef: { current: false },
              onEventRef: {
                current(event) {
                  if (event.kind === "system")
                    messages.push({
                      id: messages.length + 1,
                      at: new Date(0),
                      text: event.text,
                    });
                },
              },
            };
          const client = {
            connected: true,
            async sessionExit(id) {
              calls.push(["exit", id]);
              throw new Error(feedback);
            },
            async sessionStart() {
              calls.push(["start"]);
              return { sessionId: "new-session" };
            },
          };
          refs.clientRef.current = client;
          let controller, app;
          const options = {
            ...refs,
            updateState(partial) {
              Object.assign(state, partial);
              refs.sessionIdRef.current = state.sessionId;
            },
            setBusy(phase) {
              state.busy = phase !== undefined;
              state.phase = phase;
              refs.busyRef.current = state.busy;
            },
            discardDelta() {},
            resetSender() {},
            drainQueue() {},
          };
          function Harness() {
            controller = useDaemonSessions(options);
            return createElement(TuiView, {
              accent: undefined,
              model: fitScreenModel({
                layout: computeLayout({
                  columns: 120,
                  rows: 40,
                  hasMessages: true,
                }),
                ascii: true,
                brandFrame: 0,
                cwd: root,
                version: "fixture",
                probe: { status: "ok" },
                daemon: state,
                messages,
                messageScroll: 0,
                draftLines: [{ text: "" }],
                cursorVisual: { row: 0, column: 0 },
                pasteMode: false,
                mentionPanel: undefined,
                approval: undefined,
                helpOpen: false,
                helpScroll: 0,
                statusOpen: false,
                contextOpen: false,
                contextData: undefined,
                compactCount: undefined,
                memoryOpen: false,
                sessionsOpen: false,
                sessionList: [],
                sessionCursor: 0,
                swarm: undefined,
                exitConfirm: false,
                screenReader: false,
              }),
            });
          }
          const stream = (target) =>
              Object.assign(
                new Writable({
                  write(chunk, _encoding, done) {
                    target.push(String(chunk));
                    done();
                  },
                }),
                { columns: 120, rows: 40, isTTY: false },
              ),
            stdout = stream(chunks),
            stderr = stream(errors),
            stdin = Object.assign(new PassThrough(), { isTTY: false });
          stdin.setRawMode = () => {
            throw new Error("Native terminal use is forbidden");
          };
          try {
            app = render(createElement(Harness), {
              stdout,
              stderr,
              stdin,
              debug: true,
              interactive: false,
              patchConsole: false,
              exitOnCtrlC: false,
              alternateScreen: false,
              kittyKeyboard: { mode: "disabled" },
              isScreenReaderEnabled: false,
              concurrent: false,
            });
            await within(app.waitUntilRenderFlush());
            const operation =
              action === "exit" ? controller.exitSession() : controller.newSession();
            accepted.add(operation);
            void operation.then(
              () => accepted.delete(operation),
              () => accepted.delete(operation),
            );
            if (action === "exit") await assert.rejects(within(operation), /会话退出未全部确认/);
            else await within(operation);
            chunks.length = 0;
            app.rerender(createElement(Harness));
            await within(app.waitUntilRenderFlush());
            const frame = chunks.join(""),
              visible = frame.replace(/\s+/g, "");
            const prefix =
              action === "exit" ? "会话操作未全部完成" : "已切换会话，但旧会话退出操作未全部完成";
            assert.ok(visible.includes(prefix));
            assert.ok(visible.includes("会话已保存退出，记忆整理未确认受理"));
            assert.doesNotMatch(visible, /当前会话未变更|旧会话保存失败/);
            assert.equal(errors.join(""), "");
            assert.equal(state.sessionId, action === "exit" ? "saved-session" : "new-session");
            assert.equal(refs.requestInFlightRef.current, false);
            assert.equal(calls.filter((call) => call[0] === "exit").length, 1);
            await writeFile(join(root, action + "-partial-frame.txt"), frame, {
              flag: "wx",
            });
          } finally {
            try {
              await within(Promise.allSettled([...accepted]));
            } finally {
              try {
                if (app) {
                  app.unmount();
                  await within(app.waitUntilExit());
                }
              } finally {
                stdin.destroy();
                stdout.destroy();
                stderr.destroy();
              }
            }
          }
        }
        assert.equal(renderAudit.terminalFallbacks, 0);
        t.diagnostic("Retained actual Ink frames: " + root);
      } finally {
        for (const [name, value] of previous) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    },
  );
});
