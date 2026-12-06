// DDD24 B/C3: business owners and algorithms remain the actual production sources.
import assert from "node:assert/strict";
import { createExecIoStreams } from "./exec-io-streams.mjs";

export async function assembleExecIntegration(fixture) {
  const { ports, files, peer, load, clone, setProcess, nativePorts } = fixture;
  const { guard } = ports;
  const streams = createExecIoStreams(ports);
  const writes = (raw) => {
    const original = streams.writable();
    return {
      ...original,
      write: guard((value, encodingOrCallback, callback) => {
        const complete = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        assert.ok(
          encodingOrCallback === undefined ||
            encodingOrCallback === "utf8" ||
            typeof encodingOrCallback === "function",
        );
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
        ports.bytes(bytes, 32768);
        return original.write(
          bytes,
          complete ??
            guard((error) => {
              if (error) throw error;
            }),
        );
      }),
      original,
      raw,
    };
  };
  const stdout = writes("stdout"),
    stderr = writes("stderr"),
    stdin = streams.readable({ isTTY: false });
  let currentProcess = ports.makeProcess(
    [],
    { stdin, stdout, stderr },
    "/exec-integration/project",
  );
  setProcess(currentProcess);
  const plans = [],
    requests = [],
    bodies = [];
  const planModel = guard((plan) => {
    assert.ok(plans.length < 32);
    assert.ok(typeof plan.reply === "string" && Buffer.byteLength(plan.reply) <= 1024 * 1024);
    assert.ok(
      Object.keys(plan).every((key) =>
        ["reply", "calls", "finish", "gate", "closeGate"].includes(key),
      ),
    );
    for (const key of ["gate", "closeGate"])
      if (plan[key] !== undefined) assert.ok(ports.state.gates.has(plan[key]));
    if (plan.calls !== undefined) {
      assert.ok(Array.isArray(plan.calls) && plan.calls.length <= 4);
      for (const call of plan.calls) {
        assert.ok(typeof call.name === "string" && call.name.length <= 128);
        ports.bytes(call.arguments, 65536);
      }
    }
    assert.ok(plan.finish === undefined || ["stop", "length", "tool_calls"].includes(plan.finish));
    plans.push(plan);
  });
  const fetchImpl = guard(async (url, init) => {
    assert.equal(url, "http://fixture.invalid/v1/chat/completions");
    assert.equal(init.method, "POST");
    ports.bytes(init.body, 8 * 1024 * 1024);
    assert.ok(requests.length < 32 && plans.length > 0);
    const request = JSON.parse(init.body),
      plan = plans.shift();
    assert.ok(["fixture-default", "fixture-alternate"].includes(request.model));
    assert.equal(init.headers.authorization, undefined);
    requests.push(request);
    ports.observe("models", {
      model: request.model,
      stream: request.stream,
      images: JSON.stringify(request.messages).includes("data:image/"),
    });
    const calls = plan.calls?.map((call, index) => ({
      index,
      id: "ordinary-call-" + requests.length + "-" + index,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
    const finish = plan.finish ?? (calls?.length ? "tool_calls" : "stop");
    const payload = {
      model: request.model,
      choices: [
        {
          message: {
            role: "assistant",
            content: plan.reply,
            ...(calls === undefined ? {} : { tool_calls: calls }),
          },
          finish_reason: finish,
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    };
    if (!request.stream) {
      if (plan.gate !== undefined) await plan.gate.promise;
      return {
        ok: true,
        status: 200,
        headers: { get: guard(() => null) },
        json: guard(async () => clone(payload)),
        text: guard(async () => JSON.stringify(payload)),
        body: {
          cancel: guard(async () => {
            if (plan.closeGate !== undefined) await plan.closeGate.promise;
          }),
        },
      };
    }
    const data =
      "data: " +
      JSON.stringify({
        model: request.model,
        choices: [
          {
            delta: { content: plan.reply, ...(calls === undefined ? {} : { tool_calls: calls }) },
            finish_reason: finish,
          },
        ],
        usage: payload.usage,
      }) +
      "\n\ndata: [DONE]\n\n";
    const bytes = Buffer.from(data, "utf8"),
      chunks = [];
    assert.ok(bytes.length <= 2 * 1024 * 1024);
    for (let offset = 0; offset < bytes.length; offset += 32768)
      chunks.push(Uint8Array.from(bytes.subarray(offset, offset + 32768)));
    assert.ok(chunks.length <= 64);
    let used = 0,
      cancelled = false,
      released = false,
      pending,
      cancelCapability,
      cancelRead;
    const cancelledRead = new Promise((resolve) => {
      cancelRead = resolve;
    });
    const row = {
      get closed() {
        return cancelled && released;
      },
      get pending() {
        return pending !== undefined;
      },
      request,
    };
    bodies.push(row);
    const reader = {
      read: guard(() => {
        assert.equal(released, false);
        assert.equal(pending, undefined);
        const operation = Promise.resolve().then(async () => {
          if (used === 0 && plan.gate !== undefined && !cancelled)
            await Promise.race([plan.gate.promise, cancelledRead]);
          if (cancelled) throw new DOMException("Original model body cancelled", "AbortError");
          return used < chunks.length
            ? { done: false, value: chunks[used++] }
            : { done: true, value: undefined };
        });
        const capability = ports.ownJob(operation, "original raw model read");
        pending = capability;
        void capability.then(
          () => {
            if (pending === capability) pending = undefined;
          },
          () => {
            if (pending === capability) pending = undefined;
          },
        );
        return capability;
      }),
      cancel: guard((reason) => {
        cancelCapability ??= ports.ownJob(
          Promise.resolve().then(async () => {
            cancelled = true;
            cancelRead(reason);
            if (plan.closeGate !== undefined) await plan.closeGate.promise;
          }),
          "original raw model cancel",
        );
        return cancelCapability;
      }),
      releaseLock: guard(() => {
        assert.equal(pending, undefined);
        assert.equal(cancelled, true);
        released = true;
      }),
    };
    let acquired = false;
    const body = {
      getReader: guard(() => {
        assert.equal(acquired, false);
        acquired = true;
        return reader;
      }),
      cancel: reader.cancel,
    };
    return {
      ok: true,
      status: 200,
      headers: { get: guard(() => null) },
      body,
      text: guard(async () => data),
    };
  });
  const journal = await load("packages/core/src/bus/journal.ts");
  const audit = await load("packages/core/src/bus/audit-event.ts");
  const submissions = await load("packages/core/src/bus/session-submission.ts");
  const delegations = await load("packages/core/src/bus/delegation-facts.ts");
  const busModule = await load("packages/core/src/bus/bus.ts");
  const clockModule = await load("packages/core/src/bus/clock.ts");
  const modelModule = await load("packages/core/src/model/client.ts");
  const registryModule = await load("packages/core/src/ant/registry.ts");
  const scoutModule = await load("packages/api/src/scout.ts");
  const eventModule = await load("packages/api/src/session-events.ts");
  const runtimeModule = await load("packages/api/src/exec-runtime.ts");
  const transferModule = await load("packages/api/src/exec-transfer.ts");
  const connectionModule = await load("packages/api/src/connection.ts");
  const storage = {
    journal: [],
    events: [],
    projections: new Map(),
    rowids: new Map(),
    connections: [],
  };
  const key = (kind, id) => JSON.stringify([kind, id]);
  const openStore = guard(() => {
    assert.ok(storage.connections.length < 4);
    let open = true,
      claimed = false,
      reads = 0,
      commits = 0;
    const check = guard(() => {
      assert.equal(open, true);
      assert.ok(++reads <= 8192);
    });
    const page = guard((start, limit, minimum) => {
      assert.ok(Number.isSafeInteger(start) && start >= minimum);
      assert.ok(Number.isInteger(limit) && limit > 0 && limit <= 1024);
    });
    const store = {
      get isOpen() {
        return open;
      },
      get watermarks() {
        check();
        return clone({ lastJournalSeq: storage.journal.length, lastBusSeq: storage.events.length });
      },
      claimOwnership: guard(() => {
        check();
        assert.equal(claimed, false);
        claimed = true;
      }),
      getProjection: guard((kind, id) => {
        check();
        assert.ok(["task", "agent", "signal"].includes(kind));
        const row = storage.projections.get(key(kind, id));
        return row === undefined ? undefined : clone(row);
      }),
      scanProjections: guard((kind, after, limit) => {
        check();
        page(after, limit, 0);
        assert.ok(["task", "agent", "signal"].includes(kind));
        return clone(
          [...storage.projections.values()]
            .filter(
              (row) => row.kind === kind && storage.rowids.get(key(kind, row.value.id)) > after,
            )
            .sort(
              (a, b) =>
                storage.rowids.get(key(a.kind, a.value.id)) -
                storage.rowids.get(key(b.kind, b.value.id)),
            )
            .slice(0, limit)
            .map((projection) => ({
              rowid: storage.rowids.get(key(kind, projection.value.id)),
              projection,
            })),
        );
      }),
      readJournal: guard((start, limit) => {
        check();
        page(start, limit, 1);
        return clone(storage.journal.slice(start - 1, start - 1 + limit));
      }),
      readEvents: guard((start, limit) => {
        check();
        page(start, limit, 1);
        return clone(storage.events.slice(start - 1, start - 1 + limit));
      }),
      append: guard((input) => {
        check();
        assert.equal(claimed, true);
        const value = typeof input === "function" ? input() : input;
        assert.ok(value && typeof value.command === "string" && value.command.length <= 256);
        assert.ok(Number.isSafeInteger(value.recordedAt) && value.recordedAt >= 0);
        ports.bytes(JSON.stringify(value), 1024 * 1024);
        const facts = journal.parseFactBatch(clone({ schemaVersion: 1, facts: value.facts })).facts;
        const envelopes = value.events.map((event) => audit.parseAuditEnvelope(event));
        if (facts.length === 0 && envelopes.length === 0) return undefined;
        assert.ok(++commits <= 512);
        submissions.validateSessionSubmissionBatch(
          facts,
          [...storage.projections.values()]
            .filter((row) => row.kind === "task")
            .map((row) => row.value),
        );
        delegations.validateDelegationCommandFacts(
          facts,
          (id) => store.getProjection("task", id)?.value,
          value.command,
        );
        const journalSeq = storage.journal.length + 1;
        const rows = journal.projectFacts(
          facts,
          store.getProjection,
          value.recordedAt,
          value.command,
          journalSeq,
        );
        const events = envelopes.map((event, index) =>
          clone({ ...event, seq: storage.events.length + index + 1 }),
        );
        assert.ok(storage.journal.length < 512 && storage.events.length + events.length <= 4096);
        const entry = clone({
          schemaVersion: 1,
          journalSeq,
          recordedAt: value.recordedAt,
          command: value.command,
          facts,
        });
        storage.journal.push(entry);
        storage.events.push(...events);
        for (const row of rows) {
          const identity = key(row.kind, row.value.id);
          if (!storage.rowids.has(identity)) {
            assert.ok(storage.rowids.size < 512);
            storage.rowids.set(identity, storage.rowids.size + 1);
          }
          storage.projections.set(identity, clone(row));
        }
        return clone({ journalSeq, lastBusSeq: storage.events.length, projections: rows, events });
      }),
      close: guard(() => {
        open = false;
      }),
    };
    storage.connections.push(store);
    return store;
  });
  const configFile = "/exec-integration/state/config.toml";
  files.seed(
    configFile,
    'default_model="default"\n[providers.fixture]\ntype="openai-chat-completions"\nbase_url="http://fixture.invalid/v1"\nauth="none"\nrequest_max_retries=0\nstream_idle_timeout_ms=300000\n[models.default]\nprovider="fixture"\nmodel="fixture-default"\ncontext_window=131072\nmax_output_tokens=2048\ncapabilities=["tool_use","streaming"]\n[models.alternate]\nprovider="fixture"\nmodel="fixture-alternate"\ncontext_window=131072\nmax_output_tokens=2048\ncapabilities=["tool_use","streaming"]\n',
  );
  const modelClient = new modelModule.ModelClient({
    configFile,
    authFile: "/exec-integration/state/auth.json",
    fetchImpl,
  });
  const hosts = [];
  const startHost = guard(() => {
    assert.ok(hosts.length < 4);
    const store = openStore(),
      clock = new clockModule.FakeClock(1000000),
      bus = new busModule.PheromoneBus(clock, { store });
    const registry = new registryModule.AntRegistry(),
      events = new eventModule.SessionEventRouter();
    const observed = [];
    registry.setOnChange(
      guard((event) => {
        assert.ok(observed.length < 128);
        observed.push({
          kind: event.kind,
          id: event.ant.id,
          caste: event.ant.caste,
          status: event.ant.status,
        });
      }),
    );
    const runtime = new scoutModule.ScoutRuntime({
      bus,
      modelClient,
      registry,
      dataDir: "/exec-integration/state",
      createSink: guard((id) => events.sinkFor(id)),
      onFatal: guard((error) => {
        ports.observe("receipts", { fatal: String(error).slice(0, 256) });
      }),
    });
    const exec = new runtimeModule.ExecRuntime({
      runtime,
      bus,
      modelClient,
      registry,
      events,
      store,
      root: "/exec-integration/state",
    });
    const pool = new transferModule.ExecTransferPool();
    const host = {
      store,
      clock,
      bus,
      registry,
      events,
      runtime,
      exec,
      pool,
      observed,
      closed: false,
    };
    const close = guard(() => {
      if (!host.closed) {
        exec.stop();
        runtime.stop();
      }
    });
    const drain = guard(async () => {
      if (host.closed) {
        assert.equal(store.isOpen, false);
        assert.equal(registry.list().length, 0);
        return;
      }
      await exec.drain();
      await runtime.drain();
      await exec.drain();
      assert.equal(exec.hasActiveWork, false);
      assert.equal(runtime.hasActiveWork(), false);
      assert.equal(registry.list().length, 0);
      pool.close();
      assert.equal(pool.retainedBytes, 0);
      store.close();
      host.closed = true;
    });
    ports.ownOwner(exec, close, drain, "original Exec Scout Session Worker Bus owners");
    hosts.push(host);
    return host;
  });
  let currentHost = startHost();
  peer.setAccept(
    guard((socket) =>
      connectionModule.acceptConnection(
        socket,
        "original-daemon-instance",
        {
          bus: currentHost.bus,
          modelClient,
          scoutRuntime: currentHost.runtime,
          sessionEvents: currentHost.events,
          execRuntime: currentHost.exec,
          execTransfers: currentHost.pool,
        },
        { drainTimeoutMs: 30000 },
      ),
    ),
  );
  const coldHost = guard(async () => {
    const previous = currentHost;
    previous.exec.stop();
    previous.runtime.stop();
    await previous.exec.drain();
    await previous.runtime.drain();
    await previous.exec.drain();
    previous.pool.close();
    previous.store.close();
    previous.closed = true;
    currentHost = startHost();
    return currentHost;
  });
  const cliProcess = guard((args, options = {}) => {
    const input = streams.readable({ isTTY: options.isTTY ?? false }),
      output = writes("stdout"),
      diagnostic = writes("stderr");
    currentProcess = ports.makeProcess(
      args,
      { stdin: input, stdout: output, stderr: diagnostic },
      "/exec-integration/project",
    );
    setProcess(currentProcess);
    return {
      process: currentProcess,
      input,
      output: output.original,
      diagnostic: diagnostic.original,
    };
  });
  const microtasks = guard(async (count = 256) => {
    assert.ok(Number.isInteger(count) && count >= 0 && count <= 4096);
    for (let index = 0; index < count; index++) await Promise.resolve();
  });
  // Peripheral proofs run only after all original business owners have closed and drained.
  ports.ownOwner(
    peer,
    peer.close,
    async () => {
      await microtasks();
      peer.assertClosed();
    },
    "original finite socket pair",
    "peripheral",
  );
  ports.ownOwner(
    files,
    files.close,
    files.assertClosed,
    "same virtual file capabilities",
    "peripheral",
  );
  ports.ownOwner(
    streams,
    streams.close,
    streams.prove,
    "same byte stream capabilities",
    "peripheral",
  );
  ports.ownOwner(
    nativePorts,
    () => undefined,
    nativePorts.assertClosed,
    "same original lease intervals",
    "peripheral",
  );
  ports.ownOwner(
    bodies,
    async () => {
      await microtasks();
    },
    guard(() => {
      assert.equal(plans.length, 0);
      for (const body of bodies) {
        assert.equal(body.closed, true);
        assert.equal(body.pending, false);
      }
    }),
    "original provider response bodies",
    "peripheral",
  );
  return {
    ...fixture,
    modelClient,
    storage,
    hosts,
    requests,
    bodies,
    planModel,
    cliProcess,
    coldHost,
    microtasks,
    get host() {
      return currentHost;
    },
  };
}
