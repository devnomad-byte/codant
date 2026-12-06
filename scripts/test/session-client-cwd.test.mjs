import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

const { fixtureState } = await import("./fixtures/session-protocol-fixture-loader.mjs");
const { DaemonRpcError, runResume } = await import("../../packages/api/src/chat.ts");
const { runMcpServer, handleMcpRequest } = await import("../../packages/api/src/mcp-server.ts");
const { negotiateSessionProtocol } = await import("../../packages/api/src/session-handshake.ts");
const { TuiDaemonClient, TuiRpcError } = await import("../../packages/cli/src/tui/connection.ts");
const { JsonLineDecoder } = await import("../../packages/api/src/framing.ts");
const p = await import("../../packages/api/src/protocol.ts");
async function waitFor(ready) {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "Expected fixture request did not settle");
    await tick();
  }
}
async function fixture(t, options, run) {
  const root = await mkdtemp(join(tmpdir(), "codant-ddd11-client-"));
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\codant-ddd11-${randomUUID()}`
      : join(root, "owned.sock");
  const requests = [],
    sockets = [],
    clients = [];
  const previous = { ...fixtureState };
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => socket.destroy());
    const decoder = new JsonLineDecoder();
    socket.on("data", (bytes) => {
      for (const frame of decoder.push(bytes)) {
        const rpc = JSON.parse(frame);
        requests.push(rpc);
        let result, error;
        if (rpc.method === "daemon/initialize") {
          if (options.error !== undefined)
            error = { code: options.error, message: "fixture IO rejection" };
          else if (rpc.params.protocolVersion !== (options.version ?? "0.4"))
            error = { code: -32001, message: "unsupported" };
          else
            result = options.reply ?? {
              protocolVersion: options.version ?? "0.4",
              serverVersion: "0",
              instanceId: "owned",
              capabilities:
                options.version === "0.1"
                  ? p.CAPABILITIES
                  : options.version === "0.2"
                    ? p.ATTACH_CAPABILITIES
                    : p.HISTORY_CAPABILITIES,
            };
        } else if (rpc.method === "bus/subscribe") result = { lastSeq: 0 };
        else if (rpc.method === "session/resume")
          result = { sessionId: "saved", restored: 1, preview: [] };
        else if (rpc.method === "session/list") result = { sessions: [] };
        else error = { code: -32601, message: "Outside fixture; no tasks, tools or approvals" };
        socket.write(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...(error ? { error } : { result }) }) +
            "\n",
        );
      }
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint, resolve);
    });
    fixtureState.root = root;
    fixtureState.endpoint = endpoint;
    await run({ endpoint, requests, clients });
  } finally {
    for (const client of clients) {
      if (client instanceof TuiDaemonClient) client.disconnect();
      else client.close();
    }
    const closed = sockets.map((socket) =>
      socket.closed ? Promise.resolve() : new Promise((resolve) => socket.once("close", resolve)),
    );
    for (const socket of sockets) socket.destroy();
    await Promise.all(closed);
    if (server.listening)
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    Object.assign(fixtureState, previous);
    t.diagnostic(`Preserved fixture: ${root}`);
  }
}
const versions = (requests) =>
  requests
    .filter((rpc) => rpc.method === "daemon/initialize")
    .map((rpc) => rpc.params.protocolVersion);
for (const version of ["0.4", "0.2", "0.1"]) {
  test(`actual TUI negotiation ${version} and resume cwd gate`, async (t) => {
    await fixture(t, { version }, async ({ endpoint, requests, clients }) => {
      const client = new TuiDaemonClient(endpoint);
      clients.push(client);
      await client.connect();
      await client.initialize();
      await client.busSubscribe();
      assert.deepEqual(
        versions(requests),
        version === "0.4"
          ? ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4"]
          : version === "0.2"
            ? ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4", "0.2"]
            : ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4", "0.2", "0.1"],
      );
      if (version === "0.4") {
        await client.sessionResume("saved");
        assert.deepEqual(requests.at(-1).params, { sessionId: "saved", cwd: process.cwd() });
      } else {
        await assert.rejects(client.sessionResume("saved"), /升级daemon/);
        assert.equal(requests.filter((rpc) => rpc.method === "session/resume").length, 0);
        await client.call("session/list", {});
      }
      client.disconnect();
      assert.equal(client.supportsSessionResumeCwd, false);
      assert.equal(client.supportsSessionAttachment, false);
    });
  });
}
for (const options of [
  { error: -32022 },
  {
    version: "0.11",
    reply: {
      protocolVersion: "0.2",
      serverVersion: "0",
      instanceId: "owned",
      capabilities: p.ATTACH_CAPABILITIES,
    },
  },
  {
    version: "0.11",
    reply: {
      protocolVersion: "0.4",
      serverVersion: "0",
      instanceId: "owned",
      capabilities: ["daemon/shutdown"],
    },
  },
]) {
  test(`all client transports reject invalid initialization without fallback: ${JSON.stringify(options)}`, async (t) => {
    await fixture(t, options, async ({ endpoint, requests, clients }) => {
      const tui = new TuiDaemonClient(endpoint);
      clients.push(tui);
      await tui.connect();
      await assert.rejects(tui.initialize(), /initialization failed/);
      assert.equal(await runResume(), 1);
      await assert.rejects(runMcpServer({ input: new PassThrough(), write: () => {} }));
      assert.deepEqual(versions(requests), ["0.11", "0.11", "0.11"]);
      assert.equal(requests.filter((rpc) => rpc.method === "session/resume").length, 0);
    });
  });
}
test("actual noninteractive resume sends cwd and uses only one successful initialization", async (t) => {
  await fixture(t, {}, async ({ requests }) => {
    assert.equal(await runResume(), 0); // Only readline EOF is substituted; no user/model input.
    assert.deepEqual(versions(requests), [
      "0.11",
      "0.10",
      "0.9",
      "0.8",
      "0.7",
      "0.6",
      "0.5",
      "0.4",
    ]);
    assert.deepEqual(requests.find((rpc) => rpc.method === "session/resume").params, {
      cwd: process.cwd(),
    });
  });
});
for (const version of ["0.4", "0.1"]) {
  test(`actual MCP startup negotiates once then reuses ${version} connection`, async (t) => {
    await fixture(t, { version }, async ({ requests }) => {
      const input = new PassThrough(),
        replies = [];
      let startupError;
      const running = runMcpServer({
        input,
        write: (line) => replies.push(JSON.parse(line)),
      }).catch((error) => {
        startupError = error;
      });
      try {
        await waitFor(() => versions(requests).includes(version));
        if (startupError) throw startupError;
        for (const [index, action] of ["list", "resume", "resume"].entries()) {
          input.write(
            JSON.stringify({
              id: index,
              method: "tools/call",
              params: {
                name: "codant_session",
                arguments: { action, sessionId: "saved", cwd: "untrusted-model-directory" },
              },
            }) + "\n",
          );
          await waitFor(() => replies.length === index + 1);
        }
        assert.deepEqual(
          versions(requests),
          version === "0.4"
            ? ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4"]
            : ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4", "0.2", "0.1"],
        );
        const resumes = requests.filter((rpc) => rpc.method === "session/resume");
        assert.equal(resumes.length, version === "0.4" ? 2 : 0);
        for (const rpc of resumes)
          assert.deepEqual(rpc.params, { sessionId: "saved", cwd: process.cwd() });
        assert.equal(replies[0].result.isError, undefined);
        if (version === "0.1") assert.match(replies[1].result.content[0].text, /升级daemon/);
      } finally {
        input.end();
        await running;
      }
      if (startupError) throw startupError;
    });
  });
}
test("MCP injected channel cannot assert resume capability implicitly", async () => {
  const calls = [],
    channel = {
      async connect() {},
      async call(...args) {
        calls.push(args);
      },
    };
  const response = await handleMcpRequest(
    {
      id: 1,
      method: "tools/call",
      params: { name: "codant_session", arguments: { action: "resume" } },
    },
    channel,
  );
  assert.equal(JSON.parse(response).result.isError, true);
  assert.deepEqual(calls, []);
});
for (const ErrorType of [DaemonRpcError, TuiRpcError]) {
  test(`structured ${ErrorType.name} alone permits fallback; owner and IO remain strict`, async () => {
    for (const kind of ["rpc", "text", "io", "owner", "late"]) {
      const attempts = [];
      let current = true;
      const client = {
        async call(method, params) {
          attempts.push(params.protocolVersion);
          if (attempts.length === 1 || (kind === "rpc" && params.protocolVersion !== "0.2")) {
            if (kind === "late") {
              current = false;
              return {
                protocolVersion: params.protocolVersion,
                serverVersion: "0",
                instanceId: "owned",
                capabilities: p.MEMORY_CAPABILITIES,
              };
            }
            if (kind === "owner") current = false;
            if (kind === "text" || kind === "io")
              throw new Error(kind === "text" ? "(-32001): unsupported" : "fixture EIO");
            throw ErrorType === DaemonRpcError
              ? new ErrorType(-32001, method, "unsupported")
              : new ErrorType(-32001, "unsupported");
          }
          return {
            protocolVersion: "0.2",
            serverVersion: "0",
            instanceId: "owned",
            capabilities: p.ATTACH_CAPABILITIES,
          };
        },
      };
      const operation = negotiateSessionProtocol(
        client,
        () => current,
        (error) => error instanceof ErrorType && error.code === -32001,
      );
      if (kind === "rpc") {
        assert.equal((await operation).supportsResumeCwd, false);
        assert.deepEqual(attempts, [
          "0.11",
          "0.10",
          "0.9",
          "0.8",
          "0.7",
          "0.6",
          "0.5",
          "0.4",
          "0.2",
        ]);
      } else {
        await assert.rejects(operation);
        assert.deepEqual(attempts, ["0.11"]);
      }
    }
  });
}

test("actual TUI initialization cannot commit a late acknowledgement after disconnect", async (t) => {
  await fixture(t, {}, async ({ endpoint, requests, clients }) => {
    const client = new TuiDaemonClient(endpoint);
    clients.push(client);
    await client.connect();
    const original = client.call.bind(client);
    client.call = async (...args) => {
      const value = await original(...args);
      client.disconnect();
      return value;
    };
    await assert.rejects(client.initialize(), /initialization failed/);
    assert.equal(client.supportsSessionResumeCwd, false);
    assert.deepEqual(versions(requests), [
      "0.11",
      "0.10",
      "0.9",
      "0.8",
      "0.7",
      "0.6",
      "0.5",
      "0.4",
    ]);
  });
});
