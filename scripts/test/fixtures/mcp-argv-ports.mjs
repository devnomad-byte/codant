// Only finite virtual filesystem/child endpoints. No host process is launched.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";

export function createArgvPorts({ platform, state, deny }) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  let cwd = platform === "win32" ? "C:\\mcp-fixture" : "/mcp-fixture";
  const initialCwd = cwd;
  const env =
    platform === "win32"
      ? {
          Path: "C:\\mcp-fixture\\bin",
          PATHEXT: ".EXE;.CMD;.COM;.BAT",
          SYSTEMROOT: "C:\\Windows",
          comspec: "C:\\Windows\\System32\\cmd.exe",
        }
      : { PATH: "/mcp-fixture/bin" };
  const files = new Map(),
    descriptors = new Map(),
    plans = [],
    children = [],
    spawns = [];
  let operations = 0,
    nextDescriptor = 10,
    outputBytes = 0;
  function checked(operation) {
    return function (...args) {
      try {
        return Reflect.apply(operation, this, args);
      } catch (error) {
        if (error?.code === "ERR_ASSERTION") state.portFailures.push(error);
        throw error;
      }
    };
  }
  function step() {
    assert.ok(++operations <= 20000, "Finite argv/child operation budget");
  }
  function key(value) {
    assert.equal(typeof value, "string");
    assert.ok(value.length <= 4096);
    const result = paths.resolve(cwd, value);
    return platform === "win32" ? result.toLowerCase() : result;
  }
  function missing(value) {
    return Object.assign(new Error("Fixture ENOENT: " + value), { code: "ENOENT" });
  }
  function put(value, text = "", mode = 0o755) {
    assert.ok(files.size < 128);
    const content = Buffer.from(text);
    assert.ok(content.length <= 4096);
    files.set(key(value), {
      content,
      mode,
      uid: 1000,
      gid: 1000,
      reads: 0,
      closes: 0,
      expectedUnclosed: false,
    });
  }
  function statSync(value) {
    step();
    const row = files.get(key(value));
    if (!row) throw missing(value);
    return {
      mode: row.mode,
      uid: row.uid,
      gid: row.gid,
      isFile: () => true,
      isSymbolicLink: () => false,
    };
  }
  const fs = new Proxy(
    {
      statSync,
      stat(value, callback) {
        step();
        let result, error;
        try {
          result = statSync(value);
        } catch (cause) {
          error = cause;
        }
        callback(error, result);
      },
      openSync(value, flags) {
        step();
        assert.equal(flags, "r");
        const row = files.get(key(value));
        if (!row) throw missing(value);
        assert.ok(descriptors.size < 32);
        const fd = ++nextDescriptor;
        descriptors.set(fd, row);
        return fd;
      },
      readSync(fd, buffer, offset, length, position) {
        step();
        const row = descriptors.get(fd);
        assert.ok(row);
        assert.ok(
          Buffer.isBuffer(buffer) &&
            buffer.length <= 150 &&
            Number.isSafeInteger(offset) &&
            Number.isSafeInteger(length) &&
            Number.isSafeInteger(position),
        );
        assert.ok(
          offset >= 0 &&
            length >= 0 &&
            offset + length <= buffer.length &&
            position >= 0 &&
            position + length <= 150,
        );
        row.reads++;
        if (row.readError) throw row.readError;
        return row.content.copy(
          buffer,
          offset,
          position,
          Math.min(row.content.length, position + length),
        );
      },
      closeSync(fd) {
        step();
        const row = descriptors.get(fd);
        assert.ok(row);
        row.closes++;
        if (row.closeError) throw row.closeError;
        assert.ok(descriptors.delete(fd));
      },
    },
    {
      get(target, name) {
        if (Object.hasOwn(target, name)) return checked(target[name]);
        return () => deny("native fs " + String(name));
      },
    },
  );
  function planChild(options = {}) {
    assert.ok(plans.length < 64);
    plans.push(options);
  }
  function spawn(command, args, options) {
    step();
    assert.ok(spawns.length < 64 && plans.length > 0, "Each child needs a finite plan");
    assert.equal(typeof command, "string");
    assert.ok(command.length <= 32768 && Array.isArray(args) && args.length <= 256);
    assert.ok(args.every((value) => typeof value === "string"));
    assert.equal(options.shell, false);
    assert.deepEqual(Array.from(options.stdio), ["pipe", "pipe", "pipe"]);
    const plan = plans.shift(),
      child = new EventEmitter();
    const stdin = new EventEmitter(),
      stdout = new EventEmitter(),
      stderr = new EventEmitter();
    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      pid: 2000 + spawns.length,
      killed: false,
      exitCode: null,
      signalCode: null,
    });
    const row = {
      child,
      command,
      args: Array.from(args),
      options: { ...options, env: { ...options.env } },
      writes: [],
      ends: 0,
      kills: [],
      closed: false,
      exited: false,
      expectedUnclosed: false,
    };
    children.push(row);
    spawns.push(row);
    const writePlans = [...(plan.writes ?? [])];
    stdin.writable = true;
    stdin.destroyed = false;
    stdout.destroyed = false;
    stderr.destroyed = false;
    stdin.write = (value, callback) => {
      step();
      assert.ok(!row.closed && stdin.writable && row.writes.length < 512);
      assert.equal(typeof value, "string");
      assert.ok(Buffer.byteLength(value) <= 4 * 1024 * 1024);
      assert.equal(typeof callback, "function");
      const writePlan = writePlans.shift() ?? {};
      const write = { value, callback, acknowledged: false, returned: writePlan.returned ?? true };
      row.writes.push(write);
      if (writePlan.auto !== false) {
        write.acknowledged = true;
        callback(writePlan.error);
      }
      return write.returned;
    };
    row.ack = (index, error) => {
      step();
      const write = row.writes[index];
      assert.ok(write && !write.acknowledged);
      write.acknowledged = true;
      write.callback(error);
    };
    row.drain = () => {
      step();
      stdin.emit("drain");
    };
    row.output = (value, channel = "stdout") => {
      step();
      assert.ok(!row.closed && ["stdout", "stderr"].includes(channel));
      const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
      outputBytes += data.length;
      assert.ok(data.length <= 5 * 1024 * 1024 && outputBytes <= 16 * 1024 * 1024);
      child[channel].emit("data", data);
    };
    row.exit = (code = 0, signal = null) => {
      step();
      assert.ok(!row.exited);
      row.exited = true;
      child.exitCode = code;
      child.signalCode = signal;
      child.emit("exit", code, signal);
    };
    row.close = (code = 0, signal = null) => {
      step();
      assert.ok(!row.closed);
      row.closed = true;
      child.exitCode = code;
      child.signalCode = signal;
      stdin.writable = false;
      stdin.destroyed = stdout.destroyed = stderr.destroyed = true;
      child.emit("close", code, signal);
    };
    stdin.end = (callback) => {
      step();
      assert.ok(++row.ends === 1);
      stdin.writable = false;
      if (typeof callback === "function") callback();
      plan.onEnd?.(row);
      if (plan.autoCloseOnEnd !== false)
        Promise.resolve()
          .then(() => {
            if (!row.closed) row.close();
          })
          .catch((error) => state.portFailures.push(error));
      return stdin;
    };
    child.kill = (signal = "SIGTERM") => {
      step();
      assert.ok(row.kills.length < 2);
      row.kills.push(signal);
      child.killed = true;
      plan.onKill?.(row);
      if (plan.killError) throw plan.killError;
      if (plan.autoCloseOnKill !== false)
        Promise.resolve()
          .then(() => {
            if (!row.closed) row.close(null, signal);
          })
          .catch((error) => state.portFailures.push(error));
      return plan.killResult ?? true;
    };
    stdin.destroy = stdout.destroy = stderr.destroy = () => deny("unexpected stream destroy");
    for (const name of ["write", "end"]) stdin[name] = checked(stdin[name]);
    child.kill = checked(child.kill);
    for (const name of ["ack", "drain", "output", "exit", "close"]) row[name] = checked(row[name]);
    plan.onSpawn?.(row);
    return child;
  }
  const childProcess = new Proxy(
    { spawn, spawnSync: () => deny("spawnSync") },
    {
      get(target, name) {
        if (Object.hasOwn(target, name)) return checked(target[name]);
        return () => deny("native child " + String(name));
      },
    },
  );
  const processPort = {
    platform,
    env,
    cwd: () => cwd,
    chdir() {
      return deny("process.chdir");
    },
    getuid: () => 1000,
    getgid: () => 1000,
    nextTick(callback, ...args) {
      assert.equal(typeof callback, "function");
      step();
      Promise.resolve()
        .then(() => callback(...args))
        .catch((error) => state.portFailures.push(error));
    },
  };
  return {
    fs,
    childProcess,
    process: processPort,
    put,
    planChild,
    spawns,
    files,
    descriptors,
    env,
    faultFile(value, faults) {
      const row = files.get(key(value));
      assert.ok(row);
      assert.ok(Object.keys(faults).every((name) => ["readError", "closeError"].includes(name)));
      Object.assign(row, faults);
      return row;
    },
    expectUnclosedDescriptor(value) {
      const row = files.get(key(value));
      assert.ok(row && row.closeError);
      row.expectedUnclosed = true;
    },
    expectUnclosed(row) {
      assert.ok(children.includes(row));
      row.expectedUnclosed = true;
    },
    finishOutstanding() {
      // Only virtual children. Failure cleanup cannot erase evidence of missed close/write tails.
      const failures = [];
      for (const row of children) {
        for (let index = 0; index < row.writes.length; index++)
          if (!row.writes[index].acknowledged) {
            failures.push(new Error("Body left virtual write callback unsettled"));
            row.ack(index, new Error("Fixture original writer closing"));
          }
        if (!row.closed && !row.expectedUnclosed) {
          failures.push(new Error("Body left virtual child close unconfirmed"));
          row.close();
        }
      }
      return failures;
    },
    assertSettled() {
      assert.equal(plans.length, 0);
      assert.ok(
        [...descriptors.values()].every((row) => row.expectedUnclosed),
        "Original FD close failures remain explicitly owned",
      );
      assert.equal(cwd, initialCwd);
      assert.ok(children.every((row) => row.closed || row.expectedUnclosed));
      assert.ok(children.every((row) => row.writes.every((write) => write.acknowledged)));
      assert.equal(state.denied, 0);
    },
  };
}
