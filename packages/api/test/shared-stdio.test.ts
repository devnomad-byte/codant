import { access, mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import "./fixtures/offline.js";
import { runBridge } from "../src/bridge.js";
import { pingDaemon } from "../src/client.js";
import * as daemonModule from "../src/daemon.js";
import type { ScoutRuntimeLike } from "../src/connection.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";

describe("shared stdio transport (DDD03 B08/B09)", () => {
  let root: string;
  const cleanup: (() => Promise<unknown>)[] = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "codant-stdio-"));
  });
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
    await rm(root, { recursive: true, force: true });
  });

  it("retires the standalone stdio constructor rather than leaving a second kernel entry", () => {
    expect(daemonModule).not.toHaveProperty("startStdioDaemon");
  });

  it("rejects model/config operations in the injected offline runtime", async () => {
    const swarm = createTestSwarm();
    await expect(swarm.modelClient.list()).rejects.toThrow("Offline fixture forbids");
    await expect(swarm.modelClient.bind("offline")).rejects.toThrow("Offline fixture forbids");
  });

  it("shares the locked daemon, preserves pure JSONL and leaves the daemon alive after proxy EOF", async () => {
    const data = join(root, "data");
    const daemon = await daemonModule.startDaemon({
      dataDirectory: data,
      swarm: createTestSwarm(),
    });
    cleanup.push(() => daemon.close());
    const inputs: PassThrough[] = [];
    const results: Promise<number>[] = [];
    for (const id of ["first", "second"]) {
      const input = new PassThrough();
      const lines: string[] = [];
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          lines.push(chunk.toString("utf8"));
          callback();
        },
      });
      inputs.push(input);
      const result = runBridge({ stdin: input, stdout: output, dataDirectory: data });
      results.push(result);
      cleanup.push(async () => {
        input.destroy();
        await result;
        output.destroy();
      });
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "daemon/initialize",
          params: { protocolVersion: "0.1" },
        }) + "\n",
      );
      await expect.poll(() => lines.join(""), { timeout: 4000 }).toContain(id);
      expect(JSON.parse(lines.join("").trim()).result.instanceId).toBe(daemon.instanceId);
      expect(output.writableEnded).toBe(false);
    }
    inputs[0]?.end();
    expect(await results[0]).toBe(0);
    expect((await pingDaemon(data)).instanceId).toBe(daemon.instanceId);
    await access(join(data, "run", "daemon.lock"));
    inputs[1]?.end();
    expect(await results[1]).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "drains a delayed RPC through the real Unix daemon after bridge input EOF",
    async () => {
      const reply = Promise.withResolvers<string>();
      const scout: ScoutRuntimeLike = {
        sessions: {
          start: async () => ({ id: "session" }),
          send: () => reply.promise,
          refresh: () => true,
          exit: async () => undefined,
          resume: async () => ({ id: "session", history: [] }),
          listSaved: async () => [],
          compact: async () => ({ compacted: false }),
        },
        runHunt() {},
        memory: undefined,
      };
      const data = join(root, "data");
      const daemon = await daemonModule.startDaemon({
        dataDirectory: data,
        swarm: { ...createTestSwarm(), scoutRuntime: scout },
      });
      cleanup.push(() => daemon.close());
      const input = new PassThrough();
      const lines: string[] = [];
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          lines.push(chunk.toString("utf8"));
          callback();
        },
      });
      const result = runBridge({ stdin: input, stdout: output, dataDirectory: data });
      cleanup.push(async () => {
        input.destroy();
        await result;
        output.destroy();
      });
      input.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "init",
          method: "daemon/initialize",
          params: { protocolVersion: "0.1" },
        }) +
          "\n" +
          JSON.stringify({
            jsonrpc: "2.0",
            id: "rpc",
            method: "session/send",
            params: { sessionId: "session", text: "safe mock" },
          }) +
          "\n",
      );
      await expect.poll(() => lines.join(""), { timeout: 4000 }).toContain("init");
      reply.resolve("delayed reply");
      expect(await result).toBe(0);
      expect(lines.join("")).toContain('"reply":"delayed reply"');
      expect((await pingDaemon(data)).instanceId).toBe(daemon.instanceId);
    },
  );

  it("lets an explicit offline interface-substitute task finish after EOF and remain queryable", async () => {
    const data = join(root, "data");
    const swarm = createTestSwarm();
    const daemon = await daemonModule.startDaemon({ dataDirectory: data, swarm });
    cleanup.push(() => daemon.close());
    const input = new PassThrough();
    const lines: Buffer[] = [];
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(Buffer.from(chunk));
        callback();
      },
    });
    const result = runBridge({ stdin: input, stdout: output, dataDirectory: data });
    cleanup.push(async () => {
      input.destroy();
      await result;
      output.destroy();
    });
    const request = (id: string, method: string, params: unknown) =>
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    interface Frame {
      id: string;
      result?: { taskId?: string; task?: { status: string } };
    }
    const decode = (chunks: Buffer[]): Frame[] =>
      Buffer.concat(chunks)
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Frame);
    input.write(
      request("init", "daemon/initialize", { protocolVersion: "0.1" }) +
        request("task", "task/submit", { title: "offline work", real: true }),
    );
    await expect
      .poll(() => decode(lines).find((frame) => frame.id === "task")?.result?.taskId)
      .toBeTypeOf("string");
    const taskId = decode(lines).find((frame) => frame.id === "task")?.result?.taskId;
    if (taskId === undefined) throw new Error("Expected accepted offline substitute task");
    expect(swarm.bus.taskGet(taskId).task.status).toBe("pending");
    input.end();
    expect(await result).toBe(0);
    expect(swarm.bus.taskGet(taskId).task.status).toBe("pending");
    for (let step = 0; step < 12 && swarm.bus.taskGet(taskId).task.status !== "completed"; step++)
      await swarm.runtime.pump();
    const observer = createConnection(daemon.endpoint);
    cleanup.push(async () => {
      observer.destroy();
    });
    const observed: Buffer[] = [];
    observer.on("data", (chunk: Buffer) => observed.push(Buffer.from(chunk)));
    observer.write(
      request("observer", "daemon/initialize", { protocolVersion: "0.1" }) +
        request("get", "task/get", { taskId }),
    );
    await expect
      .poll(() => decode(observed).find((frame) => frame.id === "get")?.result?.task?.status)
      .toBe("completed");
  });
});
