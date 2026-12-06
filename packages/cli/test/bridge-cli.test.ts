import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const fixture = fileURLToPath(new URL("../../api/test/fixtures/daemon.mjs", import.meta.url));
const guard = new URL("../../api/test/fixtures/offline-hooks.mjs", import.meta.url).href;
const PROTOCOL_VERSION = "0.1";
const children = new Set<Buffered>();

interface Buffered {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<number>;
  readStdout(): string;
  readStderr(): string;
  waitLine(stream: "stdout" | "stderr", index: number, timeoutMs?: number): Promise<string>;
}

function buffered(args: readonly string[], env: NodeJS.ProcessEnv, program = entry): Buffered {
  if (program === entry && args[0] === "serve" && args[1] !== "--stdio") {
    throw new Error("Use the injected daemon fixture, never production serve");
  }
  const child = spawn(process.execPath, ["--import", guard, program, ...args], {
    env: { ...process.env, NODE_OPTIONS: undefined, ...env },
    stdio: program === fixture ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
  const text = (chunks: readonly Buffer[]): string => Buffer.concat([...chunks]).toString("utf8");
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  const proc: Buffered = {
    child,
    exited,
    readStdout: () => text(stdout),
    readStderr: () => text(stderr),
    waitLine(stream, index, timeoutMs = 6000): Promise<string> {
      return new Promise((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
          const lines = text(stream === "stdout" ? stdout : stderr)
            .split("\n")
            .filter((line) => line.length > 0);
          if (lines.length > index) resolve(lines[index] ?? "");
          else if (child.exitCode !== null || child.signalCode !== null)
            reject(new Error(`Child exited: ${text(stderr)}`));
          else if (Date.now() - started > timeoutMs) reject(new Error(`waitLine timeout ${index}`));
          else setTimeout(check, 20);
        };
        check();
      });
    },
  };
  children.add(proc);
  return proc;
}

function rpcLine(id: string, method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

async function stop(proc: Buffered): Promise<void> {
  if (proc.child.exitCode === null && proc.child.signalCode === null) {
    if (proc.child.connected) proc.child.send("stop");
    else proc.child.kill();
  }
  const timer = setTimeout(() => proc.child.kill("SIGKILL"), 2000);
  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
    children.delete(proc);
  }
}

async function startFixture(data: string): Promise<{ proc: Buffered; instanceId: string }> {
  const proc = buffered([data], {}, fixture);
  const ready = await new Promise<{ ready: boolean; instanceId: string }>((resolve, reject) => {
    proc.child.once("message", (message) => {
      if (
        message !== null &&
        typeof message === "object" &&
        "ready" in message &&
        "instanceId" in message &&
        typeof message.instanceId === "string"
      ) {
        resolve({ ready: message.ready === true, instanceId: message.instanceId });
      } else reject(new Error(`Invalid offline fixture readiness: ${JSON.stringify(message)}`));
    });
    void proc.exited.then(() => reject(new Error(proc.readStderr())), reject);
  });
  expect(ready.ready).toBe(true);
  return { proc, instanceId: ready.instanceId };
}

describe("cli bridge and serve --stdio (DDD 03)", () => {
  let root: string;
  let data: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "codant-bridgecli-"));
    data = join(root, "data");
  });

  afterEach(async () => {
    for (const proc of [...children]) await stop(proc);
    await rm(root, { recursive: true, force: true });
  });

  it("help lists bridge and serve --stdio (B10)", async () => {
    const proc = buffered(["--help"], { CODANT_DATA_DIR: data });
    const [code] = await Promise.all([proc.exited, proc.waitLine("stdout", 5)]);
    expect(code).toBe(0);
    const text = proc.readStdout();
    expect(text).toContain("bridge");
    expect(text).toContain("--stdio");
  });

  it.each([["bridge"], ["serve", "--stdio"]])(
    "%j exits 1 with actionable stderr and empty stdout without a daemon (B01)",
    async (...args) => {
      const proc = buffered(args, { CODANT_DATA_DIR: join(root, "absent") });
      const code = await proc.exited;
      expect(code).toBe(1);
      expect(proc.readStdout()).toBe("");
      expect(proc.readStderr()).toContain("codant serve");
    },
  );

  it("bridge relays a real handshake; daemon survives killing the bridge (B02/B04)", async () => {
    const serve = await startFixture(data);

    const bridge = buffered(["bridge"], { CODANT_DATA_DIR: data });
    bridge.child.stdin.write(
      rpcLine("1", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }) + "\n",
    );
    const init = JSON.parse(await bridge.waitLine("stdout", 0));
    expect(init.result.instanceId).toBe(serve.instanceId);
    bridge.child.stdin.write(rpcLine("2", "daemon/ping", {}) + "\n");
    const ping = JSON.parse(await bridge.waitLine("stdout", 1));
    expect(ping.result.instanceId).toBe(serve.instanceId);

    // 杀桥（B04）：daemon 存活，新桥立即可连。
    await stop(bridge);
    const second = buffered(["bridge"], { CODANT_DATA_DIR: data });
    second.child.stdin.write(
      rpcLine("1", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }) + "\n",
    );
    const again = JSON.parse(await second.waitLine("stdout", 0));
    expect(again.result.instanceId).toBe(serve.instanceId);
    second.child.stdin.end();
    const secondCode = await second.exited;
    expect(secondCode).toBe(0);

    await stop(serve.proc);
  }, 15000);

  it("serve --stdio proxies the existing daemon with pure JSONL and leaves it alive (B08/B09)", async () => {
    const serve = await startFixture(data);
    const proc = buffered(["serve", "--stdio"], { CODANT_DATA_DIR: data });

    proc.child.stdin.write(
      rpcLine("1", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }) + "\n",
    );
    const init = JSON.parse(await proc.waitLine("stdout", 0));
    expect(init.result.instanceId).toBe(serve.instanceId);
    proc.child.stdin.write(rpcLine("2", "daemon/ping", {}) + "\n");
    await proc.waitLine("stdout", 1);

    for (const line of proc.readStdout().split("\n").filter(Boolean)) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    proc.child.stdin.end();
    const code = await proc.exited;
    expect(code).toBe(0);
    expect(proc.readStderr()).toBe("");
    const bridge = buffered(["bridge"], { CODANT_DATA_DIR: data });
    bridge.child.stdin.write(
      rpcLine("again", "daemon/initialize", { protocolVersion: PROTOCOL_VERSION }) + "\n",
    );
    expect(JSON.parse(await bridge.waitLine("stdout", 0)).result.instanceId).toBe(serve.instanceId);
    bridge.child.stdin.end();
    expect(await bridge.exited).toBe(0);
  }, 15000);

  it("serve --stdio is rejected when the interactive flags leak into other commands", async () => {
    const proc = buffered(["bridge", "--ascii"], { CODANT_DATA_DIR: data });
    const code = await proc.exited;
    expect(code).toBe(1);
    expect(proc.readStderr()).toContain("--help");
  });
});
