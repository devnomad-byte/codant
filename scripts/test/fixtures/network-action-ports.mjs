// C2: actual action and adapter source; only named, bounded business IO is replaced.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import path from "node:path";
import { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createNetworkTransportPorts } from "./network-transport-ports.mjs";

export function createNetworkActionPorts() {
  const base = createNetworkTransportPorts(),
    { state, deny } = base;
  const root = "/finite/ddd27-actions",
    diagnostics = [],
    transfers = [],
    signals = [],
    networks = [];
  let identities = 0,
    input,
    runtime = "node",
    environment = Object.freeze({}),
    exitCode;
  class FiniteSignal {
    constructor(parts = []) {
      this.parts = parts;
      this.listeners = new Set();
      this.aborted = false;
      signals.push(this);
      assert.ok(signals.length <= 32);
    }
    throwIfAborted() {
      for (const part of this.parts) part.throwIfAborted();
      if (this.aborted) throw this.reason;
    }
    addEventListener(event, callback, options) {
      assert.equal(event, "abort");
      assert.equal(typeof callback, "function");
      assert.equal(options.once, true);
      assert.ok(this.listeners.size < 4);
      this.listeners.add(callback);
    }
    removeEventListener(event, callback) {
      assert.equal(event, "abort");
      assert.ok(this.listeners.delete(callback));
    }
  }
  class FiniteController {
    signal = new FiniteSignal();
    abort(reason) {
      this.signal.aborted = true;
      this.signal.reason = reason ?? new Error("Finite abort");
      for (const callback of this.signal.listeners) callback();
    }
  }
  const any = (parts) => {
    assert.ok(Array.isArray(parts) && parts.length >= 1 && parts.length <= 2);
    for (const signal of parts)
      if (!(signal instanceof FiniteSignal)) return deny("unknown action signal");
    return new FiniteSignal([...parts]);
  };
  const stderr = {
    write(value, callback) {
      if (typeof value !== "string" || Buffer.byteLength(value) > 2048 || diagnostics.length >= 8)
        return deny("action diagnostic budget");
      diagnostics.push(value);
      callback?.();
      return true;
    },
  };
  const stdin = {
    isTTY: false,
    destroy: () => deny("unexpected action stdin destruction"),
    async *[Symbol.asyncIterator]() {
      if (!Buffer.isBuffer(input) || input.length > 65536) return deny("unknown action stdin");
      const original = input;
      input = undefined;
      yield original;
    },
  };
  const process = {
    platform: "linux",
    execPath: "/finite/node",
    execArgv: Object.freeze(["--use-env-proxy"]),
    cwd: () => root,
    stdin,
    stderr,
    stdout: { write: () => deny("unexpected successful importer material") },
    get env() {
      return environment;
    },
    get versions() {
      return runtime === "bun"
        ? Object.freeze({ node: "24.18.0", bun: "finite" })
        : Object.freeze({ node: "24.18.0" });
    },
    get exitCode() {
      return exitCode;
    },
    set exitCode(value) {
      assert.equal(value, 1);
      exitCode = value;
    },
  };
  const blocked = (name) => () => deny("action " + name);
  const fs = Object.fromEntries(
    [
      "accessSync",
      "closeSync",
      "existsSync",
      "fstatSync",
      "lstatSync",
      "openSync",
      "readFileSync",
      "readSync",
    ].map((name) => [name, blocked("fs." + name)]),
  );
  fs.constants = Object.freeze({ X_OK: 1, O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 });
  fs.realpathSync = Object.assign(
    (value) => {
      if (value !== root) return deny("unmapped action physical root");
      return root;
    },
    { native: blocked("fs.realpathSync.native") },
  );
  const fsPromises = Object.fromEntries(
    ["appendFile", "lstat", "mkdir", "open", "opendir", "readFile", "stat"].map((name) => [
      name,
      blocked("fsPromises." + name),
    ]),
  );
  fsPromises.realpath = async (value) => {
    if (value !== root) return deny("unmapped importer root");
    return root;
  };
  class BusStorageError extends Error {}
  const blockedConstructor = (name) =>
    function DeniedConstructor() {
      deny(name);
    };
  const ports = {
    ...base,
    state: Object.assign(state, { diagnostics, transfers, networks }),
    native: {
      ...base.native,
      "node:crypto": {
        createHash,
        createHmac,
        randomBytes(size) {
          assert.equal(size, 32);
          return Buffer.alloc(size, 0x53);
        },
        randomUUID() {
          if (++identities > 32) return deny("action identity budget");
          return "00000000-0000-4000-8000-" + String(identities).padStart(12, "0");
        },
      },
      "node:fs": fs,
      "node:fs/promises": fsPromises,
      "node:path": { ...path.posix, posix: path.posix, win32: path.win32 },
      "node:stream": { ...base.native["node:stream"], Duplex },
      "node:string_decoder": { StringDecoder },
      "node:url": { ...base.native["node:url"], fileURLToPath },
      "node:os": { homedir: blocked("os.homedir") },
      "node:child_process": { spawn: blocked("child_process.spawn") },
      "node:module": { createRequire: blocked("native loading") },
      yaml: { parseDocument: blocked("non-current skill document parsing") },
    },
    peripheral: {
      "packages/core/src/bus/command-draft.ts": { BusStorageError },
      "packages/core/src/sandbox/manager.ts": {
        SandboxManager: blockedConstructor("physical SandboxManager"),
      },
      "packages/core/src/sandbox/platform-launch.ts": {
        resolvePlatformArgv: blocked("physical argv preparation"),
      },
      "packages/core/src/sandbox/sandbox-execution.ts": {
        runSandboxExecution: blocked("physical sandbox execution"),
      },
      "packages/core/src/sandbox/linux-read-scope.ts": {
        LinuxReadScope: blockedConstructor("Linux read scope"),
      },
      "packages/core/src/sandbox/macos-read-scope.ts": {
        MacosReadScope: blockedConstructor("macOS read scope"),
      },
    },
    globals: {
      ...base.globals,
      process,
      AbortController: FiniteController,
      AbortSignal: Object.freeze({ any }),
      fetch: async (url, options) => {
        if (
          url !== "https://api.github.com/repos/approved/fixture/commits/main" ||
          options.method !== "GET" ||
          options.redirect !== "manual" ||
          !(options.signal instanceof FiniteSignal) ||
          transfers.length >= 2
        )
          return deny("unknown importer transport");
        const original = { url, options, closed: false };
        transfers.push(original);
        return {
          status: 503,
          body: {
            async cancel() {
              assert.equal(original.closed, false);
              original.closed = true;
            },
          },
        };
      },
    },
    root,
    signal: () => new FiniteSignal(),
    ownNetwork(value) {
      assert.ok(networks.length < 8);
      networks.push(value);
      return value;
    },
    child(value, env, kind = "node") {
      assert.equal(input, undefined);
      assert.ok(["node", "bun"].includes(kind));
      input = Buffer.from(JSON.stringify(value));
      environment = Object.freeze({ ...env });
      runtime = kind;
      exitCode = undefined;
    },
    finish() {
      assert.equal(input, undefined, "original importer input remains unread");
      assert.ok(
        signals.every((signal) => signal.listeners.size === 0),
        "finite original abort observer remains owned",
      );
      assert.ok(
        transfers.every((original) => original.closed),
        "original finite importer response remains owned",
      );
      assert.ok(
        networks.every((network) => network.state === "closed"),
        "original action network remains owned",
      );
      base.finish();
    },
  };
  return ports;
}
