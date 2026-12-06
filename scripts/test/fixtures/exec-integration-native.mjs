// DDD24 B/C3: native names expose finite memory capabilities only.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

export function createIntegrationNative(ports, files, peer) {
  const { guard, deny } = ports;
  const denied = (name) => guard(() => deny(name));
  const paths = {};
  const pathCall = (implementation) =>
    guard((...values) => {
      assert.ok(values.length <= 16);
      for (const value of values) {
        assert.equal(typeof value, "string");
        ports.bytes(value, 4096);
      }
      const result = implementation(...values);
      ports.bytes(result, 8192);
      return result;
    });
  for (const name of [
    "basename",
    "dirname",
    "extname",
    "normalize",
    "join",
    "relative",
    "isAbsolute",
  ])
    paths[name] = guard((...values) => {
      for (const value of values) {
        assert.equal(typeof value, "string");
        ports.bytes(value, 4096);
      }
      assert.ok(values.length <= 16);
      return path.posix[name](...values);
    });
  paths.resolve = pathCall((...values) =>
    path.posix.resolve("/exec-integration/project", ...values),
  );
  paths.sep = "/";
  paths.delimiter = ":";
  paths.posix = Object.freeze({ ...paths });
  paths.win32 = Object.freeze(
    Object.fromEntries(
      [
        "basename",
        "dirname",
        "extname",
        "normalize",
        "join",
        "relative",
        "isAbsolute",
        "resolve",
      ].map((name) => [name, denied("Windows path branch " + name)]),
    ),
  );
  let digestOwners = 0;
  const boundedDigest = (algorithm, key, copyFrom, bytesUsed = 0) =>
    guard(() => {
      assert.equal(algorithm, "sha256");
      assert.ok(++digestOwners <= 512);
      if (key !== undefined) ports.bytes(key, 4096);
      const original =
        copyFrom ?? (key === undefined ? createHash(algorithm) : createHmac(algorithm, key));
      let used = bytesUsed,
        finished = false;
      const instance = {
        update: guard((value, encoding) => {
          assert.equal(finished, false);
          assert.ok(encoding === undefined || ["utf8", "utf-8"].includes(encoding));
          assert.ok((used += ports.bytes(value, 32 * 1024 * 1024)) <= 64 * 1024 * 1024);
          original.update(value, encoding);
          return instance;
        }),
        copy: guard((options) => {
          assert.equal(options, undefined);
          assert.equal(key, undefined);
          assert.equal(finished, false);
          assert.ok(digestOwners < 512);
          return boundedDigest(algorithm, undefined, original.copy(), used);
        }),
        digest: guard((encoding) => {
          assert.equal(finished, false);
          assert.ok(encoding === undefined || encoding === "hex");
          finished = true;
          return original.digest(encoding);
        }),
      };
      return instance;
    })();
  class FiniteTextDecoder extends TextDecoder {
    constructor(encoding = "utf-8", options) {
      guard(() => {
        assert.ok(["utf-8", "utf8"].includes(encoding));
        if (options)
          assert.ok(Object.keys(options).every((key) => ["fatal", "ignoreBOM"].includes(key)));
      })();
      super(encoding, options);
    }
    decode(value, options) {
      return guard(() => {
        if (value !== undefined) ports.bytes(value, 32 * 1024 * 1024);
        return super.decode(value, options);
      })();
    }
  }
  class FiniteStringDecoder extends StringDecoder {
    constructor(encoding = "utf8") {
      guard(() => assert.ok(["utf8", "utf-8"].includes(encoding)))();
      super(encoding);
    }
    write(value) {
      return guard(() => {
        ports.bytes(value, 64 * 1024);
        return super.write(value);
      })();
    }
    end(value) {
      return guard(() => {
        if (value !== undefined) ports.bytes(value, 64 * 1024);
        return super.end(value);
      })();
    }
  }
  let contexts = 0;
  class FiniteAsyncLocalStorage {
    #original = new AsyncLocalStorage();
    constructor() {
      guard(() => assert.ok(++contexts <= 32))();
    }
    run(value, callback, ...args) {
      return guard(() => {
        assert.equal(typeof callback, "function");
        assert.ok(args.length <= 8);
        return this.#original.run(value, guard(callback), ...args);
      })();
    }
    getStore() {
      return guard(() => this.#original.getStore())();
    }
    disable() {
      return guard(() => this.#original.disable())();
    }
    enterWith() {
      return deny("AsyncLocalStorage.enterWith");
    }
  }
  const immediateOwners = new Map();
  const scheduleImmediate = guard((callback, ...args) => {
    assert.equal(typeof callback, "function");
    assert.ok(args.length <= 8 && immediateOwners.size < 2048);
    const row = { active: true, pending: true };
    const token = Object.freeze({ unref: guard(() => token) });
    immediateOwners.set(token, row);
    const capability = ports.ownJob(
      Promise.resolve().then(
        guard(() => {
          if (!row.active) return;
          row.active = false;
          return guard(callback)(...args);
        }),
      ),
      "same finite immediate callback",
    );
    void capability.then(
      () => {
        row.pending = false;
      },
      () => {
        row.pending = false;
      },
    );
    return token;
  });
  const clearImmediate = guard((token) => {
    if (token === undefined) return;
    const row = immediateOwners.get(token);
    assert.ok(row, "unknown immediate capability");
    row.active = false;
  });
  const intervals = new Set();
  const issuedIntervals = new WeakSet();
  const interval = guard((callback, delay, ...args) => {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(delay) && delay > 0 && delay <= 300000);
    assert.ok(intervals.size < 32 && args.length <= 8);
    const token = { active: true, timer: undefined, count: 0 };
    const fire = guard(() => {
      if (!token.active) return;
      assert.ok(++token.count <= 16);
      const result = callback(...args);
      if (result?.then) ports.ownJob(result, "original interval callback");
      if (token.active) token.timer = ports.schedule(fire, delay);
    });
    token.timer = ports.schedule(fire, delay);
    token.unref = guard(() => {
      assert.ok(token.active);
      token.timer.unref();
      return token;
    });
    issuedIntervals.add(token);
    intervals.add(token);
    return token;
  });
  const clearInterval = guard((token) => {
    if (token === undefined) return;
    assert.ok(issuedIntervals.has(token), "unknown interval capability");
    if (!token.active) return;
    token.active = false;
    ports.clearTimer(token.timer);
    intervals.delete(token);
  });
  const delay = guard((milliseconds, value, options = {}) => {
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 300000);
    const signal = options.signal;
    signal?.throwIfAborted();
    let timer, abort;
    const pending = new Promise((resolve, reject) => {
      const finish = (operation) => {
        ports.clearTimer(timer);
        signal?.removeEventListener("abort", abort);
        operation();
      };
      abort = guard(() => finish(() => reject(signal.reason)));
      timer = ports.schedule(() => finish(() => resolve(value)), milliseconds);
      signal?.addEventListener("abort", abort, { once: true });
    });
    return ports.ownJob(pending, "original virtual delay");
  });
  const immediate = guard((value, options = {}) =>
    ports.ownJob(
      Promise.resolve().then(
        guard(() => {
          options.signal?.throwIfAborted();
          return value;
        }),
      ),
      "original microtask yield",
    ),
  );
  const execFile = guard((command, args, options, callback) => {
    assert.equal(command, "git");
    assert.deepEqual(Array.from(args), ["rev-parse", "--is-inside-work-tree"]);
    assert.ok(
      ["/exec-integration/project", "/exec-integration/other-project"].includes(options?.cwd),
    );
    assert.ok(Number.isFinite(options.timeout) && options.timeout <= 10000);
    ports.observe("dispatch", { kind: "peripheral_git_probe", cwd: options.cwd });
    const error = Object.assign(new Error("fixture directory is not a git repository"), {
      code: 128,
      stdout: "",
      stderr: "not a git repository",
    });
    if (callback) {
      ports.ownJob(
        Promise.resolve().then(guard(() => callback(error, "", error.stderr))),
        "git probe callback",
      );
      return { kill: denied("git probe kill") };
    }
    return Promise.reject(error);
  });
  execFile[promisify.custom] = guard(async (...args) => execFile(...args));
  const syncLookup = guard((name) => {
    assert.equal(typeof name, "string");
    ports.bytes(name, 1024);
    const row = files.records.get(path.posix.normalize(name));
    if (!row) throw files.failure("ENOENT", "virtual path missing");
    return row;
  });
  const syncStat = guard((name) => {
    const row = syncLookup(name);
    return {
      isFile: () => !row.directory,
      isDirectory: () => row.directory,
      isSymbolicLink: () => false,
      size: row.bytes?.length ?? 0,
    };
  });
  const syncFs = {
    constants: Object.freeze({
      O_RDONLY: 0,
      O_WRONLY: 1,
      O_RDWR: 2,
      O_APPEND: 1024,
      O_CREAT: 64,
      O_EXCL: 128,
      COPYFILE_EXCL: 1,
      R_OK: 4,
      F_OK: 0,
    }),
  };
  syncFs.realpathSync = guard((name) => {
    syncLookup(name);
    return path.posix.normalize(name);
  });
  syncFs.existsSync = guard((name) => {
    assert.equal(typeof name, "string");
    ports.bytes(name, 1024);
    return files.records.has(path.posix.normalize(name));
  });
  syncFs.statSync = syncFs.lstatSync = syncStat;
  syncFs.readFileSync = guard((name, encoding) => {
    const row = syncLookup(name);
    assert.equal(row.directory, false);
    ports.bytes(row.bytes, 1024 * 1024);
    return encoding === "utf8" ? row.bytes.toString("utf8") : Buffer.from(row.bytes);
  });
  for (const name of [
    "closeSync",
    "openSync",
    "readSync",
    "fstatSync",
    "mkdirSync",
    "mkdtempSync",
    "rmSync",
    "accessSync",
  ])
    syncFs[name] = denied("native fs." + name);
  const promiseFs = { ...files.api };
  for (const name of [
    "appendFile",
    "copyFile",
    "link",
    "unlink",
    "rm",
    "rmdir",
    "rename",
    "mkdtemp",
    "chmod",
    "symlink",
  ])
    promiseFs[name] ??= denied("native fs/promises." + name);
  let requireConstructors = 0;
  const constructDeniedRequire = guard((url) => {
    assert.equal(
      url,
      new URL("../../../packages/core/src/sandbox/win32-ffi.ts", import.meta.url).href,
    );
    assert.ok(++requireConstructors <= 1);
    return guard((specifier) => {
      assert.equal(typeof specifier, "string");
      ports.bytes(specifier, 256);
      return deny("unselected original FFI require " + specifier);
    });
  });
  const native = {
    "node:path": Object.freeze(paths),
    "node:buffer": { Buffer },
    "node:crypto": {
      createHash: guard((algorithm) => boundedDigest(algorithm)),
      createHmac: guard((algorithm, key) => boundedDigest(algorithm, key)),
      randomUUID: ports.randomUUID,
      timingSafeEqual: guard((a, b) => {
        ports.bytes(a, 4096);
        ports.bytes(b, 4096);
        assert.equal(a.length, b.length);
        return timingSafeEqual(a, b);
      }),
    },
    "node:util": {
      TextDecoder: FiniteTextDecoder,
      isDeepStrictEqual,
      promisify: guard((value) => {
        assert.equal(value, execFile);
        return execFile[promisify.custom];
      }),
    },
    "node:string_decoder": { StringDecoder: FiniteStringDecoder },
    "node:async_hooks": { AsyncLocalStorage: FiniteAsyncLocalStorage },
    "node:timers/promises": { setTimeout: delay, setImmediate: immediate },
    "node:fs": syncFs,
    "node:fs/promises": promiseFs,
    "node:module": { createRequire: constructDeniedRequire },
    "node:net": { createConnection: peer.createConnection },
    "node:child_process": { execFile, spawn: denied("business spawn") },
    "node:os": {
      homedir: () => "/exec-integration/home",
      tmpdir: () => "/exec-integration/state/tmp",
    },
    "node:url": {
      fileURLToPath: guard((value) => {
        ports.bytes(String(value), 8192);
        return fileURLToPath(value);
      }),
    },
  };
  const globals = {
    Buffer,
    Uint8Array,
    TextEncoder,
    TextDecoder: FiniteTextDecoder,
    URL,
    URLSearchParams,
    DOMException,
    Date: ports.Date,
    AbortController: ports.AbortController,
    AbortSignal: ports.AbortSignal,
    setTimeout: ports.schedule,
    clearTimeout: ports.clearTimer,
    setImmediate: scheduleImmediate,
    clearImmediate,
    setInterval: interval,
    clearInterval,
    queueMicrotask: guard((callback) => {
      assert.equal(typeof callback, "function");
      ports.ownJob(Promise.resolve().then(guard(callback)), "original microtask");
    }),
    fetch: denied("unconfigured global fetch"),
    console: Object.freeze({
      log: denied("console.log"),
      warn: denied("console.warn"),
      error: denied("console.error"),
    }),
    atob: guard((text) => {
      ports.bytes(text, 48 * 1024);
      assert.match(text, /^[A-Za-z0-9+/]*={0,2}$/);
      assert.equal(text.length % 4, 0);
      return Buffer.from(text, "base64").toString("latin1");
    }),
    btoa: guard((text) => {
      assert.equal(typeof text, "string");
      assert.ok(text.length <= 32 * 1024);
      assert.ok(Array.from(text).every((character) => character.charCodeAt(0) <= 255));
      const binary = Buffer.from(text, "latin1");
      ports.bytes(binary, 32 * 1024);
      return binary.toString("base64");
    }),
    crypto: Object.freeze({
      subtle: Object.freeze({
        digest: guard(async (algorithm, input) => {
          assert.equal(algorithm, "SHA-256");
          ports.bytes(input, 16 * 1024 * 1024);
          const output = createHash("sha256").update(input).digest();
          return output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength);
        }),
      }),
    }),
  };
  return {
    native,
    globals,
    assertClosed: guard(() => {
      assert.equal(intervals.size, 0, "original lease intervals remain");
      for (const row of immediateOwners.values()) {
        assert.equal(row.active, false, "original immediate remains scheduled");
        assert.equal(row.pending, false, "original immediate remains pending");
      }
    }),
  };
}
