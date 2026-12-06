// S1 only: no native process, network, timer, write or cleanup capability.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Duplex } from "node:stream";
import { domainToASCII, fileURLToPath } from "node:url";

export function createNetworkPolicyPorts() {
  const state = { denied: [], spawn: 0, fs: [], loaded: new Set(), closed: false };
  const files = new Map([
    ["/proc/version", "Finite Linux fixture"],
    ["/network-policy/config.toml", ""],
  ]);
  const deny = (label) => {
    state.denied.push(label);
    throw new Error("S1 forbidden capability: " + label);
  };
  const blocked = (label) => () => deny(label);
  const read = (file, encoding) => {
    assert.equal(state.closed, false);
    assert.equal(encoding, "utf8");
    if (!files.has(file)) return deny("unmapped file read");
    state.fs.push(file);
    return files.get(file);
  };
  const fs = Object.fromEntries(
    [
      "accessSync",
      "closeSync",
      "fstatSync",
      "lstatSync",
      "openSync",
      "readSync",
      "mkdirSync",
      "mkdtempSync",
    ].map((name) => [name, blocked("fs." + name)]),
  );
  fs.constants = Object.freeze({ X_OK: 1 });
  fs.readFileSync = read;
  fs.realpathSync = Object.assign(blocked("realpathSync"), {
    native: blocked("realpathSync.native"),
  });
  fs.existsSync = (file) => {
    if (file !== "/usr/bin/sandbox-exec") return deny("unmapped exists");
    state.fs.push(file);
    return true;
  };
  const native = {
    "node:fs": fs,
    "node:fs/promises": { readFile: async (...args) => read(...args) },
    "node:child_process": {
      spawn: () => {
        state.spawn++;
        return deny("spawn");
      },
    },
    "node:os": { homedir: blocked("homedir"), tmpdir: blocked("tmpdir") },
    "node:crypto": { createHash, randomUUID: blocked("randomUUID") },
    "node:net": {
      BlockList,
      isIP,
      createServer: blocked("net.createServer"),
      connect: blocked("net.connect"),
    },
    "node:dns/promises": { lookup: blocked("dns.lookup") },
    "node:http": { createServer: blocked("http.createServer"), request: blocked("http.request") },
    "node:stream": { Duplex },
    "node:url": { domainToASCII, fileURLToPath },
    "node:path": { ...path.posix, posix: path.posix, win32: path.win32 },
    "node:string_decoder": { StringDecoder },
  };
  const globals = {
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    DOMException,
    Error,
    TypeError,
    RangeError,
    AggregateError,
    process: Object.freeze({
      env: Object.freeze({}),
      platform: "linux",
      cwd: () => "/network-policy/workspace",
    }),
    fetch: blocked("fetch"),
    setTimeout: blocked("setTimeout"),
    clearTimeout: blocked("clearTimeout"),
    setInterval: blocked("setInterval"),
    clearInterval: blocked("clearInterval"),
    console: Object.freeze({
      log: blocked("console"),
      warn: blocked("console"),
      error: blocked("console"),
    }),
  };
  return {
    state,
    native,
    globals,
    deny,
    setConfig(text) {
      assert.equal(typeof text, "string");
      assert.ok(Buffer.byteLength(text) <= 256 * 1024);
      files.set("/network-policy/config.toml", text);
    },
    finish() {
      assert.deepEqual(state.denied, []);
      assert.equal(state.spawn, 0);
      state.closed = true;
    },
  };
}
