// One NEW S4 C owner collection. Root alone may run; no host business IO.
import assert from "node:assert/strict";
import test from "node:test";
import { withNetworkOwnerSource } from "./fixtures/network-owner-loader.mjs";

const turn = async () => {
  await new Promise((resolve) => process.nextTick(resolve));
  for (let count = 0; count < 8; count++) await Promise.resolve();
};
const until = async (ready) => {
  for (let count = 0; count < 16; count++) {
    if (ready()) return;
    await turn();
  }
  assert.ok(ready(), "original finite operation did not reach its expected boundary");
};

test("DDD27 S4 C original network owner revokes admission and reconfirms retained resources", async () => {
  await withNetworkOwnerSource(async ({ ports, load }) => {
    const { NetworkAccess } = await load("packages/core/src/sandbox/network-access.ts");
    const { LinuxNativeCloseError } = await load(
      "packages/core/src/sandbox/linux-network-artifact.ts",
    );
    const { DefaultSwarmOwner, DefaultSwarmCloseError } = await load(
      "packages/api/src/default-swarm-owner.ts",
    );

    const allow = ["approved.example"];
    const pending = new NetworkAccess(
      { mode: "proxy", allowedDomains: allow },
      "user_config",
      () => {},
    );
    const originalReady = pending.ready,
      originalProxy = pending.proxy;
    const lateReady = assert.rejects(originalReady, /已关闭/u);
    allow.push("late-input.example");
    assert.equal(pending.policy.allowed.length, 1);
    assert.equal(pending.policyId.length, 64);
    assert.equal(Object.isFrozen(pending.policy), true);
    await turn();
    const originalServer = ports.state.servers[0].server;
    assert.equal(pending.state, "pending");
    pending.close();
    assert.equal(pending.state, "closing");
    assert.throws(() => pending.assertCurrent(), /未就绪|已撤准入/u);
    ports.readyServer(originalServer);
    await lateReady;
    await turn();
    assert.notEqual(pending.state, "ready");
    assert.strictEqual(pending.ready, originalReady);
    assert.strictEqual(pending.proxy, originalProxy);
    const closedPending = pending.drain();
    ports.completeServerClose(originalServer);
    await closedPending;
    assert.equal(pending.state, "closed");

    let authorized = true,
      confirmed = false,
      confirmations = 0;
    const original = new NetworkAccess({ mode: "off" }, "user_config", () => {
      if (!authorized) throw new Error("Original current authorization revoked");
    });
    await original.ready;
    original.assertCurrent();
    authorized = false;
    assert.throws(() => original.assertCurrent(), /authorization revoked/u);
    authorized = true;
    const originalCause = new Error("Original finite descriptor remains unconfirmed");
    const originalCapability = new LinuxNativeCloseError([originalCause], () => {
      confirmations++;
      if (!confirmed) throw originalCause;
    });
    original.binding.retainNativeFailure(originalCapability);
    assert.equal(original.snapshot.unconfirmedResources, true);
    assert.throws(() => original.assertCurrent(), /未确认资源/u);
    const retainedCause = original.binding.failure;
    const owner = new DefaultSwarmOwner();
    owner.network = original;
    owner.taskStore = { close: () => ports.disposed("original task store") };
    let closeError;
    const unknown = owner.close();
    assert.equal(owner.closing, true);
    assert.throws(() => original.assertCurrent(), /已关闭|未确认资源/u);
    await assert.rejects(unknown, (error) => {
      closeError = error;
      return error instanceof DefaultSwarmCloseError;
    });
    assert.equal(original.state, "close_failed");
    assert.equal(owner.resourcesConfirmed, false);
    assert.equal(closeError.resourcesConfirmed, false);
    assert.equal(confirmations, 1);
    assert.deepEqual(ports.state.disposals, []);
    assert.strictEqual(owner.network, original);
    assert.strictEqual(original.binding.failure, retainedCause);
    confirmed = true;
    await closeError.confirmClose();
    assert.equal(confirmations, 2);
    assert.equal(original.state, "closed");
    assert.equal(owner.resourcesConfirmed, true);
    assert.equal(closeError.resourcesConfirmed, true);
    assert.equal(original.snapshot.unconfirmedResources, false);
    assert.strictEqual(original.binding.failure, retainedCause);
    assert.deepEqual(ports.state.disposals, ["original task store"]);
    assert.throws(() => original.assertCurrent(), /已关闭/u);

    const { startDaemon, DaemonCloseError } = await load("packages/api/src/daemon.ts");
    ports.configure({
      configSource: "user_config",
      sandboxNetwork: { mode: "proxy", allowed_domains: [], denied_domains: [] },
    });
    let assembled;
    ports.onScoutConstruct = (input) => {
      assembled = input.network;
    };
    const daemon = await startDaemon({
      dataDirectory: "/finite/ddd27-owner/success",
      idleExitMs: 0,
    });
    assert.ok(assembled instanceof NetworkAccess);
    const factoryOwner = assembled,
      factoryProxy = assembled.proxy,
      factoryOwnerId = assembled.ownerId;
    assert.strictEqual(ports.state.scouts[0].network, factoryOwner);
    assert.equal(factoryOwner.policy.allowed.length, 0);
    assert.equal(factoryOwner.source, "user_config");
    assert.equal(factoryOwner.state, "pending");
    const factoryServer = ports.state.servers[1].server;
    await until(() => typeof ports.state.servers[1].ready === "function");
    ports.readyServer(factoryServer);
    await factoryOwner.ready;
    const decisionClient = ports.accept(factoryServer, "actual factory decision-log consumer");
    decisionClient.feed(
      Buffer.from(
        "GET http://blocked.example/private?secret=concealed HTTP/1.1\r\nHost: blocked.example\r\nConnection: close\r\n\r\n",
      ),
    );
    await until(() => ports.state.diagnostics.length > 0 && decisionClient.destroyed);
    ports.confirmSocketClose(decisionClient);
    await turn();
    const originalDecision = JSON.parse(ports.state.diagnostics[0]);
    assert.equal(originalDecision.kind, "network_decision");
    assert.equal(originalDecision.ownerId, factoryOwnerId);
    assert.equal(originalDecision.policyId, factoryOwner.policyId);
    assert.equal(originalDecision.host, "blocked.example");
    assert.equal(originalDecision.reason, "not_allowed");
    assert.equal(/private|concealed|secret/u.test(ports.state.diagnostics[0]), false);
    let factoryConfirmed = false,
      factoryConfirmations = 0;
    factoryOwner.binding.retainNativeFailure(
      new LinuxNativeCloseError([originalCause], () => {
        factoryConfirmations++;
        if (!factoryConfirmed) throw originalCause;
      }),
    );
    let daemonError, originalClosedCause;
    const failedClosed = assert.rejects(daemon.closed, (error) => {
      originalClosedCause = error;
      return error instanceof DaemonCloseError;
    });
    const daemonClosing = daemon.close();
    assert.equal(factoryOwner.state, "closing");
    assert.equal(ports.state.locks.get("/finite/ddd27-owner/success/daemon.lock").releases, 0);
    await until(() => ports.state.servers[1].closeCalls.length > 0);
    ports.completeServerClose(factoryServer);
    await until(() => typeof ports.state.daemonServers[0].original.close === "function");
    ports.completeDaemonClose(ports.state.daemonServers[0]);
    await assert.rejects(daemonClosing, (error) => {
      daemonError = error;
      return error instanceof DaemonCloseError;
    });
    await failedClosed;
    assert.strictEqual(originalClosedCause, daemonError);
    assert.equal(factoryConfirmations, 1);
    assert.deepEqual(ports.state.disposals, ["original task store"]);
    assert.equal(ports.state.locks.get("/finite/ddd27-owner/success/daemon.lock").releases, 0);
    factoryConfirmed = true;
    await daemonError.confirmClose();
    assert.equal(factoryConfirmations, 2);
    assert.equal(factoryOwner.state, "closed");
    assert.strictEqual(factoryOwner.proxy, factoryProxy);
    assert.equal(factoryOwner.ownerId, factoryOwnerId);
    assert.equal(ports.state.locks.get("/finite/ddd27-owner/success/daemon.lock").releases, 1);
    assert.deepEqual(ports.state.disposals, ["original task store", "finite original task store"]);

    let rollbackOwner,
      rollbackConfirmed = false,
      rollbackConfirmations = 0;
    ports.onScoutConstruct = (input) => {
      rollbackOwner = input.network;
      assert.ok(rollbackOwner instanceof NetworkAccess);
      rollbackOwner.binding.retainNativeFailure(
        new LinuxNativeCloseError([originalCause], () => {
          rollbackConfirmations++;
          if (!rollbackConfirmed) throw originalCause;
        }),
      );
      throw new Error("Finite unrelated startup fault");
    };
    const rollbackStarting = startDaemon({
      dataDirectory: "/finite/ddd27-owner/rollback",
      idleExitMs: 0,
    });
    let rollbackError;
    const refusedStartup = assert.rejects(rollbackStarting, (error) => {
      rollbackError = error;
      return error instanceof DaemonCloseError;
    });
    await until(() => rollbackOwner !== undefined && ports.state.servers[2]?.ready !== undefined);
    const rollbackId = rollbackOwner.ownerId,
      rollbackProxy = rollbackOwner.proxy;
    const lateRollbackReady = assert.rejects(rollbackOwner.ready, /已关闭/u);
    ports.readyServer(ports.state.servers[2].server);
    await lateRollbackReady;
    await until(() => ports.state.servers[2].closeCalls.length > 0);
    ports.completeServerClose(ports.state.servers[2].server);
    await refusedStartup;
    assert.equal(rollbackConfirmations, 1);
    assert.equal(ports.state.locks.get("/finite/ddd27-owner/rollback/daemon.lock").releases, 0);
    assert.equal(ports.state.disposals.length, 2);
    rollbackConfirmed = true;
    await rollbackError.confirmClose();
    assert.equal(rollbackConfirmations, 2);
    assert.equal(rollbackOwner.state, "closed");
    assert.equal(rollbackOwner.ownerId, rollbackId);
    assert.strictEqual(rollbackOwner.proxy, rollbackProxy);
    assert.equal(ports.state.locks.get("/finite/ddd27-owner/rollback/daemon.lock").releases, 1);
    assert.equal(ports.state.disposals.length, 3);
  });
});
