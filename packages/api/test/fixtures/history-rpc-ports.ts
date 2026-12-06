// Shared by the six original RPC groups: native private-D history IO and loopback TCP only.
import assert from "node:assert/strict";
import type { Dir } from "node:fs";
import type * as Fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type * as Net from "node:net";
import type * as Module from "node:module";
import { afterAll, vi } from "vitest";

type ReadFault = (
  file: FileHandle,
  buffer: Uint8Array,
  offset: number,
  length: number,
  position: number,
) => Promise<{ bytesRead: number }>;
const io = vi.hoisted(() => {
  const state = {
    root: undefined as string | undefined,
    port: undefined as number | undefined,
    preparing: false,
    verifying: false,
    listening: false,
    denied: 0,
    files: new Set<FileHandle>(),
    directories: new Set<Dir>(),
    gatedFiles: new Set<FileHandle>(),
    failedCloses: new Set<FileHandle>(),
    calls: [] as string[],
    faults: new Map<string, Error | ReadFault>(),
  };
  vi.stubGlobal("fetch", () => {
    state.denied++;
    throw new Error("External fetch forbidden");
  });
  return state;
});
export { io };
export const calls = io.calls;
export const faults = io.faults;
function deny(): never {
  io.denied++;
  throw new Error("Unreviewed RPC fixture operation");
}

vi.mock("../../../core/src/ant/worker.js", () => ({
  WorkerAnt: vi.fn(function () {
    io.denied++;
    throw new Error("Worker forbidden");
  }),
}));
vi.mock("node:child_process", () => {
  const forbidden = (): never => {
    io.denied++;
    throw new Error("Process execution forbidden");
  };
  return {
    spawn: forbidden,
    spawnSync: forbidden,
    exec: forbidden,
    execSync: forbidden,
    execFile: forbidden,
    execFileSync: forbidden,
    fork: forbidden,
  };
});
vi.mock("node:module", async (original) => {
  const native = await original<typeof Module>();
  return {
    ...native,
    createRequire: () => () => {
      io.denied++;
      throw new Error("Native require forbidden");
    },
  };
});
vi.mock("@codant/core/ant", async () => ({
  ...(await import("../../../core/src/ant/events.js")),
  ...(await import("../../../core/src/ant/permission.js")),
  ...(await import("../../../core/src/ant/session-permission-modes.js")),
}));
vi.mock("@codant/core/bus", async () => ({
  ...(await import("../../../core/src/bus/command-draft.js")),
  ...(await import("../../../core/src/bus/signals.js")),
  ...(await import("../../../core/src/bus/session-submission.js")),
}));
vi.mock("@codant/core/model", async () => ({
  ...(await import("../../../core/src/model/types.js")),
  ...(await import("../../../core/src/model/config.js")),
  runSmoke: () => deny(),
  readModelConfigText: () => deny(),
  resolveModelEndpoint: () => deny(),
  resolveModelBudgetContext: () => deny(),
}));
vi.mock("@codant/core/memory", () => ({
  projectScope: () => deny(),
  rollbackMemory: () => deny(),
}));
vi.mock("@codant/core/mcp", async () => ({
  ...(await import("../../../core/src/mcp/manager-inspection.js")),
  ...(await import("../../../core/src/mcp/manager-management.js")),
}));
vi.mock("node:net", async (original) => {
  const native = await original<typeof Net>();
  const forbidden = (): never => {
    io.denied++;
    throw new Error("Nonfixture socket forbidden");
  };
  const guarded = {
    ...native,
    connect: forbidden,
    Socket: new Proxy(native.Socket, { construct: forbidden }),
    Server: new Proxy(native.Server, { construct: forbidden }),
    createConnection(options: Net.TcpNetConnectOpts) {
      if (options.host !== "127.0.0.1" || io.port === undefined || options.port !== io.port)
        return forbidden();
      const socket = native.createConnection(options);
      socket.connect = forbidden;
      return socket;
    },
    createServer(options: Net.ServerOpts, listener: (socket: Net.Socket) => void) {
      if (!io.root || io.listening) return forbidden();
      const server = native.createServer(options, (socket) => {
        socket.connect = forbidden;
        listener(socket);
      });
      const listen = server.listen.bind(server);
      server.listen = ((port: number, host: string, ready: () => void) => {
        if (port !== 0 || host !== "127.0.0.1" || io.listening) return forbidden();
        io.listening = true;
        return listen(port, host, ready);
      }) as typeof server.listen;
      return server;
    },
  };
  return { ...guarded, default: guarded };
});
vi.mock("node:fs/promises", async (original) => {
  const native = await original<typeof Fs>();
  const { resolve, sep, join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const forbidden = (method: string): never => {
    io.denied++;
    throw new Error("Unreviewed history IO: " + method);
  };
  const check = (method: string, name: unknown): string => {
    if (typeof name !== "string" || !io.root) return forbidden(method);
    const absolute = resolve(name);
    if (absolute !== io.root && !absolute.startsWith(io.root + sep)) return forbidden(method);
    calls.push(method + ":" + name);
    return name;
  };
  return {
    ...Object.fromEntries(Object.keys(native).map((name) => [name, () => forbidden(name)])),
    constants: native.constants,
    async mkdtemp(prefix: string) {
      if (!io.preparing || prefix !== join(tmpdir(), "codant-ddd11-history-rpc-"))
        return forbidden("mkdtemp");
      io.root = await native.realpath(await native.mkdtemp(prefix));
      return io.root;
    },
    mkdir(name: string) {
      if (!io.preparing) return forbidden("mkdir");
      return native.mkdir(check("mkdir", name));
    },
    writeFile(name: string, raw: string, options: { flag: string }) {
      if (!io.preparing || options.flag !== "wx") return forbidden("writeFile");
      return native.writeFile(check("writeFile", name), raw, options);
    },
    readFile(name: string) {
      if (!io.verifying) return forbidden("readFile");
      return native.readFile(check("verifyReadFile", name));
    },
    lstat: (...args: Parameters<typeof native.lstat>) => {
      check("lstat", args[0]);
      return native.lstat(...args);
    },
    stat: (...args: Parameters<typeof native.stat>) => {
      check("stat", args[0]);
      return native.stat(...args);
    },
    realpath: (...args: Parameters<typeof native.realpath>) => {
      check("realpath", args[0]);
      return native.realpath(...args);
    },
    async open(name: string, flags: string) {
      check("open", name);
      if (flags !== "r") return forbidden("non-read open");
      const file = await native.open(name, flags);
      calls.push("openR:" + name);
      io.files.add(file);
      return new Proxy(file, {
        get(target, property) {
          if (property === "then") return undefined;
          if (property === "fd") return target.fd;
          if (property === "stat") return target.stat.bind(target);
          if (property === "read")
            return async (buffer: Uint8Array, offset: number, length: number, position: number) => {
              calls.push("readChunk:" + name);
              const fault = faults.get("readChunk:" + name);
              if (typeof fault === "function") {
                io.gatedFiles.add(target); // Capture the identical original data FD, not metadata FD.
                return fault(target, buffer, offset, length, position);
              }
              if (fault) throw fault;
              return target.read(buffer, offset, length, position);
            };
          if (property === "close")
            return async () => {
              const wasOpen = target.fd >= 0;
              await target.close(); // A controlled EIO never prevents actual native close.
              io.files.delete(target);
              calls.push((wasOpen ? "closeR:" : "closeRetry:") + name);
              const fault = faults.get("closeR:" + name);
              if (fault && io.gatedFiles.has(target)) {
                assert.ok(fault instanceof Error);
                io.failedCloses.add(target);
                throw fault;
              }
            };
          return forbidden("FileHandle." + String(property));
        },
      });
    },
    async opendir(name: string) {
      const directory = await native.opendir(check("opendir", name));
      io.directories.add(directory);
      return new Proxy(directory, {
        get(target, property) {
          if (property === "then") return undefined;
          if (property === "read") return target.read.bind(target);
          if (property === "close")
            return async () => {
              await target.close();
              io.directories.delete(target);
            };
          return forbidden("Dir." + String(property));
        },
      });
    },
  };
});

afterAll(() => vi.unstubAllGlobals());
