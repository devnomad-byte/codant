// One NEW C3 collection. Actual protocol/client/logger and actual Ink memory frames.
import assert from "node:assert/strict";
import test from "node:test";
import { withNetworkStatusSource } from "./fixtures/network-status-loader.mjs";

const turn = async () => {
  await new Promise((resolve) => process.nextTick(resolve));
  for (let n = 0; n < 8; n++) await Promise.resolve();
};
const until = async (ready) => {
  for (let n = 0; n < 128 && !ready(); n++) await turn();
  assert.ok(ready(), "original finite status operation did not settle");
};

test("DDD27 S4 C complete original network status, bounded audit and real Ink transcript frames", async (t) => {
  await withNetworkStatusSource(async ({ ports, load, raw, React, renderToString }) => {
    const { NetworkAccess } = await load("packages/core/src/sandbox/network-access.ts");
    const { NetworkQueries, NetworkQueryError, networkFrameBytes } = await load(
      "packages/api/src/network-query.ts",
    );
    const { NetworkRequests } = await load("packages/api/src/network-rpc.ts");
    const { createNetworkClient, NetworkClientError } = await load(
      "packages/api/src/network-client.ts",
    );
    const contract = await load("packages/api/src/network-protocol.ts");
    const { NetworkDecisionLog } = await load("packages/api/src/network-log.ts");
    const host = "a".repeat(63) + "." + "b".repeat(62) + ".c";
    assert.equal(Buffer.byteLength(host), 128);
    const lists = Array(256).fill(host);
    const access = ports.own(
      new NetworkAccess(
        { mode: "proxy", allowedDomains: lists, deniedDomains: lists },
        "https://name:source_secret@example.com/config?token=source_token&tail=" + "x".repeat(2048),
        () => {},
      ),
    );
    await turn();
    const originalServer = ports.state.servers[0].server;
    ports.readyServer(originalServer);
    await access.ready;
    const query = new NetworkQueries(access),
      firstPage = query.status("original-first", { limit: 32 });
    assert.equal(firstPage.total, 512);
    assert.equal(firstPage.metadata.sourceTruncated, true);
    assert.equal(/source_secret|source_token/u.test(firstPage.metadata.source), false);
    assert.equal(firstPage.metadata.commandCapability.availability, "runtime_dependent");
    assert.deepEqual(JSON.parse(JSON.stringify(firstPage.metadata.log)), {
      state: "unavailable",
      reason: "not_configured",
    });
    assert.ok(
      networkFrameBytes("", {
        ...firstPage,
        data: Array.from({ length: 512 }, (_, index) => ({
          index,
          kind: index < 256 ? "allow" : "deny",
          host,
        })),
      }) > 65536,
    );
    const replies = [],
      calls = [];
    const requests = new NetworkRequests({
      network: access,
      log: undefined,
      protocolVersion: "0.11",
      send(frame) {
        assert.ok(networkFrameBytes(frame.id, frame.result) <= 65536 || frame.error);
        replies.push(frame);
        return true;
      },
      close: () => ports.deny("unexpected original status transport close"),
    });
    const connection = {
      supported: true,
      isCurrent: () => true,
      async call(method, params) {
        assert.ok(calls.length < 80);
        const id = "original-status-" + calls.length;
        calls.push({ id, method, params });
        assert.equal(requests.handle(id, method, params), true);
        const frame = replies.at(-1);
        assert.equal(frame.id, id);
        assert.equal(frame.error, undefined);
        return frame.result;
      },
    };
    const client = createNetworkClient(connection),
      complete = await client.statusAll();
    assert.equal(complete.data.length, 512);
    assert.equal(calls.length, 16);
    assert.deepEqual(
      Array.from(complete.data, (row) => row.index),
      Array.from({ length: 512 }, (_, index) => index),
    );
    assert.ok(
      complete.data.slice(0, 256).every((row) => row.kind === "allow" && row.host === host),
    );
    assert.ok(complete.data.slice(256).every((row) => row.kind === "deny" && row.host === host));
    for (const frame of replies) {
      assert.ok(networkFrameBytes(frame.id, frame.result) <= 65536);
      assert.ok(Buffer.byteLength(JSON.stringify(frame.result.metadata)) <= 8192);
      assert.ok(Buffer.byteLength(JSON.stringify(frame.result.data)) <= 12288);
    }
    const escapedId = '"'.repeat(Math.floor((65536 - networkFrameBytes("", firstPage) + 512) / 2));
    assert.ok(
      Buffer.byteLength(
        JSON.stringify({
          jsonrpc: "2.0",
          id: escapedId,
          method: "network/status",
          params: { limit: 32 },
        }) + "\n",
      ) <= 65536,
    );
    const reduced = query.status(escapedId, { limit: 32 });
    assert.ok(reduced.data.length > 0 && reduced.data.length < 32);
    assert.ok(networkFrameBytes(escapedId, reduced) <= 65536);
    requests.handle(escapedId, "network/status", { limit: 32 });
    assert.equal(replies.at(-1).id, escapedId);
    const crowdedId = "i".repeat(65536 - 128);
    assert.throws(
      () => query.status(crowdedId, { limit: 32 }),
      (error) => error instanceof NetworkQueryError && error.kind === "budget_unconfirmed",
    );
    requests.handle(crowdedId, "network/status", { limit: 32 });
    assert.equal(replies.at(-1).id, crowdedId);
    assert.equal(replies.at(-1).error.code, -32008);
    assert.ok(Buffer.byteLength(JSON.stringify(replies.at(-1)) + "\n") <= 65536);
    const noProgress = createNetworkClient({
      ...connection,
      call: async () => ({ ...firstPage, data: [] }),
    });
    await assert.rejects(
      noProgress.statusAll(),
      (error) => error instanceof NetworkClientError && error.kind === "invalid_response",
    );
    let replacementPage = 0;
    const changed = createNetworkClient({
      ...connection,
      call: async (_method, params) => {
        const page = query.status("replacement-page", params);
        return ++replacementPage === 1
          ? page
          : {
              ...page,
              metadata: { ...page.metadata, ownerId: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
            };
      },
    });
    await assert.rejects(
      changed.statusAll(),
      (error) => error instanceof NetworkClientError && error.kind === "invalid_response",
    );

    const event = { host: "approved.example", port: 443, decision: "allow", reason: "allowed" };
    const log = new NetworkDecisionLog(access);
    for (let n = 0; n < 65; n++) log.record(event);
    assert.equal(log.snapshot.confirmed, 64);
    assert.equal(log.snapshot.dropped, 1);
    ports.time(1000, -5000);
    log.record(event);
    assert.equal(JSON.parse(ports.state.writes.at(-1).line).kind, "network_decision_dropped");
    for (const { line } of ports.state.writes) {
      const row = JSON.parse(line);
      assert.equal(row.ownerId, access.ownerId);
      assert.equal(row.policyId, access.policyId);
      assert.equal(row.taskId, "unknown");
      assert.match(row.source, /^user-config:[a-f0-9]{64}$/u);
      assert.equal(/source_secret|source_token|config\?/u.test(line), false);
    }
    await log.drain();
    ports.writeMode("blocked");
    const blockedLog = new NetworkDecisionLog(access);
    blockedLog.record(event);
    const blockedIndex = ports.state.writes.length - 1,
      originalDrain = blockedLog.drain();
    const expired = assert.rejects(originalDrain, /未确认/u);
    ports.time(2000);
    await expired;
    assert.equal(blockedLog.snapshot.pending, true);
    assert.equal(blockedLog.snapshot.state, "close_failed");
    ports.confirmWrite(blockedIndex);
    assert.equal(blockedLog.snapshot.pending, true);
    ports.diagnosticEvent("drain");
    await blockedLog.drain();
    assert.equal(blockedLog.snapshot.state, "closed");
    assert.equal(blockedLog.snapshot.confirmed, 1);
    ports.writeMode("error");
    const failedLog = new NetworkDecisionLog(access);
    failedLog.record(event);
    const errorIndex = ports.state.writes.length - 1,
      originalError = new Error("Finite original stderr callback failure");
    ports.confirmWrite(errorIndex, originalError);
    const waitingError = failedLog.drain();
    assert.equal(failedLog.snapshot.pending, true);
    assert.equal(ports.observers("error"), 1);
    ports.diagnosticEvent("error", originalError);
    await waitingError;
    assert.equal(failedLog.snapshot.state, "closed");
    assert.equal(failedLog.snapshot.confirmed, 0);
    assert.strictEqual(failedLog.failure, originalError);

    ports.clientConnection = () => ({
      network: client,
      close() {
        ports.state.clientCloses = (ports.state.clientCloses ?? 0) + 1;
      },
    });
    const cli = await load("packages/cli/src/network-command.ts");
    assert.equal(await cli.runNetworkCommand(["status", "--json"]), 0);
    assert.equal(JSON.parse(ports.state.output[0]).data.length, 512);
    assert.equal(ports.state.clientCloses, 1);
    const { useDaemonNetwork } = await load("packages/cli/src/tui/daemon-network.ts");
    const { runNetworkCommand } = await load("packages/cli/src/tui/network-commands.ts");
    const { appendMessage } = await load("packages/cli/src/tui/messages.ts");
    const { Composer } = await load("packages/cli/src/tui/composer.ts");
    const { computeLayout } = await load("packages/cli/src/tui/layout.ts");
    const { fitScreenModel, TuiView } = await load("packages/cli/src/tui/view.tsx");
    const { scrollTranscript } = await load("packages/cli/src/tui/transcript.ts");
    let scene = {};
    const clientRef = { current: { connected: true, network: client } };
    let networkStatus;
    function Probe() {
      networkStatus = useDaemonNetwork(clientRef, () => ({ owner: scene, isCurrent: () => true }));
      return null;
    }
    renderToString(React.createElement(Probe));
    ports.time(0);
    const composerRef = { current: new Composer("/network") },
      attachments = [Object.freeze({ id: "original-attachment" })];
    let messages = [];
    assert.equal(
      runNetworkCommand({
        text: "/network",
        daemon: { networkStatus },
        composerRef,
        addMessage(text) {
          messages = appendMessage(messages, text);
        },
      }),
      true,
    );
    await until(() => messages.length === 2);
    assert.equal(composerRef.current.text, "");
    assert.equal(attachments.length, 1);
    assert.match(messages[1].text, /全部规则（512条/u);
    assert.match(messages[1].text, /512\. 拒绝/u);
    const snapshots = [];
    for (const [columns, rows] of [
      [80, 24],
      [40, 16],
    ]) {
      const props = {
        layout: computeLayout({ columns, rows, hasMessages: true }),
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: "/finite/ddd27-status",
        version: "finite",
        probe: { status: "ok" },
        approval: undefined,
        messages,
        messageScroll: 0,
        draftLines: [{ text: "" }],
        cursorVisual: { row: 0, column: 0 },
        pasteMode: false,
        mentionPanel: undefined,
        helpOpen: false,
        helpScroll: 0,
        statusOpen: false,
        contextOpen: false,
        compactCount: undefined,
        contextData: undefined,
        memoryOpen: false,
        sessionsOpen: false,
        sessionList: [],
        sessionCursor: 0,
        swarm: undefined,
        exitConfirm: false,
        screenReader: true,
      };
      const bottom = fitScreenModel(props),
        frame = renderToString(React.createElement(TuiView, { model: bottom }), { columns });
      ports.time(0);
      assert.ok(frame.split("\n").length <= rows - 1);
      assert.match(frame, /512\. 拒绝/u);
      const up = fitScreenModel({
        ...props,
        messageAnchor: scrollTranscript(bottom.transcript, -3),
      });
      const down = fitScreenModel({ ...props, messageAnchor: scrollTranscript(up.transcript, 3) });
      assert.equal(down.transcript.start, bottom.transcript.start);
      assert.equal(messages[1].text.includes("512. 拒绝"), true);
      assert.equal(
        renderToString(React.createElement(TuiView, { model: down }), { columns }),
        frame,
      );
      ports.time(0);
      snapshots.push({ columns, rows, frame });
    }
    assert.equal(snapshots.length, 2);
    assert.notEqual(snapshots[0].frame, snapshots[1].frame);
    t.diagnostic(JSON.stringify({ kind: "ddd27_s4_ink_frames", snapshots }));
    let originalReply;
    const deferred = createNetworkClient({
      ...connection,
      async call(method, params) {
        if (params.cursor === undefined)
          await new Promise((resolve) => {
            originalReply = resolve;
          });
        return connection.call(method, params);
      },
    });
    clientRef.current = { connected: true, network: deferred };
    const retainedRead = networkStatus();
    await until(() => typeof originalReply === "function");
    await assert.rejects(networkStatus(), /原网络状态读取仍在等待/u);
    scene = {};
    originalReply();
    await assert.rejects(
      retainedRead,
      (error) => error instanceof NetworkClientError && error.kind === "unknown",
    );
    assert.match(
      raw("packages/sdk/src/index.ts"),
      /createNetworkClient, NetworkClientError.*@codant\/api\/network-client/u,
    );
    assert.match(
      raw("packages/ui/src/index.ts"),
      /createNetworkClient, NetworkClientError.*@codant\/api\/network-client/u,
    );
    assert.match(raw("packages/api/src/mcp-ipc.ts"), /const network = createNetworkClient\(/u);
    assert.match(raw("packages/cli/src/tui/root.tsx"), /runNetworkCommand\(/u);
    assert.match(
      raw("packages/cli/src/tui/useDaemon.ts"),
      /networkStatus = useDaemonNetwork\(clientRef, sessionOwner\)/u,
    );
    access.close();
    assert.throws(
      () => query.status("stale-original", { cursor: firstPage.nextCursor, limit: 32 }),
      (error) => error instanceof NetworkQueryError && error.kind === "stale_cursor",
    );
    const drain = access.drain();
    ports.completeServerClose(originalServer);
    await drain;
    assert.equal(contract.NETWORK_PROTOCOL_VERSION, "0.11");
  });
});
