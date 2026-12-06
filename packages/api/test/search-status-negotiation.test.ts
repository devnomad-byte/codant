import { expect, it } from "vitest";
import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runtimePaths } from "@codant/core/platform";

import {
  ConnectionProtocol,
  initializeSearchStatusExecResponseSchema,
} from "../src/protocol-initialization.js";
import { negotiateSessionProtocol } from "../src/session-handshake.js";
import { connectExecClient } from "../src/exec-ipc.js";

function fixture(old = false) {
  const attempts: Record<string, unknown>[] = [];
  let response: unknown;
  const protocol = new ConnectionProtocol({
    instanceId: "fixture",
    available: () => ({
      runtime: true,
      history: true,
      shutdown: true,
      submission: true,
      queries: true,
      skills: true,
      mcp: true,
      exec: true,
      imageInput: true,
      network: true,
      huntPlan: true,
      huntArtifacts: true,
      fileSuggestions: true,
      fileInput: true,
      init: true,
      taskPlan: true,
      sessionPlan: true,
      sessionUsage: true,
      workspaceDiff: true,
      taskObservation: true,
      permissionCeiling: true,
      inputQueue: true,
      modelCapacity: true,
      taskHistory: true,
      taskChanges: true,
      memoryUsage: true,
      desktop: true,
      commandRules: true,
      sessionModel: true,
      modelSetup: true,
    }),
    connectApprovals: () => undefined,
    onInitialized: () => undefined,
    send: (value) => {
      response = value;
      return true;
    },
    fail: (_id, code, message) => {
      throw Object.assign(new Error(message), { code });
    },
    failOperation: (_id, error) => {
      throw error;
    },
  });
  return {
    attempts,
    protocol,
    async call(_method: string, params: Record<string, unknown>): Promise<unknown> {
      attempts.push(params);
      if (old && params.requestSearchStatusEvents === true)
        throw Object.assign(new Error("old strict initializer"), { code: -32602 });
      protocol.initialize("id", params);
      return (response as { result: unknown }).result;
    },
  };
}

const invalid = (error: unknown): boolean =>
  error !== null && typeof error === "object" && "code" in error && error.code === -32602;

it("negotiates the status marker and preserves the requested setup capabilities", async () => {
  const f = fixture();
  const result = await negotiateSessionProtocol(
    f,
    () => true,
    () => false,
    {
      requestModelSetup: true,
      requestSessionModel: true,
      requestSearchStatusEvents: true,
      isInvalidInitializeParams: invalid,
    },
  );
  expect(result.supportsSearchStatusEvents).toBe(true);
  expect(result.supportsModelSetup).toBe(true);
  expect(f.protocol.searchStatusEventsEnabled).toBe(true);
  expect(f.attempts).toHaveLength(1);
});

it("falls back only after an explicit old-initializer rejection, preserving the same features", async () => {
  const f = fixture(true);
  const result = await negotiateSessionProtocol(
    f,
    () => true,
    () => false,
    {
      requestModelSetup: true,
      requestSessionModel: true,
      requestSearchStatusEvents: true,
      isInvalidInitializeParams: invalid,
    },
  );
  expect(result.supportsSearchStatusEvents).toBe(false);
  expect(result.supportsModelSetup).toBe(true);
  expect(f.attempts).toHaveLength(3);
  expect(f.attempts[0]).toHaveProperty("requestSearchStatusEvents", true);
  expect(f.attempts[1]).toEqual({ protocolVersion: "0.14" });
  expect(f.attempts[2]).not.toHaveProperty("requestSearchStatusEvents");
  expect(f.attempts[2]).toHaveProperty("requestModelSetup", true);
});

it.each([-32602, -32001])(
  "recognizes an old 0.13 daemon after rejection %s without walking every 0.14 feature combination",
  async (firstCode) => {
    const f = fixture();
    const attempts: Record<string, unknown>[] = [];
    const client = {
      async call(method: string, params: Record<string, unknown>): Promise<unknown> {
        attempts.push(params);
        if (params.protocolVersion === "0.14") {
          const code = Object.keys(params).length === 1 ? -32001 : firstCode;
          throw Object.assign(new Error("old daemon"), { code });
        }
        return f.call(method, params);
      },
    };
    const unsupported = (error: unknown): boolean =>
      error !== null && typeof error === "object" && "code" in error && error.code === -32001;
    const result = await negotiateSessionProtocol(client, () => true, unsupported, {
      requestModelSetup: true,
      requestSessionModel: true,
      requestSearchStatusEvents: true,
      isInvalidInitializeParams: invalid,
    });
    expect(result.protocolVersion).toBe("0.13");
    expect(result.supportsSearchStatusEvents).toBe(false);
    expect(attempts.map((item) => item.protocolVersion)).toEqual(["0.14", "0.14", "0.13"]);
  },
);

it("stops if a supposedly invalid version probe is unexpectedly accepted", async () => {
  let calls = 0;
  const client = {
    call: async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("invalid"), { code: -32602 });
      return {};
    },
  };
  await expect(
    negotiateSessionProtocol(
      client,
      () => true,
      () => false,
      {
        requestSearchStatusEvents: true,
        isInvalidInitializeParams: invalid,
      },
    ),
  ).rejects.toThrow("unconfirmed input-queue initialization probe");
  expect(calls).toBe(2);
});

it("does not retry an unconfirmed initialization", async () => {
  let calls = 0;
  const error = new Error("connection outcome unknown");
  await expect(
    negotiateSessionProtocol(
      {
        call: async () => {
          calls++;
          throw error;
        },
      },
      () => true,
      () => false,
      {
        requestSearchStatusEvents: true,
        isInvalidInitializeParams: invalid,
      },
    ),
  ).rejects.toBe(error);
  expect(calls).toBe(1);
});

it("confirms the independent exec 0.9 opt-in without changing the old response", async () => {
  const modern = fixture();
  const acknowledged = await modern.call("daemon/initialize", {
    protocolVersion: "0.9",
    requestSearchStatusEvents: true,
  });
  expect(initializeSearchStatusExecResponseSchema.parse(acknowledged).searchStatusEvents).toBe(1);
  expect(modern.protocol.searchStatusEventsEnabled).toBe(true);
  const legacy = fixture();
  const old = await legacy.call("daemon/initialize", { protocolVersion: "0.9" });
  expect(old).not.toHaveProperty("searchStatusEvents");
  expect(legacy.protocol.searchStatusEventsEnabled).toBe(false);
});

it.runIf(process.platform === "win32").each([false, true])(
  "negotiates exec over the original local pipe and closes it (legacy=%s)",
  async (old) => {
    const f = fixture(old);
    const root = join(
      process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(),
      `exec-status-${randomUUID()}`,
    );
    const endpoint = runtimePaths(root).endpoint;
    const sockets = new Set<Socket>();
    const errors: unknown[] = [];
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", (error) => errors.push(error));
      let pending = "";
      socket.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        let at = pending.indexOf("\n");
        while (at >= 0) {
          const frame = JSON.parse(pending.slice(0, at)) as {
            id: string;
            method: string;
            params: Record<string, unknown>;
          };
          pending = pending.slice(at + 1);
          void f.call(frame.method, frame.params).then(
            (result) =>
              socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n"),
            (error: unknown) =>
              socket.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: frame.id,
                  error: {
                    code:
                      error !== null && typeof error === "object" && "code" in error
                        ? error.code
                        : -32000,
                    message: "fixture rejected",
                  },
                }) + "\n",
              ),
          );
          at = pending.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint, resolve);
    });
    let connection: Awaited<ReturnType<typeof connectExecClient>> | undefined;
    try {
      connection = await connectExecClient({ dataDirectory: root });
      expect(connection.client.supportsSearchStatusEvents).toBe(!old);
      expect(f.attempts).toHaveLength(old ? 2 : 1);
      await connection.close();
      connection = undefined;
      expect(errors).toEqual([]);
    } finally {
      await connection?.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
  10_000,
);

it.runIf(process.platform === "win32")(
  "closes the original exec pipe when initialization is interrupted",
  async () => {
    const root = join(
      process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(),
      `exec-abort-${randomUUID()}`,
    );
    const abort = new AbortController();
    const cause = new Error("original exec interrupt");
    const peerClosed = Promise.withResolvers<undefined>();
    const methods: string[] = [];
    const errors: unknown[] = [];
    let peer: Socket | undefined;
    const server = createServer((socket) => {
      peer = socket;
      socket.on("error", (error) => errors.push(error));
      socket.once("close", () => peerClosed.resolve(undefined));
      let input = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        input += chunk;
        const newline = input.indexOf("\n");
        if (newline < 0) return;
        const frame = JSON.parse(input.slice(0, newline)) as { method: string };
        input = input.slice(newline + 1);
        methods.push(frame.method);
        abort.abort(cause);
        // Leave initialization unanswered so only local connection cancellation can finish it.
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(runtimePaths(root).endpoint, resolve);
    });
    let connection: Awaited<ReturnType<typeof connectExecClient>> | undefined;
    const deadline = setTimeout(() => peer?.destroy(), 2_000);
    try {
      const opening = connectExecClient({ dataDirectory: root, signal: abort.signal }).then(
        (value) => {
          connection = value;
          return value;
        },
      );
      await expect(opening).rejects.toMatchObject({ cause });
      await peerClosed.promise;
      expect(methods).toEqual(["daemon/initialize"]);
      expect(errors).toEqual([]);
    } finally {
      clearTimeout(deadline);
      await connection?.close();
      peer?.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);
