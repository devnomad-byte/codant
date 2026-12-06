// One NEW S5 C collection; real Worker/action/GET/read owner and finite original IO.
import assert from "node:assert/strict";
import test from "node:test";
import { withNetworkGetSource } from "./fixtures/network-get-current-loader.mjs";

const turn = () => new Promise((resolve) => setImmediate(resolve));
const until = async (check) => {
  for (let count = 0; count < 64 && !check(); count++) await turn();
  assert.ok(check(), "bounded original S5 Worker memory event did not arrive");
};

test("DDD27 S5 C actual Worker GET keeps URL grants, generation and original failed read owner", async (t) => {
  await withNetworkGetSource("C", async ({ ports, load }) => {
    const { NetworkAccess } = await load("packages/core/src/sandbox/network-access.ts");
    const { WorkerToolExecution } = await load("packages/core/src/ant/worker-tool-execution.ts");
    const { ToolReadOwner, ToolReadFailure } = await load("packages/core/src/ant/tool-read.ts");
    const approvals = [],
      activities = [],
      captures = [];
    const makeNetwork = async (mode = "full") => {
      const network = ports.own(new NetworkAccess({ mode }, "user_config", () => {}));
      await network.ready;
      return network;
    };
    const worker = (network, handler, grants = new Set()) => {
      const reads = new ToolReadOwner(),
        scope = {},
        controller = ports.controller();
      const state = { current: true, persists: 0 };
      const deps = {
        network,
        id: "finite-worker",
        workspaceRoot: "/finite/ddd27-fetch",
        readScope: scope,
        readResources: reads,
        readFileState: {},
        signal: controller.signal,
        sessionApproved: grants,
        approvalHandler: handler,
        memory: undefined,
        searchFetch: undefined,
        delegate: undefined,
        delegateTaskId: undefined,
        mcp: undefined,
        proxyEnv: undefined,
        writeContext: {},
        bashPolicy: () => ports.deny("noncurrent bash policy"),
        sandbox: () => ports.deny("noncurrent sandbox"),
        bus: {
          assertExecution(task, id, generation) {
            assert.equal(task, "task");
            assert.equal(id, "finite-worker");
            assert.equal(generation, 1);
            if (!state.current) throw new Error("Original task generation lost");
          },
        },
        authority: {
          beginToolActivity(task, generation) {
            assert.equal(task, "task");
            assert.equal(generation, 1);
            assert.ok(activities.length < 32);
            return activities.length + 1;
          },
          recordSafeActivity(task, generation, activity, kind) {
            assert.equal(kind, "read-only");
            activities.push({ task, generation, activity });
          },
        },
      };
      const tools = new WorkerToolExecution(deps);
      return {
        tools,
        reads,
        scope,
        controller,
        state,
        grants,
        fetch: (url, mode = "confirm", capture) =>
          tools.executeResult(
            "web_fetch",
            JSON.stringify({ url }),
            "task",
            1,
            mode,
            undefined,
            capture,
          ),
      };
    };
    const approving = async (request) => {
      approvals.push(request.path);
      return "approved_for_session";
    };
    const complete = async (pending) => {
      const lookupAt = ports.state.lookups.length;
      await until(() => ports.state.lookups.length === lookupAt + 1);
      const requestAt = ports.state.requests.length;
      ports.resolveLookup(lookupAt, [{ address: "8.8.8.8", family: 4 }]);
      await until(() => ports.state.requests.length === requestAt + 1);
      const record = ports.state.requests[requestAt];
      ports.respond(record, "200 OK", { "content-type": "text/plain" }, Buffer.from("worker text"));
      await until(() => record.socket.destroyed);
      ports.confirmSocketClose(record.socket);
      return pending;
    };
    const stop = async (network) => {
      network.close();
      await network.drain();
      assert.equal(network.state, "closed");
    };

    const off = await makeNetwork("off"),
      offWorker = worker(off, approving);
    let hookCalls = 0;
    const engine = {
      enabled: true,
      preToolUse: async () => {
        hookCalls++;
        return { blocked: false };
      },
      postToolUse: async () => {
        hookCalls++;
      },
    };
    const context = {
      taskId: "task",
      generation: 1,
      mode: "confirm",
      sessionId: "session",
      engine,
    };
    assert.equal(
      (
        await offWorker.tools.executeWithHooksResult(
          "web_fetch",
          JSON.stringify({ url: "http://approved.example/" }),
          context,
        )
      ).isError,
      true,
    );
    const missing = worker(undefined, approving);
    assert.equal(
      (
        await missing.tools.executeWithHooksResult(
          "web_fetch",
          JSON.stringify({ url: "http://approved.example/" }),
          context,
        )
      ).isError,
      true,
    );
    assert.equal(hookCalls, 0);
    assert.equal(approvals.length, 0);
    assert.equal(activities.length, 0);
    assert.equal(ports.state.lookups.length, 0);
    assert.equal(ports.state.requests.length, 0);
    await stop(off);

    const first = await makeNetwork(),
      grants = new Set(),
      one = worker(first, approving, grants);
    const noHandler = worker(first, undefined);
    assert.equal((await noHandler.fetch("http://approved.example/one")).isError, true);
    assert.equal(ports.state.lookups.length, 0);
    assert.equal(
      (await complete(one.fetch("http://approved.example/one?q=1#hash"))).output,
      "worker text",
    );
    assert.equal(approvals[0], "http://approved.example/one?q=1");
    assert.equal(
      (await complete(one.fetch("http://approved.example/one?q=1#other"))).output,
      "worker text",
    );
    assert.equal(approvals.length, 1);
    const key = JSON.parse([...grants][0]);
    assert.deepEqual(key.slice(-2), [first.ownerId, first.policyId]);
    const second = await makeNetwork(),
      two = worker(second, approving, grants);
    assert.equal(first.policyId, second.policyId);
    assert.notEqual(first.ownerId, second.ownerId);
    await complete(two.fetch("http://approved.example/one?q=1"));
    assert.equal(approvals.length, 2);
    const restore = one.tools.beginMailboxTurn();
    await complete(one.fetch("http://approved.example/one?q=1"));
    restore();
    assert.equal(approvals.length, 3, "mailbox turn must not borrow human URL grant");
    await stop(first);
    await stop(second);

    for (const fault of ["network", "generation"]) {
      const network = await makeNetwork();
      let current;
      const original = worker(network, async () => {
        if (fault === "network") network.close();
        else current.state.current = false;
        return "approved_for_session";
      });
      current = original;
      const before = ports.state.lookups.length;
      await assert.rejects(original.fetch("http://approved.example/revoked"));
      assert.equal(original.grants.size, 0);
      assert.equal(ports.state.lookups.length, before);
      await stop(network);
    }
    const finalNetwork = await makeNetwork(),
      finalWorker = worker(finalNetwork, undefined);
    const finalAt = ports.state.lookups.length,
      requestCount = ports.state.requests.length;
    const final = finalWorker
      .fetch("http://approved.example/final", "auto")
      .catch((cause) => cause);
    await until(() => ports.state.lookups.length === finalAt + 1);
    finalWorker.state.current = false;
    ports.resolveLookup(finalAt, [{ address: "8.8.8.8", family: 4 }]);
    assert.match((await final).message, /generation lost/u);
    assert.equal(ports.state.requests.length, requestCount);
    await stop(finalNetwork);

    // Unknown physical close is captured before cancellation and a failing Task observer.
    t.diagnostic("S5 C: entering original pending body and unknown physical close");
    const retainedNetwork = await makeNetwork(),
      retained = worker(retainedNetwork, approving);
    const cancel = new Error("Original caller cancelled"),
      storage = new Error("Original Task persistence failed");
    const capture = {
      capture(result) {
        captures.push(result);
      },
      captureHook: () => ports.deny("unused hook capture"),
      async persist() {
        retained.state.persists++;
        throw storage;
      },
    };
    const retainedAt = ports.state.lookups.length,
      retainedRequest = ports.state.requests.length;
    const failed = retained
      .fetch("http://approved.example/stall", "confirm", capture)
      .catch((cause) => cause);
    await until(() => ports.state.lookups.length === retainedAt + 1);
    ports.resolveLookup(retainedAt, [{ address: "8.8.8.8", family: 4 }]);
    await until(() => ports.state.requests.length === retainedRequest + 1);
    const original = ports.state.requests[retainedRequest];
    ports.respond(
      original,
      "200 OK",
      { "content-type": "text/plain" },
      Buffer.from("prefix"),
      false,
    );
    await turn();
    retained.controller.abort(cancel);
    await turn();
    assert.equal(original.socket.destroyed, true);
    assert.equal(original.socket.record.closed, false);
    t.diagnostic("S5 C: caller abort accepted; waiting for original read-failure capture");
    ports.clock.advance(2000);
    await turn();
    const failure = await failed;
    assert.ok(failure instanceof ToolReadFailure);
    assert.equal(failure.cause.errors[1], storage);
    assert.equal(retained.state.persists, 1);
    assert.equal(captures.length, 1);
    assert.equal(captures[0].readFailure.kind, "unconfirmed");
    assert.strictEqual(captures[0].readFailure.cause.cause, cancel);
    assert.strictEqual(failure.confirmClose, captures[0].readFailure.confirmClose);
    assert.equal(retained.reads.hasActiveWork, true);
    assert.equal(retainedNetwork.state, "failed");
    await assert.rejects(
      retained.tools.execute(
        "web_fetch",
        JSON.stringify({ url: "http://approved.example/again" }),
        "task",
        1,
        "auto",
      ),
      ToolReadFailure,
    );
    assert.equal(ports.state.requests.length, retainedRequest + 1);
    t.diagnostic("S5 C: failure captured; reconfirming the same original close capability");
    const reconfirm = retained.reads.drain();
    await turn();
    ports.clock.advance(2000);
    await turn();
    assert.equal((await reconfirm).length, 1);
    assert.equal(retained.reads.hasActiveWork, true);
    ports.confirmSocketClose(original.socket);
    await turn();
    assert.equal((await retained.reads.drain()).length, 0);
    assert.equal(retained.reads.hasActiveWork, false);
    assert.equal(
      ports.state.requests.length,
      retainedRequest + 1,
      "same cap confirmation cannot replay GET",
    );
    await stop(retainedNetwork);
    assert.strictEqual(retainedNetwork.failure, cancel);
    assert.equal(ports.clock.pending, 0);
  });
});
