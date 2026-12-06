// S4 C only: original network classes keep all business IO inside frozen memory ports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createNetworkTransportPorts } from "./network-transport-ports.mjs";

export function createNetworkOwnerPorts() {
  const base = createNetworkTransportPorts(),
    { state, deny } = base;
  let identities = 0;
  const diagnostics = [],
    disposals = [];
  const blocked = (name) => () => deny("S4 owner " + name);
  class MemoryDiagnostics extends EventEmitter {
    on(event, callback) {
      if (
        !["error", "drain"].includes(event) ||
        typeof callback !== "function" ||
        this.listenerCount(event) >= 2
      )
        return deny("unknown S4 diagnostic observer");
      return super.on(event, callback);
    }
    write(value, encoding, callback) {
      if (typeof value !== "string" || Buffer.byteLength(value) > 2048 || diagnostics.length >= 16)
        return deny("S4 diagnostic budget");
      if (encoding !== undefined && typeof encoding !== "function" && encoding !== "utf8")
        return deny("unknown S4 diagnostic encoding");
      if (callback !== undefined && typeof callback !== "function")
        return deny("unknown S4 diagnostic callback");
      diagnostics.push(value);
      (typeof encoding === "function" ? encoding : callback)?.();
      return true;
    }
  }
  const stderr = new MemoryDiagnostics();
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
  // Only the unrelated bus-storage error classifier is substituted, never network/owner logic.
  class BusStorageError extends Error {}
  return {
    ...base,
    state: Object.assign(state, { diagnostics, disposals }),
    native: {
      ...base.native,
      "node:crypto": {
        createHash,
        randomUUID() {
          if (++identities > 8) return deny("S4 owner identity budget");
          return "00000000-0000-4000-8000-" + String(identities).padStart(12, "0");
        },
      },
      "node:fs": fs,
      "node:path": { ...path.posix, posix: path.posix },
      "node:string_decoder": { StringDecoder },
      "node:perf_hooks": { performance: Object.freeze({ now: () => 0 }) },
      "@codant/core/bus": { BusStorageError },
    },
    globals: {
      ...base.globals,
      Date: Object.freeze({ now: () => 0 }),
      clearInterval(handle) {
        if (handle !== undefined) deny("unknown S4 owner interval");
      },
      process: Object.freeze({ ...base.globals.process, arch: "x64", stderr }),
    },
    disposed(name) {
      assert.ok(disposals.length < 16);
      disposals.push(name);
    },
    finish() {
      assert.equal(
        stderr.listenerCount("error"),
        0,
        "original diagnostic error observer remains owned",
      );
      assert.equal(
        stderr.listenerCount("drain"),
        0,
        "original diagnostic drain observer remains owned",
      );
      base.finish();
    },
  };
}
