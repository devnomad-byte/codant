// S5 only: original HTTP parsers and decoding streams, finite network/FS/abort owners.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { Readable, Transform, Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { checkServerIdentity } from "node:tls";
import { createGunzip, createInflate, createInflateRaw, createBrotliDecompress } from "node:zlib";
import { createNetworkTransportPorts } from "./network-transport-ports.mjs";

export function createNetworkGetPorts() {
  const base = createNetworkTransportPorts(),
    { state, deny } = base;
  const signals = [],
    decoders = [],
    networks = [],
    certificates = [];
  let identities = 0;
  const blocked = (name) => () => deny("S5 " + name);
  class Signal {
    constructor() {
      this.listeners = new Set();
      this.aborted = false;
      signals.push(this);
      assert.ok(signals.length <= 64);
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    addEventListener(event, callback, options) {
      assert.equal(event, "abort");
      assert.equal(options?.once, true);
      assert.equal(typeof callback, "function");
      assert.ok(this.listeners.size < 8);
      this.listeners.add(callback);
    }
    removeEventListener(event, callback) {
      assert.equal(event, "abort");
      this.listeners.delete(callback);
    }
    abort(reason) {
      if (this.aborted) return;
      this.aborted = true;
      this.reason = reason ?? new Error("Finite S5 cancellation");
      const original = [...this.listeners];
      this.listeners.clear();
      for (const callback of original) callback();
    }
  }
  class Controller {
    signal = new Signal();
    abort(reason) {
      this.signal.abort(reason);
    }
  }
  const any = (parts) => {
    assert.ok(Array.isArray(parts) && parts.length === 2);
    for (const part of parts) assert.ok(part instanceof Signal);
    const combined = new Signal();
    const abort = () => {
      const failed = parts.find((part) => part.aborted);
      if (!failed) return deny("unknown S5 composed cancellation");
      for (const part of parts) part.removeEventListener("abort", abort);
      combined.abort(failed.reason);
    };
    for (const part of parts) part.addEventListener("abort", abort, { once: true });
    if (parts.some((part) => part.aborted)) abort();
    return combined;
  };
  const connection = (options, secure) => {
    assert.ok([4, 6].includes(options.family));
    assert.equal(base.native["node:net"].isIP(options.host), options.family);
    assert.ok([80, 443].includes(options.port));
    assert.ok(state.connections.length < 16);
    const expected = secure
      ? ["checkServerIdentity", "family", "host", "port", "rejectUnauthorized", "servername"]
      : ["family", "host", "port"];
    assert.deepEqual(Object.keys(options).sort(), expected);
    if (secure) {
      assert.equal(options.servername, "approved.example");
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(typeof options.checkServerIdentity, "function");
    }
    const socket = base.socket("S5 numeric " + state.connections.length);
    socket.connecting = false;
    if (secure) socket.encrypted = true;
    state.connections.push({ options, socket, secure });
    return socket;
  };
  const request = (options, secure) => {
    assert.deepEqual(Object.keys(options).sort(), [
      "createConnection",
      "family",
      "headers",
      "hostname",
      "maxHeaderSize",
      "method",
      "path",
      "port",
    ]);
    assert.equal(options.method, "GET");
    assert.equal(options.maxHeaderSize, 16384);
    assert.equal(typeof options.createConnection, "function");
    assert.equal(base.native["node:net"].isIP(options.hostname), options.family);
    assert.ok(options.path.startsWith("/") && options.path.length <= 1024);
    assert.deepEqual(Object.keys(options.headers).sort(), [
      "accept-encoding",
      "connection",
      "host",
      "user-agent",
    ]);
    assert.equal(options.headers.host, "approved.example");
    assert.equal(options.headers.connection, "close");
    assert.equal(
      options.headers["accept-encoding"],
      secure ? "gzip, deflate, br" : "gzip, deflate",
    );
    assert.ok(state.requests.length < 16);
    const before = state.connections.length;
    const original = (secure ? httpsRequest : httpRequest)(options);
    assert.equal(
      state.connections.length,
      before + 1,
      "actual Node consumer did not take fixed createConnection",
    );
    const record = {
      request: original,
      options,
      socket: state.connections.at(-1).socket,
      secure,
      closed: false,
    };
    state.requests.push(record);
    original.once("close", () => {
      record.closed = true;
    });
    return original;
  };
  const decoder = (factory) => (options) => {
    assert.equal(options.chunkSize, 16384);
    assert.equal(options.highWaterMark, 16384);
    assert.deepEqual(Object.keys(options).sort(), ["chunkSize", "highWaterMark"]);
    assert.ok(decoders.length < 8);
    const stream = factory(options),
      original = { stream, closed: false };
    decoders.push(original);
    stream.once("close", () => {
      original.closed = true;
    });
    return stream;
  };
  const fs = Object.fromEntries(
    ["closeSync", "fstatSync", "lstatSync", "openSync", "readSync"].map((name) => [
      name,
      blocked("fs." + name),
    ]),
  );
  fs.constants = Object.freeze({ O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 });
  fs.realpathSync = Object.assign(blocked("fs.realpathSync"), {
    native: blocked("fs.realpathSync.native"),
  });
  class BusError extends Error {}
  class BusStorageError extends Error {}
  class DelegateCancellationReceipt extends Error {}
  const relative = {
    "sandbox/execute": {
      combineOutput: blocked("unused bash combineOutput"),
      SANDBOX_MAX_OUTPUT_BYTES: 65536,
    },
    "bus/signals": { BusError },
    "bus/command-draft": { BusStorageError },
    "ant/delegate": {
      DelegateCancellationReceipt,
      delegateToolSpecs: () => [],
      executeDelegateTool: blocked("delegate"),
    },
    "search/kimi": { executeKimiWebSearch: blocked("model search") },
    "search/kimi-input": {
      parseKimiSearchArgs: blocked("search parse"),
      validateKimiSearchSettings: blocked("search config"),
    },
    "ant/file-action": { executeFileActionResult: blocked("file action") },
    "ant/command-action": { executeCommandActionResult: blocked("command action") },
    "ant/mcp-action": {
      executeMcpActionResult: blocked("MCP action"),
      preflightMcpAction: blocked("MCP preflight"),
    },
    "ant/hook-action": { executeHookAction: blocked("hook command") },
    "ant/tools": { executeScoutTool: blocked("Scout IO") },
    "ant/memory-tools": {
      memoryToolSpecsV2: () => [],
      executeMemoryToolV2: blocked("memory read"),
    },
    "ant/git-tools": { gitToolSpecs: () => [], executeGitTool: blocked("git read") },
    "ant/worker-tool-specs": {
      workerToolSpecs: () => [
        {
          name: "web_fetch",
          parameters: { required: ["url"], properties: { url: { type: "string" } } },
        },
      ],
    },
    "ant/patch-format": { parsePatch: blocked("patch parse") },
    "ant/plan": { parsePlanArgs: blocked("plan parse"), renderPlan: blocked("plan render") },
    "ant/context-budget": { pruneToolResult: blocked("unused model result pruning") },
    "ant/worker-role": {
      workerCaste(value) {
        assert.ok(value === undefined || value === "worker");
        return "worker";
      },
      workerRoleAllows(caste, name) {
        assert.equal(caste, "worker");
        assert.equal(name, "web_fetch");
        return true;
      },
    },
    "skills/skill-tools": {
      isSkillTool: (name) => {
        assert.equal(name, "web_fetch");
        return false;
      },
    },
    "skills/package-tools": {
      isSkillPackageTool: (name) => {
        assert.equal(name, "web_fetch");
        return false;
      },
    },
    "ant/skill-package-action": {
      executeSkillPackageAction: blocked("skill action"),
      preflightSkillPackageAction: blocked("skill preflight"),
    },
  };
  return {
    ...base,
    state: Object.assign(state, { networks, signals, decoders, certificates }),
    relative,
    native: {
      ...base.native,
      "node:crypto": {
        createHash,
        randomUUID() {
          assert.ok(++identities <= 16);
          return "00000000-0000-4000-8000-" + String(identities).padStart(12, "0");
        },
      },
      "node:fs": fs,
      "node:fs/promises": { open: blocked("fs.open"), stat: blocked("fs.stat") },
      "node:path": { ...path.posix, posix: path.posix },
      "node:string_decoder": { StringDecoder },
      "node:net": { ...base.native["node:net"], connect: (options) => connection(options, false) },
      "node:http": { ...base.native["node:http"], request: (options) => request(options, false) },
      "node:https": { request: (options) => request(options, true) },
      "node:tls": {
        connect: (options) => connection(options, true),
        checkServerIdentity(host, cert) {
          certificates.push(host);
          assert.ok(certificates.length <= 4);
          return checkServerIdentity(host, cert);
        },
      },
      "node:stream": { Readable, Transform, Duplex },
      "node:zlib": {
        createGunzip: decoder(createGunzip),
        createInflate: decoder(createInflate),
        createInflateRaw: decoder(createInflateRaw),
        createBrotliDecompress: decoder(createBrotliDecompress),
      },
    },
    globals: {
      ...base.globals,
      Headers,
      Response,
      ReadableStream,
      AbortController: Controller,
      AbortSignal: Object.freeze({ any }),
      process: Object.freeze({ ...base.globals.process, arch: "x64" }),
    },
    controller: () => new Controller(),
    own(network) {
      assert.ok(networks.length < 16);
      networks.push(network);
      return network;
    },
    respond(record, status, headers, bytes, complete = true) {
      assert.ok(state.requests.includes(record));
      assert.ok(Buffer.isBuffer(bytes) && bytes.length <= 128 * 1024);
      assert.ok(["200 OK", "302 Found"].includes(status));
      assert.ok(Object.keys(headers).length <= 3);
      for (const [name, value] of Object.entries(headers)) {
        assert.ok(["content-type", "content-encoding", "location"].includes(name));
        assert.ok(typeof value === "string" && value.length <= 256 && !/[\r\n]/u.test(value));
      }
      const head = Buffer.from(
        `HTTP/1.1 ${status}\r\n${Object.entries(headers)
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join(
            "",
          )}content-length: ${complete ? bytes.length : 100000}\r\nconnection: close\r\n\r\n`,
      );
      record.socket.feed(head);
      for (let at = 0; at < bytes.length; at += 16384)
        record.socket.feed(bytes.subarray(at, at + 16384));
      if (complete) record.socket.feed(null);
    },
    finish() {
      assert.ok(
        signals.every((signal) => signal.listeners.size === 0),
        "original GET abort observer remains",
      );
      assert.ok(
        decoders.every((original) => original.closed),
        "original decoder close remains unknown",
      );
      assert.ok(
        networks.every((network) => network.state === "closed"),
        "original GET network remains owned",
      );
      base.finish();
    },
  };
}
