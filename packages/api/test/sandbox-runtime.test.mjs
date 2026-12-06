// DDD40 A/B/C: bounded real-source verification, executed only by ROOT after closure review.
// All mutable FS, child processes, descriptors, control streams and timers below are RAM ports.
// No native helper/setup, terminal command, deletion, OS policy change or real daemon is executed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants, readFileSync } from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  createSourceLoader,
  corePorts,
  deferred,
  deny,
  flush,
  plain,
  sourceUrl,
  until,
} from "./fixtures/source-vm.mjs";
import { ramAppendFiles } from "./fixtures/ram-append-files.mjs";

const { sourceGraph, inventory } = createSourceLoader();
const base = "/ram-ddd40",
  dataRoot = base + "/data",
  workspace = base + "/project";
const identity = {
  mode: "workspace-write",
  taskId: "task-original",
  agentId: "worker-original",
  generation: 1,
};
const posix = { ...path.posix, posix: path.posix };
const unavailable = {
  kind: "unavailable",
  reason: "network-isolation-unavailable",
  detail: "RAM unavailable: no native execution",
};

class RamPipe extends EventEmitter {
  writes = [];
  ended = false;
  write(text, callback) {
    this.writes.push(String(text));
    callback?.();
    return true;
  }
  end(_text, _encoding, callback) {
    this.ended = true;
    callback?.();
  }
  receive(text) {
    this.emit("data", Buffer.from(text));
  }
  finish() {
    this.emit("close");
  }
}
class RamChild extends EventEmitter {
  stdout = new RamPipe();
  stderr = new RamPipe();
  control = new RamPipe();
  stdin = null;
  stdio = [null, this.stdout, this.stderr, this.control, 44, 55];
  killed = 0;
  kill() {
    this.killed++;
    return true;
  }
  finish(code = 0) {
    this.stdout.finish();
    this.stderr.finish();
    this.control.finish();
    this.emit("exit", code);
    this.emit("close", code);
  }
}

/** Synchronous metadata/installed-FD inspection is independent of native filesystem state. */
function syncFiles() {
  const entries = new Map(),
    descriptors = new Map();
  let serial = 100;
  const error = (code) => Object.assign(new Error("RAM " + code), { code });
  const directory = (name) => {
    const target = path.posix.resolve(name);
    if (target !== "/" && !entries.has(path.posix.dirname(target)))
      directory(path.posix.dirname(target));
    if (!entries.has(target))
      entries.set(target, { directory: true, ino: ++serial, bytes: Buffer.alloc(0) });
    return target;
  };
  const put = (name, text) => {
    directory(path.posix.dirname(name));
    entries.set(name, { directory: false, ino: ++serial, bytes: Buffer.from(text) });
  };
  const get = (name) => {
    const entry = entries.get(path.posix.resolve(name));
    if (!entry) throw error("ENOENT");
    return entry;
  };
  const stat = (entry) => ({
    dev: 1,
    ino: entry.ino,
    mode: entry.directory ? 0o40755 : 0o100755,
    uid: 1,
    nlink: 1,
    size: entry.bytes.length,
    mtimeMs: 1,
    ctimeMs: 1,
    isFile: () => !entry.directory,
    isDirectory: () => entry.directory,
    isSymbolicLink: () => false,
  });
  const realpath = (name) => {
    get(name);
    return path.posix.resolve(name);
  };
  const fs = {
    constants,
    realpathSync: Object.assign(realpath, { native: realpath }),
    lstatSync: (name) => stat(get(name)),
    openSync: (name) => {
      const fd = ++serial;
      descriptors.set(fd, get(name));
      return fd;
    },
    fstatSync: (fd) => {
      const entry = descriptors.get(fd);
      if (!entry) throw error("EBADF");
      return stat(entry);
    },
    readSync: (fd, buffer, offset, length, position) => {
      const entry = descriptors.get(fd);
      if (!entry) throw error("EBADF");
      return entry.bytes.copy(buffer, offset, position, position + length);
    },
    closeSync: (fd) => {
      if (!descriptors.delete(fd)) throw error("EBADF");
    },
    existsSync: deny,
    accessSync: deny,
    readFileSync: deny,
    mkdirSync: deny,
  };
  directory(workspace);
  put("/usr/bin/bwrap", "RAM executable descriptor only");
  return { fs, directory, put, descriptors };
}

async function fixture() {
  const ram = ramAppendFiles(path.resolve(base)),
    sync = syncFiles(),
    children = [],
    timers = new Set();
  await ram.fs.mkdir(dataRoot);
  await ram.fs.mkdir(workspace);
  const fs = {
    ...ram.fs,
    realpath: async (name) => {
      await ram.fs.realpath(name);
      return path.posix.resolve(name);
    },
  };
  const ports = corePorts(fs);
  ports.set("node:path", posix);
  ports.set("node:url", { fileURLToPath });
  ports.set("node:fs", sync.fs);
  ports.set("node:string_decoder", { StringDecoder });
  ports.set("node:stream", { Duplex: RamPipe });
  ports.set("node:os", { tmpdir: () => base + "/old-tmp", homedir: deny });
  ports.set("node:child_process", {
    spawnSync: deny,
    spawn: (file, args, options) => {
      assert.equal(file, "/proc/self/fd/4");
      assert.ok(args.includes("--execution"));
      assert.equal(options.env.LD_PRELOAD, undefined);
      const child = new RamChild();
      children.push({ child, file, args: [...args], options });
      return child;
    },
  });
  ports.set(sourceUrl("core/platform"), {
    dataRoot: (value) => value ?? dataRoot,
    filesystemPathKey: (value) => path.posix.resolve(value),
    assertPrivateRuntimePath: async (name, facts) => {
      assert.ok(name.startsWith(base + "/"));
      assert.equal(facts.isSymbolicLink(), false);
    },
  });
  ports.set(sourceUrl("core/sandbox/win32-native-runtime"), {
    WindowsNativeRuntime: class {
      constructor() {
        deny("Windows runtime outside this fixture");
      }
    },
  });
  ports.set(sourceUrl("core/sandbox/win32-native"), {
    prepareWindowsNativeLaunch: deny,
    prepareWindowsFramedLaunch: deny,
  });
  ports.set(sourceUrl("core/sandbox/sandbox-process-owner"), {
    SandboxProcessOwner: class {
      constructor() {
        deny("unrequested owned-process fixture");
      }
    },
  });
  let resolved = unavailable,
    artifactCloses = 0;
  ports.set(sourceUrl("core/sandbox/platform-launch"), { resolvePlatformArgv: () => resolved });
  ports.set(sourceUrl("core/sandbox/linux-network"), {
    openInstalledLinuxNetwork: () => ({
      fd: 44,
      close() {
        artifactCloses++;
      },
    }),
  });
  const globals = {
    Error,
    AggregateError,
    process: {
      env: { LD_PRELOAD: "must-not-reach-RAM-child", SAFE: "preserved" },
      platform: "linux",
      getuid: () => 1,
      cwd: () => workspace,
    },
    setTimeout: (callback, delay) => {
      assert.ok(timers.size < 16);
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
  };
  const api = await sourceGraph(
    [
      ["SandboxRuntime,sandboxResourceFactSchema", "core/sandbox/sandbox-runtime"],
      ["SandboxManager", "core/sandbox/manager"],
      ["executeSandboxed", "core/sandbox/execute"],
      ["SandboxMetadataLayout", "core/sandbox/metadata-layout"],
      ["buildBwrapArgs", "core/sandbox/linux-sandbox"],
      ["prepareLinuxNativeLaunch", "core/sandbox/linux-native-launch"],
      ["PINNED_NATIVE_SOURCES", "core/sandbox/linux-network-source"],
    ],
    ports,
    globals,
  );
  const runtime = () => new api.SandboxRuntime({ dataDirectory: dataRoot, assertCurrent() {} });
  return {
    api,
    ram,
    fs,
    ports,
    globals,
    sync,
    children,
    timers,
    runtime,
    setResolved: (value) => {
      resolved = value;
    },
    artifactCloses: () => artifactCloses,
  };
}

/** Windows broker IO/installed artifact/runtime route are RAM; the production frame state machine is real. */
async function windowsControl(f) {
  let inspected = 0,
    artifactClosed = 0;
  const api = await sourceGraph(
    [["prepareWindowsNativeLaunch", "core/sandbox/win32-native"]],
    new Map([
      ["node:path", path.win32],
      [
        sourceUrl("core/sandbox/windows-native-artifact"),
        {
          windowsNativeDirectory: () => "C:\\ram-native\\installed",
          inspectWindowsNativeArtifact: (directory, project) => {
            assert.equal(directory, "C:\\ram-native\\installed");
            assert.equal(project, workspace);
            inspected++;
            let closed = false;
            return {
              broker: "C:\\ram-native\\installed\\broker.exe",
              close() {
                if (!closed) artifactClosed++;
                closed = true;
              },
            };
          },
        },
      ],
    ]),
    {
      ...f.globals,
      process: { platform: "win32", env: { SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows" } },
    },
  );
  const frame = (context, message, changes = {}) => {
    const body = Buffer.from(
        JSON.stringify({
          version: 1,
          ownerId: context.ownerId,
          executionId: context.executionId,
          message,
          ...changes,
        }),
      ),
      header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    return Buffer.concat([header, body]);
  };
  const owner = f.runtime();
  async function original(authorization) {
    const resource = await owner.prepare(workspace, identity),
      captured = [],
      failures = [];
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdin = new RamPipe();
    child.stdout = new RamPipe();
    child.stderr = new RamPipe();
    child.stdin.write = function (body, callback) {
      this.writes.push(Buffer.from(body));
      callback?.();
      return true;
    };
    const context = {
      command: ["ordinary-question-placeholder"],
      workspaceRoot: workspace,
      cwd: workspace,
      mode: "workspace-write",
      tempDir: resource.directory,
      dataDirectory: dataRoot,
      ownerId: resource.ownerId,
      executionId: resource.executionId,
      env: {},
      stdin: "RAM ordinary input",
      readOnlyRoots: [],
      writableRoots: [workspace],
      missingReadOnlyRoots: [],
      network: { policy: { mode: "off" } },
      networkIdentity: { ownerId: "network-owner", policyId: "policy-original" },
      windowsRuntime: {
        assertCurrent() {
          resource.assertCurrent();
        },
        async prepare() {
          return { sid: "S-1-5-21-1-2-3-4", port: 0 };
        },
      },
    };
    const launch = await api.prepareWindowsNativeLaunch(context);
    assert.equal(launch.output, "framed");
    assert.equal(launch.file, "C:\\ram-native\\installed\\broker.exe");
    let control;
    resource.bind({
      stop() {
        control?.requestStop();
      },
      async drain() {
        launch.closeArtifact();
        await control.drain();
      },
    });
    control = launch.start(child, {
      authorize: async () => {
        if (authorization) {
          await authorization.promise;
          return;
        }
        resource.assertCurrent();
        await resource.record("dispatch");
        resource.assertCurrent();
      },
      state(phase) {
        if (phase === "target-exit") void resource.record("target-exit");
      },
      output(stream, bytes) {
        captured.push({ stream, text: bytes.toString() });
      },
      inputComplete() {},
      fail(error) {
        failures.push(error);
      },
    });
    const messages = () =>
      child.stdin.writes.map((bytes) => JSON.parse(bytes.subarray(4).toString()));
    const receive = (message, changes) =>
      child.stdout.emit("data", frame(context, message, changes));
    const close = () => {
      child.stdin.finish();
      child.stdout.finish();
      child.stderr.finish();
      child.emit("close", 0, null);
    };
    assert.deepEqual(
      messages().map((value) => value.message.type),
      ["prepare"],
    );
    receive({ type: "prepared" });
    if (!authorization)
      await until(() => messages().some((value) => value.message.type === "commit"));
    return { resource, child, captured, failures, control, messages, receive, close };
  }
  const success = await original();
  success.receive({ type: "spawned", pid: 5000 });
  success.receive({ type: "input-complete" });
  success.receive({ type: "target-exit", code: 0 });
  success.receive({
    type: "output",
    stream: "stdout",
    data: Buffer.from('{"type":"tree-settled","active":0}').toString("base64"),
  });
  assert.equal(
    success.resource.confirmed,
    false,
    "target output cannot assert Windows Job closure",
  );
  assert.throws(() => success.control.assertTreeSettled(), /关闭未确认/);
  success.receive({ type: "tree-settled", code: 0, active: 0, stopped: false });
  success.close();
  await success.resource.drain();
  assert.equal(success.resource.confirmed, true);
  assert.equal(success.failures.length, 0);
  assert.ok(
    success.captured[0].text.includes("tree-settled"),
    "late target output remains ordinary output",
  );

  const authorization = deferred(),
    stopped = await original(authorization);
  stopped.control.requestStop();
  assert.deepEqual(
    stopped.messages().map((value) => value.message.type),
    ["prepare", "stop"],
  );
  stopped.receive({ type: "input-complete" });
  stopped.receive({ type: "tree-settled", code: 0, active: 0, stopped: true });
  stopped.close();
  authorization.resolve();
  await stopped.resource.drain();
  assert.equal(stopped.resource.confirmed, true);
  assert.equal(
    stopped.messages().some((value) => value.message.type === "commit"),
    false,
    "late authority cannot commit after explicit stop",
  );

  const unknown = await original();
  unknown.receive({ type: "spawned", pid: 5001 }, { executionId: "another-original-execution" });
  unknown.close();
  assert.ok(unknown.failures.length > 0);
  assert.ok(unknown.messages().some((value) => value.message.type === "stop"));
  await assert.rejects(unknown.resource.drain(), /关闭未确认/);
  await unknown.resource.record("unknown", "control_failed");
  assert.equal(unknown.resource.confirmed, false);
  assert.equal(owner.snapshot.retained, 1);
  await assert.rejects(owner.drain(), /关闭未确认/);
  assert.equal(inspected, 3, "unknown closure retains the original broker; no new launch");
  assert.equal(artifactClosed, 3, "installed descriptor closure does not stand in for Job closure");
  assert.equal(f.timers.size, 0);
}

/** Actual Session retirement/persistence handshake; writer IO and existing lifecycle services stay RAM. */
async function sessionRetirement(f) {
  const ports = new Map(f.ports);
  ports.set(sourceUrl("core/model/types"), { ConfigError: class extends Error {} });
  ports.set(sourceUrl("core/ant/history-manager"), { appendSessionHistory: async () => {} });
  ports.set(sourceUrl("core/ant/session-history"), { sessionsDir: () => dataRoot + "/sessions" });
  ports.set(sourceUrl("core/ant/session-history-writer"), {
    SessionHistoryWriter: class {
      constructor(dir, id) {
        this.dir = path.posix.resolve(dir);
        this.id = id;
      }
      async drain() {}
    },
  });
  ports.set(sourceUrl("core/ant/model-view"), {
    ModelViewFiles: class {
      hasUnconfirmedCloseFor() {
        return false;
      }
    },
  });
  ports.set(sourceUrl("core/ant/session-compaction-persistence"), {
    confirmPendingCompaction: async () => {},
  });
  ports.set(sourceUrl("core/ant/session-guidance-history"), {
    hasPendingSessionGuidance: () => false,
    settleSessionGuidance: async () => {},
  });
  ports.set(sourceUrl("core/ant/session-file-history"), {
    assertPendingSessionFileAttachments: deny,
    confirmPendingSessionFileAttachments: deny,
    prepareFailedSessionFileAttachments() {},
    hasPendingSessionFileInput: () => false,
  });
  const api = await sourceGraph(
    [
      ["SessionExit", "core/ant/session-exit"],
      ["SessionHistoryPersistence", "core/ant/session-history-persistence"],
    ],
    ports,
    f.globals,
  );
  let gate = deferred(),
    sandboxUnsettled = false,
    stopped = 0,
    sealed = 0,
    released = 0;
  const history = new api.SessionHistoryPersistence(),
    id = "session-original",
    dir = dataRoot + "/sessions";
  const entry = {
    session: { id, historyDirectory: dir, history: [] },
    scout: {
      assertSandboxSettled() {
        if (sandboxUnsettled) throw new Error("RAM original sandbox not settled");
      },
      stopSandbox() {
        stopped++;
        sandboxUnsettled = true;
      },
      async drainSandbox() {
        await gate.promise;
        sandboxUnsettled = false;
      },
    },
  };
  const writer = history.writer(dir, id, entry);
  entry.historyWriter = writer;
  const entries = new Map([[id, entry]]);
  const exit = new api.SessionExit(
    {},
    {
      signal: new AbortController().signal,
      entries,
      history,
      fileSuggestions: { async releaseAll() {} },
      residency: {
        async save() {},
        seal() {
          sealed++;
        },
        release() {
          released++;
        },
      },
      turns: {
        assertReady() {},
        settleReturned() {
          return [];
        },
      },
      toolReads: { assertSettled() {} },
      imageFiles: { assertSettled() {} },
      lifecycle: { assertReady() {}, async ended() {} },
      compaction: { hasUnconfirmedRead: () => false },
      ownedAnts: new Set(),
      pendingAnts: new Set(),
    },
  );
  await exit.close(id, () => false);
  assert.equal(stopped, 0);
  assert.equal(entries.get(id), entry);
  let finalDecision = 0;
  await exit.close(id, () => ++finalDecision === 1);
  assert.equal(stopped, 0, "a withdrawn final eviction never stops the original worker");
  const first = exit.close(id);
  const firstSettled = first.then(
    () => undefined,
    (error) => error,
  );
  await until(() => stopped === 1);
  assert.equal(sealed, 1);
  assert.equal(released, 0);
  assert.equal(entries.get(id), entry);
  assert.equal(
    history.writer(dir, id, entry),
    writer,
    "writer owner survives pending sandbox drain",
  );
  gate.reject(new Error("RAM original worker close unconfirmed"));
  assert.match((await firstSettled).message, /close unconfirmed/);
  assert.equal(entries.get(id), entry);
  assert.equal(
    history.writer(dir, id, entry),
    writer,
    "failed sandbox drain retains original writer",
  );
  gate = deferred();
  const retry = exit.close(id);
  await until(() => stopped === 2);
  assert.equal(released, 0);
  gate.resolve();
  await retry;
  assert.equal(entries.has(id), false);
  assert.equal(released, 1);
  assert.notEqual(
    history.writer(dir, id),
    writer,
    "only confirmed original drain releases persistence ownership",
  );
}

test("A: original Runtime and Manager retain accepted initialization, failed descriptor closure and audit history", async (t) => {
  const f = await fixture(),
    runtime = f.runtime(),
    gate = deferred();
  f.ram.put(dataRoot + "/sessions/old.jsonl", "old conversation stays\n");
  f.ram.gateWrites(gate.promise);
  const prepare = runtime.prepare(workspace, identity);
  const prepared = prepare.then(
    () => "accepted",
    () => "stopped",
  );
  await until(() => f.ram.calls.some((row) => row.kind === "RAM-open"));
  let drained = false;
  const drain = runtime.drain().then(() => {
    drained = true;
  });
  await flush();
  assert.equal(runtime.snapshot.state, "closing");
  assert.equal(drained, false, "accepted initialize keeps shutdown waiting for its original FD");
  gate.resolve();
  assert.equal(await prepared, "stopped");
  await drain;
  assert.equal(runtime.snapshot.state, "closed");
  assert.equal(f.ram.active.size, 0);
  assert.equal(
    f.ram.get(dataRoot + "/sessions/old.jsonl").bytes.toString(),
    "old conversation stays\n",
  );

  const second = f.runtime(),
    resource = await second.prepare(workspace, identity);
  resource.bind({ stop() {}, async drain() {} });
  await resource.record("dispatch");
  await resource.record("target-exit");
  f.ram.failClose();
  await assert.rejects(resource.drain(), /关闭未确认/);
  assert.equal(resource.confirmed, false);
  assert.equal(second.snapshot.retained, 1);
  assert.equal(f.ram.active.size, 1, "original failed RAM descriptor retained");
  await resource.drain();
  assert.equal(resource.confirmed, true);
  const facts = f.ram
    .get(path.posix.dirname(resource.directory) + "/facts.jsonl")
    .bytes.toString()
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(facts.filter((fact) => fact.phase === "closed").length, 1);
  assert.equal(facts[0].taskId, identity.taskId);
  await second.drain();

  const borrowed = f.runtime(),
    manager = new f.api.SandboxManager({
      workspaceRoot: workspace,
      runtime: borrowed,
      identity: () => ({
        taskId: identity.taskId,
        agentId: identity.agentId,
        generation: identity.generation,
      }),
    });
  const result = await manager.execute(["ordinary-question-placeholder"], { mode: "read-only" });
  assert.equal(result.outcome, "failed");
  assert.equal(result.unavailableReason, "network-isolation-unavailable");
  assert.equal(f.children.length, 0, "unavailable never falls back to a child process");
  manager.dispose();
  await manager.drain();
  assert.equal(borrowed.snapshot.state, "open", "borrower does not close daemon owner");
  await borrowed.drain();
  assert.equal(f.ram.active.size, 0);
  await sessionRetirement(f);
  t.diagnostic(
    JSON.stringify({
      scope:
        "original Runtime/Manager/execute/SessionExit/SessionHistoryPersistence; RAM FS, writer IO/lifecycle ports and unavailable platform resolver; no native execution",
      sourceInputs: inventory(),
    }),
  );
});

test("B: metadata layout, original Linux control and actual executor keep GO authority and tree closure separate from stdout", async (t) => {
  const f = await fixture(),
    project = "/tmp/project";
  f.sync.directory(project);
  let layout = new f.api.SandboxMetadataLayout(project);
  assert.deepEqual(plain(layout.missingRoots), [
    project + "/.git",
    project + "/.codant",
    project + "/.agents",
  ]);
  const args = f.api.buildBwrapArgs({
    command: ["ordinary-question-placeholder"],
    mode: "workspace-write",
    writableRoots: [project],
    missingReadOnlySubpaths: layout.missingRoots,
  });
  assert.ok(
    args.indexOf("/tmp") < args.indexOf(project),
    "private tmp is mounted before a project below tmp",
  );
  assert.ok(args.includes("--remount-ro"));
  f.sync.put(project + "/.git", "gitdir: /git/worktrees/task\n");
  assert.throws(() => layout.assertCurrent(), /metadata path changed/);
  f.sync.directory("/git/worktrees/task");
  f.sync.put("/git/worktrees/task/commondir", "../..\n");
  let authority = true;
  const scope = {
    assert() {
      assert.ok(authority);
    },
    root: {
      executionRoot: project,
      identity: { semanticRoot: "/original-project" },
      necessaryWriteRoots: [project, "/git/worktrees/task"],
      necessaryReadRoots: ["/git"],
      assertCurrent() {
        assert.ok(authority);
      },
    },
  };
  layout = new f.api.SandboxMetadataLayout(project, scope);
  assert.ok(layout.writableRoots.includes("/git/worktrees/task"));
  assert.ok(layout.readOnlyRoots.includes("/git"));
  assert.ok(!layout.writableRoots.includes("/original-project"));
  authority = false;
  assert.throws(() => layout.assertCurrent());

  // This subcase stays before GO: explicit stop cannot resurrect a delayed authority promise.
  const context = {
    command: ["ordinary-question-placeholder"],
    workspaceRoot: workspace,
    mode: "read-only",
    tempDir: base + "/work",
    dataDirectory: dataRoot,
    ownerId: "00000000-0000-4000-8000-000000000001",
    executionId: "00000000-0000-4000-8000-000000000002",
    env: {},
    readOnlyRoots: [],
    writableRoots: [workspace],
    missingReadOnlyRoots: [],
  };
  const launch = f.api.prepareLinuxNativeLaunch(context, "/usr/bin/bwrap", [], []),
    child = new RamChild(),
    authorization = deferred();
  const control = launch.start(child, {
    authorize: () => authorization.promise,
    state() {},
    fail: deny,
    output: deny,
    inputComplete: deny,
  });
  child.control.receive(`READY codant-linux-network 2.0.0 ${context.executionId}\n`);
  control.requestStop();
  child.control.finish();
  authorization.resolve();
  await control.drain();
  assert.equal(child.control.writes.length, 0);
  launch.closeArtifact();

  f.setResolved({
    kind: "ready",
    native: "linux",
    file: "/usr/bin/bwrap",
    args: ["--", "ordinary-question-placeholder"],
  });
  const original = f.runtime(),
    resource = await original.prepare(workspace, identity);
  const execution = f.api.executeSandboxed({
    command: ["ordinary-question-placeholder"],
    workspaceRoot: workspace,
    mode: "workspace-write",
    tempRoot: original.runtimeRoot,
    resource,
  });
  await until(() => f.children.length === 1);
  const running = f.children[0].child;
  running.emit("spawn");
  running.control.receive(`READY codant-linux-network 2.0.0 ${resource.executionId}\n`);
  await until(() => running.control.writes.some((line) => line.startsWith("GO ")));
  assert.equal(resource.confirmed, false);
  running.stdout.receive(`SETTLED ${resource.executionId}\n`);
  assert.equal(resource.confirmed, false, "stdout cannot fabricate original tree closure");
  running.control.receive(
    `SPAWNED ${resource.executionId}\nEXIT ${resource.executionId} 0\nSETTLED ${resource.executionId}\n`,
  );
  running.finish();
  const result = await execution;
  assert.equal(result.outcome, "succeeded");
  assert.equal(resource.confirmed, true);
  assert.ok(result.stdout.includes("SETTLED"));
  await original.drain();

  const retainedOwner = f.runtime(),
    retained = await retainedOwner.prepare(workspace, identity);
  const uncertain = f.api.executeSandboxed({
    command: ["ordinary-question-placeholder"],
    workspaceRoot: workspace,
    mode: "workspace-write",
    tempRoot: retainedOwner.runtimeRoot,
    resource: retained,
  });
  await until(() => f.children.length === 2);
  const bad = f.children[1].child;
  bad.emit("spawn");
  bad.control.receive(`READY codant-linux-network 2.0.0 ${retained.executionId}\n`);
  await until(() => bad.control.writes.some((line) => line.startsWith("GO ")));
  bad.control.receive("SPAWNED 00000000-0000-4000-8000-999999999999\n");
  bad.finish();
  assert.equal((await uncertain).outcome, "unknown");
  assert.equal(retained.confirmed, false);
  assert.equal(retainedOwner.snapshot.retained, 1);
  assert.ok(bad.control.writes.includes(`STOP ${retained.executionId}\n`));
  await assert.rejects(retainedOwner.drain(), /关闭未确认/);
  assert.equal(f.children.length, 2, "unknown drain never relaunches a target");
  assert.equal(f.timers.size, 0);
  assert.equal(f.sync.descriptors.size, 0);
  await windowsControl(f);
  for (const pin of f.api.PINNED_NATIVE_SOURCES) {
    assert.ok(!pin.name.includes(".."));
    const bytes = readFileSync(
      new URL(`../../core/native/linux-network/${pin.name}`, import.meta.url),
    );
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      pin.sha256,
      `static source pin ${pin.name}`,
    );
  }
  t.diagnostic(
    JSON.stringify({
      scope:
        "real Unix layout/control/executor and Windows broker frame state machine; original child/FD/timers/Windows artifact+route RAM; Rust pins read-only, native uncompiled/unexecuted",
      sourceInputs: inventory(),
    }),
  );
});

test("C: real diagnostic catalog pages original retained resources without reading secrets or deleting old history", async (t) => {
  const f = await fixture(),
    runtime = f.runtime(),
    resource = await runtime.prepare(workspace, identity);
  resource.bind({
    stop() {},
    async drain() {
      throw new Error("RAM original tree unconfirmed");
    },
  });
  await resource.record("dispatch");
  await resource.record("unknown", "tree_unconfirmed");
  f.ram.put(dataRoot + "/sessions/old.jsonl", "retained historical conversation\n");
  f.ram.put(dataRoot + "/sandbox/secrets/private.bin", "never read this RAM secret");
  const ports = new Map(f.ports);
  const native = await sourceGraph(
    [["LinuxNativeCloseError", "core/sandbox/linux-network-artifact"]],
    f.ports,
    f.globals,
  );
  let inspectionFailure,
    closeReady = false,
    closeAttempts = 0,
    inspections = 0;
  const originalClose = new native.LinuxNativeCloseError([new Error("RAM original FD")], () => {
    closeAttempts++;
    if (!closeReady) throw new Error("RAM original FD still open");
  });
  ports.set("@codant/core/platform", {
    runtimePaths: () => ({ endpoint: base + "/endpoint.sock" }),
  });
  ports.set("@codant/core/sandbox", {
    sandboxResourceFactSchema: f.api.sandboxResourceFactSchema,
    SandboxNativeCloseError: native.LinuxNativeCloseError,
    sandboxInstallationDirectory: () => base + "/installed-native",
    inspectSandboxInstallation: (options) => {
      inspections++;
      if (inspectionFailure) throw inspectionFailure;
      assert.equal(options.workspaceRoot, workspace);
      return {
        platform: "linux",
        helper: { state: "missing", version: null, reason: "RAM installed artifact missing" },
        layout: { state: "inspected", reason: "RAM metadata" },
        setup: { state: "not_required", reason: "RAM Unix" },
        treeClosure: "native_required",
        available: false,
        detail: "install matching helper",
      };
    },
  });
  const api = await sourceGraph(
    [["SandboxDiagnostics", "api/sandbox-diagnostics"]],
    ports,
    f.globals,
  );
  const online = new api.SandboxDiagnostics(dataRoot, "daemon", runtime, {
    policy: { mode: "off" },
    ownerId: "network-original",
    policyId: "policy-original",
  });
  const status = await online.status({ workspace });
  assert.equal(status.runtime.ownerId, runtime.ownerId);
  assert.equal(status.runtime.retained, 1);
  assert.equal(status.network.mode, "off");
  const offline = new api.SandboxDiagnostics(dataRoot, "offline");
  assert.equal((await offline.status({ workspace })).runtime.state, "unknown");
  const rows = [],
    seen = new Set();
  let cursor, firstCursor;
  for (let page = 0; page < 16; page++) {
    const response = await offline.resources({
      workspace,
      limit: 3,
      ...(cursor ? { cursor } : {}),
    });
    assert.ok(response.data.length <= 3);
    for (const row of response.data) {
      assert.equal(seen.has(row.id), false);
      seen.add(row.id);
      rows.push(row);
    }
    if (response.nextCursor === null) {
      cursor = undefined;
      break;
    }
    firstCursor ??= response.nextCursor;
    cursor = response.nextCursor;
  }
  assert.equal(cursor, undefined, "bounded fixture reaches catalog end");
  const original = rows.find(
    (row) => row.id === `execution:${runtime.ownerId}/${resource.executionId}`,
  );
  assert.equal(original.phase, "unknown");
  assert.equal(original.retention, "retained");
  assert.ok(rows.some((row) => row.path === dataRoot + "/sessions" && row.diskState === "present"));
  assert.ok(rows.some((row) => row.diskState === "absent"));
  for (const location of ["sessions/attachments", "exec-audit/attachments"])
    assert.ok(
      rows.some((row) => row.path === dataRoot + "/" + location && row.retention === "history"),
    );
  assert.ok(
    rows.some(
      (row) =>
        row.id === "d:100" &&
        row.path === base + "/installed-native" &&
        row.retention === "installation",
    ),
  );
  await assert.rejects(
    offline.resources({ workspace: base + "/another-project", limit: 3, cursor: firstCursor }),
    /游标与原查询不符/,
  );
  assert.equal(
    f.ram.calls.some((row) => row.kind === "RAM-open" && row.path.includes("private.bin")),
    false,
  );
  assert.equal(
    f.ram.get(dataRoot + "/sessions/old.jsonl").bytes.toString(),
    "retained historical conversation\n",
  );
  await online.drain();
  await offline.drain();
  assert.equal(
    f.ram.active.size,
    1,
    "only original unknown execution writer remains; query readers closed",
  );
  assert.equal(runtime.hasActiveWork, true);
  const pendingClose = new api.SandboxDiagnostics(dataRoot, "offline");
  inspectionFailure = originalClose;
  await assert.rejects(pendingClose.status({ workspace }), (error) => error === originalClose);
  const originalInspections = inspections;
  inspectionFailure = undefined;
  await assert.rejects(pendingClose.status({ workspace }), /RAM original FD still open/);
  assert.equal(
    inspections,
    originalInspections,
    "recheck retains the original close capability before another inspection",
  );
  await assert.rejects(pendingClose.drain(), /关闭未确认/);
  assert.equal(closeAttempts, 2);
  closeReady = true;
  await pendingClose.drain();
  assert.equal(closeAttempts, 3, "later drain confirms the same original FD capability");
  t.diagnostic(
    JSON.stringify({
      scope:
        "actual metadata catalog/status and pagination over RAM original journal; installation capability port RAM; no secret contents, native or deletion",
      sourceInputs: inventory(),
    }),
  );
});
