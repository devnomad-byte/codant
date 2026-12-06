import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpConnection } from "../src/mcp/client.js";
import { MCP_PROTOCOL_VERSION } from "../src/mcp/protocol.js";
import { HttpTransport } from "../src/mcp/transport.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP HTTP lifecycle fixture");
      failures.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
const originals = new Set<{
  transport: HttpTransport;
  connection: McpConnection;
  responses: Response[];
}>();
const operations = new Set<Promise<unknown>>(),
  releases = new Set<() => void>();
let retained: AggregateError | undefined;
function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.catch(() => undefined); // Observe immediately; the same original stays registered.
  return operation;
}
function latch() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.add(release);
  return { ready, release };
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(originals.size + operations.size + releases.size + external.failures.length).toBe(0);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const release of releases) release();
  for (const original of originals) {
    try {
      original.connection.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled([...operations]);
  for (const result of await Promise.allSettled([...originals].map((f) => f.connection.drain())))
    if (result.status === "rejected") failures.push(result.reason);
  try {
    for (const f of originals) {
      expect(f.connection.hasTools).toBe(false);
      for (const response of f.responses) {
        if (response.body !== null) expect(response.bodyUsed).toBe(true);
        expect(response.body?.locked ?? false).toBe(false);
      }
    }
  } catch (cause) {
    failures.push(cause);
  }
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original HTTP lifecycle resources retained", {
      cause: failures[0],
    });
    throw retained;
  }
  originals.clear();
  operations.clear();
  releases.clear();
  vi.unstubAllGlobals();
});
async function fixture(
  fetchImpl: typeof fetch,
  initialize = true,
  protocolMode: "legacy" | "auto" = "legacy",
  terminate?: typeof fetch,
) {
  const messages: { id?: number; method?: string }[] = [],
    responses: Response[] = [];
  const transport = new HttpTransport({
    url: "https://unused.invalid/mcp",
    fetchImpl: async (url, init) => {
      if (String(url) !== "https://unused.invalid/mcp") return external.deny();
      if (init?.method === "DELETE" && terminate !== undefined) {
        const response = await terminate(url, init);
        responses.push(response);
        return response;
      }
      if (init?.method !== "POST") return external.deny();
      const message = JSON.parse(String(init.body)) as { id?: number; method?: string };
      messages.push(message);
      const response =
        initialize && message.method === "initialize"
          ? Response.json({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1" },
              },
            })
          : initialize && message.method === "notifications/initialized"
            ? new Response(null, { status: 202 })
            : await fetchImpl(url, init);
      responses.push(response);
      return response;
    },
  });
  const connection = new McpConnection(transport, protocolMode);
  originals.add({ transport, connection, responses });
  if (initialize) {
    await own(connection.initialize());
    expect(messages.map((m) => m.method)).toEqual(["initialize", "notifications/initialized"]);
    expect(connection.hasTools).toBe(true);
  }
  return { transport, connection, messages };
}

it("settles a terminal RPC error without aborting the original response before legacy fallback", async () => {
  const cancellationStarted = latch();
  const allowCancellation = latch();
  let requestSignal: AbortSignal | null | undefined;
  let cancellationCount = 0;
  const { connection, transport, messages } = await fixture(
    async (_url, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method?: string };
      if (message.method === "server/discover") {
        requestSignal = init?.signal;
        let abortStream: (() => void) | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            abortStream = () => controller.error(requestSignal?.reason);
            requestSignal?.addEventListener("abort", abortStream, { once: true });
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported" } })}\n\n`,
              ),
            );
          },
          async cancel() {
            cancellationCount++;
            if (abortStream !== undefined) requestSignal?.removeEventListener("abort", abortStream);
            cancellationStarted.release();
            await allowCancellation.ready;
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (message.method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          },
        });
      if (message.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      return external.deny();
    },
    false,
    "auto",
  );

  try {
    await own(connection.initialize());
    expect(connection.protocolEra).toBe("legacy");
    expect(messages.map((message) => message.method)).toEqual([
      "server/discover",
      "initialize",
      "notifications/initialized",
    ]);
    expect(requestSignal?.aborted).toBe(false);
    await cancellationStarted.ready;
    const drained = vi.fn();
    const draining = own(transport.drain()).then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    expect(cancellationCount).toBe(1);
    allowCancellation.release();
    await draining;
    expect(drained).toHaveBeenCalledOnce();
  } finally {
    allowCancellation.release();
  }
});
const call = {
  jsonrpc: "2.0" as const,
  id: 2,
  method: "tools/call",
  params: { name: "write", arguments: {} },
};
const reply = (id = 2, session?: string) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }), {
    headers: {
      "content-type": "application/json",
      ...(session ? { "mcp-session-id": session } : {}),
    },
  });

it("registers ownership before fetch reentry and does not drain until the actual operation settles", async () => {
  const gate = latch();
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    transport.close();
    await gate.ready;
    return reply();
  });
  const { transport, connection } = await fixture(fetchImpl);
  const drained = vi.fn();
  let draining: Promise<void> | undefined;
  try {
    await expect(own(connection.callTool("write", {}))).rejects.toMatchObject({
      outcome: "unknown",
    });
    draining = own(transport.drain()).then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
  } finally {
    gate.release();
    await draining;
  }
  expect(drained).toHaveBeenCalledOnce();
  await expect(own(transport.send(call))).rejects.toMatchObject({ outcome: "failed" });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("cancels the original HTTP IO separately from the owned cancellation notification", async () => {
  let requestSignal: AbortSignal | null | undefined;
  let notificationSignal: AbortSignal | null | undefined;
  const dispatched = latch();
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    if (JSON.parse(String(init?.body)).method === "notifications/cancelled") {
      notificationSignal = init?.signal;
      return new Response(null, { status: 202 });
    }
    requestSignal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      requestSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      dispatched.release();
    });
  });
  const { transport, connection } = await fixture(fetchImpl);
  const controller = new AbortController();
  const result = own(connection.callTool("write", {}, 100, { signal: controller.signal }));
  const assertion = expect(result).rejects.toMatchObject({ outcome: "unknown" });
  try {
    await Promise.race([dispatched.ready, result]);
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    controller.abort();
    await assertion;
    expect(requestSignal?.aborted).toBe(true);
    expect(notificationSignal).not.toBe(requestSignal);
    expect(notificationSignal?.aborted).toBe(false);
    await transport.drain();
    connection.close();
  } finally {
    controller.abort();
    await Promise.allSettled([result, assertion]);
  }
});

it("rechecks the original guard at the actual fetch and preserves its cause", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => reply());
  const { transport, connection } = await fixture(fetchImpl);
  const cause = new Error("storage guard");
  const guard = vi
    .fn()
    .mockImplementationOnce(() => undefined)
    .mockImplementation(() => {
      throw cause;
    });
  await expect(own(connection.callTool("write", {}, 100, { beforeSend: guard }))).rejects.toBe(
    cause,
  );
  expect(fetchImpl).not.toHaveBeenCalled();
  await transport.drain();
  connection.close();
});

it("does not dispatch a late body after close and consumes reader cancellation", async () => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancelled = latch();
  const cancel = vi.fn(() => cancelled.release());
  const reading = latch();
  const body = new ReadableStream<Uint8Array>(
    {
      start: (value) => {
        controller = value;
      },
      pull: () => reading.release(),
      cancel,
    },
    { highWaterMark: 0 },
  );
  const { transport } = await fixture(
    async () => new Response(body, { headers: { "content-type": "application/json" } }),
  );
  const receive = vi.fn();
  transport.onMessage(receive);
  const operation = own(transport.send(call)),
    sending = expect(operation).rejects.toThrow();
  try {
    await Promise.race([reading.ready, operation]);
    expect(controller).toBeDefined();
    transport.close();
    await Promise.race([cancelled.ready, operation]);
    expect(() => controller?.enqueue(new TextEncoder().encode("{}"))).toThrow();
    await sending;
  } finally {
    transport.close();
    await Promise.allSettled([operation, sending]);
  }
  await transport.drain();
  expect(receive).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
});

it("bounds body bytes while streaming rather than after reading the entire body", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)),
    cancel,
  });
  const { transport } = await fixture(
    async () => new Response(body, { headers: { "content-type": "application/json" } }),
  );
  await expect(own(transport.send(call))).rejects.toThrow("MCP HTTP response exceeds 4 MiB");
  expect(cancel).toHaveBeenCalledOnce();
  await transport.drain();
  transport.close();
});

it("terminates only the original negotiated session after its last response has closed", async () => {
  const headers: Headers[] = [];
  const cancelStarted = latch(),
    releaseCancellation = latch(),
    completeTermination = latch();
  const terminate = vi.fn<typeof fetch>(async (_url, init) => {
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe("error");
    const requestHeaders = new Headers(init?.headers);
    expect(requestHeaders.get("mcp-session-id")).toBe("original");
    expect(requestHeaders.get("mcp-protocol-version")).toBe("2025-06-18");
    await completeTermination.ready;
    return new Response(null, { status: 204 });
  });
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    headers.push(new Headers(init?.headers));
    const request = JSON.parse(String(init?.body)) as { id?: number; method: string };
    if (request.method === "initialize")
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          },
        }),
        { headers: { "mcp-session-id": "original", "content-type": "application/json" } },
      );
    if (request.id === undefined) return new Response(null, { status: 202 });
    return new Response(
      new ReadableStream({
        start(stream) {
          const result = { jsonrpc: "2.0", id: request.id, result: { content: [] } };
          stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify(result) + "\n\n"));
        },
        cancel() {
          cancelStarted.release();
          return releaseCancellation.ready;
        },
      }),
      { headers: { "mcp-session-id": "replacement", "content-type": "text/event-stream" } },
    );
  });
  const { transport, connection } = await fixture(fetchImpl, false, "legacy", terminate);
  await own(connection.initialize());
  await own(connection.callTool("write", {}));
  await own(connection.callTool("write", {}));
  await cancelStarted.ready;
  expect(headers[3]?.get("mcp-session-id")).toBe("original");
  expect(headers[3]?.get("mcp-protocol-version")).toBe("2025-06-18");
  connection.close({ terminateSession: true });
  const drained = vi.fn();
  const closing = own(transport.drain());
  expect(transport.drain()).toBe(closing);
  await Promise.resolve();
  expect(terminate).not.toHaveBeenCalled();
  releaseCancellation.release();
  await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce());
  void closing.then(drained, () => undefined);
  await Promise.resolve();
  expect(drained).not.toHaveBeenCalled();
  completeTermination.release();
  await closing;
  connection.close({ terminateSession: true });
  await transport.drain();
  expect(terminate).toHaveBeenCalledOnce();
});

it.each([
  [404, "MCP legacy session is unavailable"],
  [405, "MCP server does not support legacy session termination"],
  ["timeout", "MCP legacy session termination is unconfirmed"],
] as const)("closes local resources when a legacy termination returns %s", async (status, note) => {
  const terminate = vi.fn<typeof fetch>(async (_url, init) => {
    if (status !== "timeout") return new Response("fixture status", { status });
    const signal = init?.signal;
    if (!signal) throw new Error("Missing termination deadline");
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const { transport, connection } = await fixture(
    async (_url, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number };
      if (message.id === undefined) return new Response(null, { status: 202 });
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            serverInfo: { name: "fixture", version: "1" },
          },
        },
        { headers: { "mcp-session-id": "original" } },
      );
    },
    false,
    "legacy",
    terminate,
  );
  await own(connection.initialize());
  connection.close({ terminateSession: true });
  await connection.drain();
  expect(terminate).toHaveBeenCalledOnce();
  expect(transport.diagnostics).toBe(note);
});

it("does not terminate a session whose original request returns revoked authorization during close", async () => {
  const started = latch(),
    returnRevocation = latch();
  const terminate = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const { connection } = await fixture(
    async (_url, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method?: string };
      if (message.method === "initialize")
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            },
          },
          { headers: { "mcp-session-id": "original" } },
        );
      if (message.id === undefined) return new Response(null, { status: 202 });
      started.release();
      await returnRevocation.ready;
      return new Response(null, { status: 401 });
    },
    false,
    "legacy",
    terminate,
  );
  await own(connection.initialize());
  const call = own(connection.callTool("write", {}));
  await started.ready;
  connection.close({ terminateSession: true });
  const drained = own(connection.drain());
  returnRevocation.release();
  await expect(call).rejects.toMatchObject({ outcome: "unknown" });
  await drained;
  expect(terminate).not.toHaveBeenCalled();
});

it.each([
  ["{}", "MCP HTTP JSON-RPC envelope is invalid"],
  ["bad", SyntaxError],
  ['{"jsonrpc":"2.0","id":99,"result":{}}', "MCP response does not belong to its request"],
] as const)(
  "rejects missing or wrong responses without empty success: %s",
  async (body, expected) => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(body, { headers: { "content-type": "application/json" } }),
    );
    const { transport } = await fixture(fetchImpl);
    await expect(own(transport.send(call))).rejects.toThrow(expected);
    expect(fetchImpl).toHaveBeenCalledOnce();
    transport.close();
    await transport.drain();
  },
);

it("revokes an expired HTTP session without replaying the tool", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));
  const { transport, connection } = await fixture(fetchImpl);
  await expect(own(connection.callTool("write", {}))).rejects.toMatchObject({ outcome: "unknown" });
  await expect(own(connection.callTool("write", {}))).rejects.toMatchObject({ outcome: "failed" });
  expect(fetchImpl).toHaveBeenCalledOnce();
  await transport.drain();
  connection.close();
});

it("rejects invalid initialize metadata before establishing a session", async () => {
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: "2025-06-18", serverInfo: [], capabilities: [] },
      }),
      { headers: { "mcp-session-id": "invalid", "content-type": "application/json" } },
    );
  const { transport, connection, messages } = await fixture(fetchImpl, false);
  await expect(own(connection.initialize())).rejects.toThrow("capabilities");
  expect(connection.hasTools).toBe(false);
  await expect(own(connection.callTool("write", {}))).rejects.toMatchObject({ outcome: "failed" });
  expect(messages.map((m) => m.method)).toEqual(["initialize"]);
  transport.close();
  await transport.drain();
});
