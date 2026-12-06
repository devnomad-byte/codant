// S4 C3 finite diagnostics and original-network ports; no product host IO.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createNetworkTransportPorts } from "./network-transport-ports.mjs";

export function createNetworkStatusPorts() {
  const base = createNetworkTransportPorts(),
    { state, deny } = base;
  const writes = [],
    output = [],
    networks = [];
  let identity = 0,
    monotonic = 0,
    wall = 1000,
    mode = "sync";
  const blocked = (name) => () => deny("S4 status " + name);
  class Diagnostics extends EventEmitter {
    on(event, callback) {
      if (
        !["error", "drain"].includes(event) ||
        typeof callback !== "function" ||
        this.listenerCount(event) >= 2
      )
        return deny("unknown status diagnostic observer");
      return super.on(event, callback);
    }
    write(line, encoding, callback) {
      assert.equal(encoding, "utf8");
      assert.equal(typeof callback, "function");
      assert.ok(typeof line === "string" && Buffer.byteLength(line) <= 2048 && writes.length < 80);
      const original = { line, callback, mode, confirmed: false };
      writes.push(original);
      if (mode === "sync") {
        original.confirmed = true;
        callback();
      }
      return mode !== "blocked";
    }
  }
  const stderr = new Diagnostics();
  const stdout = Object.freeze({
    isTTY: false,
    write(value) {
      assert.ok(
        typeof value === "string" && Buffer.byteLength(value) <= 256 * 1024 && output.length < 4,
      );
      output.push(value);
      return true;
    },
  });
  class FixedDate extends Date {
    constructor(value) {
      super(value === undefined ? wall : value);
    }
    static now() {
      return wall;
    }
  }
  const processPort = Object.freeze({
    env: Object.freeze({ NODE_ENV: "production", DEV: "false", NO_COLOR: "1" }),
    platform: "linux",
    arch: "x64",
    versions: Object.freeze({ node: "24.18.0" }),
    version: "v24.18.0",
    argv: Object.freeze([]),
    stdout,
    stderr,
    stdin: Object.freeze({ isTTY: false }),
    cwd: () => "/finite/ddd27-status",
    on: blocked("process.on"),
    exit: blocked("process.exit"),
  });
  const fs = Object.fromEntries(
    [
      "accessSync",
      "closeSync",
      "fstatSync",
      "lstatSync",
      "openSync",
      "readSync",
      "readFileSync",
      "existsSync",
    ].map((name) => [name, blocked("fs." + name)]),
  );
  fs.constants = Object.freeze({ O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 });
  fs.realpathSync = Object.assign(blocked("fs.realpathSync"), {
    native: blocked("fs.realpathSync.native"),
  });
  const performance = Object.freeze({ now: () => monotonic });
  return {
    ...base,
    state: Object.assign(state, { writes, output, networks }),
    native: {
      ...base.native,
      "node:crypto": {
        createHash,
        randomUUID() {
          if (++identity > 8) return deny("status identity budget");
          return "00000000-0000-4000-8000-" + String(identity).padStart(12, "0");
        },
      },
      "node:fs": fs,
      "node:path": { ...path.posix, posix: path.posix },
      "node:string_decoder": { StringDecoder },
      "node:perf_hooks": { performance },
      "node:process": processPort,
      "node:tty": { isatty: () => false },
      "node:os": {
        platform: () => "linux",
        release: () => "finite",
        homedir: blocked("homedir"),
        tmpdir: blocked("tmpdir"),
      },
    },
    globals: {
      ...base.globals,
      process: processPort,
      Date: FixedDate,
      performance,
      atob(value) {
        assert.ok(typeof value === "string" && value.length <= 1024);
        return Buffer.from(value, "base64").toString("binary");
      },
    },
    own(network) {
      assert.ok(networks.length < 8);
      networks.push(network);
      return network;
    },
    writeMode(value) {
      assert.ok(["sync", "blocked", "error"].includes(value));
      mode = value;
    },
    confirmWrite(index, error) {
      const original = writes[index];
      assert.ok(original && !original.confirmed);
      original.confirmed = true;
      original.callback(error);
    },
    diagnosticEvent(event, cause) {
      assert.ok(["error", "drain"].includes(event));
      stderr.emit(event, cause);
    },
    observers(event) {
      return stderr.listenerCount(event);
    },
    time(milliseconds, wallTime = wall + milliseconds) {
      assert.ok(Number.isInteger(milliseconds) && milliseconds >= 0 && milliseconds <= 2000);
      monotonic += milliseconds;
      wall = wallTime;
      base.clock.advance(milliseconds);
    },
    finish() {
      assert.ok(
        writes.every((write) => write.confirmed),
        "original stderr callback is still owned",
      );
      assert.equal(stderr.listenerCount("error"), 0);
      assert.equal(stderr.listenerCount("drain"), 0);
      assert.ok(networks.every((network) => network.state === "closed"));
      base.finish();
    },
  };
}
