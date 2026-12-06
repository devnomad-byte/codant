"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  launchArguments,
  visibleEnglishConsole,
  createStartupTrace,
  startupLogWorker,
} = require("./msi-launcher.cjs");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const normalTerminal = (args, cwd, terminal, roots) =>
  launchArguments(args, cwd, terminal, roots, "xterm-256color");

test("startup trace only accepts fixed events and announces its confirmed file", (t) => {
  const messages = [];
  const stderr = t.mock.method(process.stderr, "write", (value) => {
    messages.push(value);
    return true;
  });
  const worker = new EventEmitter();
  const sent = [];
  worker.postMessage = (message) => sent.push(message);
  worker.unref = () => {
    worker.unreferenced = true;
  };
  worker.ref = () => {
    worker.referenced = true;
  };
  let identity;
  const trace = createStartupTrace(true, (data) => {
    identity = data;
    return worker;
  });
  trace.event("launcher_started");
  trace.event("checker_code", "private-path");
  trace.attach("D:\\fixture");
  trace.event("setup_settled", "failed");
  trace.fail();
  worker.emit("message", { type: "ready", path: "D:\\wrong" });
  assert.equal(messages.length, 0);
  const actual = path.join(
    identity.dataRoot,
    "logs",
    `startup-${identity.date}-${identity.runId}.jsonl`,
  );
  worker.emit("message", { type: "ready", path: actual });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^Startup log \(may be incomplete\): /u);
  assert.equal(JSON.parse(messages[0].trim().split(": ").at(-1)), actual);
  assert.equal(worker.unreferenced, true);
  const records = sent.filter((item) => item.type === "event").map((item) => item.record);
  assert.deepEqual(
    records.map((record) => record.event),
    ["launcher_started", "setup_settled", "launcher_failed"],
  );
  assert.ok(
    records.every((record) => Number.isSafeInteger(record.elapsedMs) && record.elapsedMs >= 0),
  );
  assert.doesNotMatch(JSON.stringify(records), /private-path|fixture/u);
  trace.close();
  assert.equal(sent.at(-1).type, "close");
  assert.equal(worker.referenced, true);
  worker.emit("message", { type: "closed" });
  const rootWorker = new EventEmitter();
  rootWorker.postMessage = () => {};
  rootWorker.ref = () => {};
  rootWorker.unref = () => {};
  let rootIdentity;
  const rootTrace = createStartupTrace(true, (data) => {
    rootIdentity = data;
    return rootWorker;
  });
  rootTrace.attach("D:\\fixture");
  rootTrace.fail();
  const rootPath = path.join(
    rootIdentity.dataRoot,
    `startup-${rootIdentity.date}-${rootIdentity.runId}.jsonl`,
  );
  rootWorker.emit("message", { type: "ready", path: rootPath });
  assert.equal(JSON.parse(messages[1].trim().split(": ").at(-1)), rootPath);
  rootTrace.close();
  rootWorker.emit("message", { type: "closed" });
  stderr.mock.restore();
});

test("startup log worker retries an absent root and writes only its bounded schema", async () => {
  const port = new EventEmitter();
  const results = [];
  let close;
  const closed = new Promise((resolve) => {
    close = resolve;
  });
  port.postMessage = (message) => results.push(message);
  port.close = close;
  const data = { dataRoot: "D:\\fixture", date: "2026-12-05", runId: "a".repeat(36) };
  const written = [];
  let attempts = 0;
  await startupLogWorker(data, port, async (_, __, ___, records, previous, allowRoot) => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error("not found"), { code: "ENOENT" });
    written.push({ records, previous, allowRoot });
    return { name: "D:\\fixture\\logs\\confirmed.jsonl", bytes: BigInt(written.length) };
  });
  const row = (event, elapsedMs, extra = {}) => ({
    version: 1,
    runId: data.runId,
    date: data.date,
    elapsedMs,
    event,
    ...extra,
  });
  port.emit("message", {
    type: "event",
    record: row("launcher_started", 1, { secret: "ignored" }),
  });
  port.emit("message", { type: "event", record: row("checker_code", 2, { code: "bad-path" }) });
  port.emit("message", { type: "event", record: row("sandbox_stopped", 3) });
  port.emit("message", { type: "close" });
  await closed;
  assert.deepEqual(
    written.flatMap((item) => item.records.map((record) => record.event)),
    ["launcher_started", "sandbox_stopped"],
  );
  assert.equal(written[0].previous, undefined);
  assert.equal(written[0].allowRoot, true);
  assert.doesNotMatch(
    JSON.stringify(written.flatMap((item) => item.records)),
    /secret|ignored|bad-path/u,
  );
  assert.deepEqual(results, [
    { type: "ready", path: "D:\\fixture\\logs\\confirmed.jsonl" },
    { type: "closed" },
  ]);
});

test("startup log never creates a root fallback while setup remains unconfirmed", async () => {
  const port = new EventEmitter();
  let close;
  const closed = new Promise((resolve) => {
    close = resolve;
  });
  const flags = [];
  port.postMessage = () => {};
  port.close = close;
  const data = { dataRoot: "D:\\fixture", date: "2026-12-05", runId: "b".repeat(36) };
  await startupLogWorker(data, port, async (_, __, ___, ____, _____, allowRoot) => {
    flags.push(allowRoot);
    throw Object.assign(new Error("not found"), { code: "ENOENT" });
  });
  for (const [index, event] of ["setup_started", "setup_unconfirmed", "sandbox_stopped"].entries())
    port.emit("message", {
      type: "event",
      record: {
        version: 1,
        runId: data.runId,
        date: data.date,
        elapsedMs: index,
        event,
        ...(event === "setup_started" ? { code: "required" } : {}),
      },
    });
  port.emit("message", { type: "close" });
  await closed;
  assert.ok(flags.length > 0);
  assert.ok(flags.every((flag) => flag === false));
});

test("bare codant uses the current CMD project, not its installation folder", () => {
  assert.deepEqual(normalTerminal([], "D:\\我的 项目", true), {
    workspace: "D:\\我的 项目",
    createWorkspace: false,
    prepare: true,
    args: ["--no-animation"],
  });
});

test("default CMD home selects a separate workspace, including Windows case variants", () => {
  const roots = {
    home: "C:\\Users\\测试用户",
    installation: "C:\\Users\\测试用户\\.codant-programs\\app",
  };
  for (const cwd of [roots.home, "c:\\users\\测试用户\\"]) {
    const request = normalTerminal([], cwd, true, roots);
    assert.equal(request.workspace, path.join(roots.home, "CodantWorkspace"));
    assert.equal(request.createWorkspace, true);
    assert.equal(request.prepare, true);
  }
  const project = path.join(roots.home, "Projects", "项目一");
  assert.equal(normalTerminal([], project, true, roots).workspace, project);
  assert.equal(normalTerminal([], project, true, roots).createWorkspace, false);
});

test("interactive restore preserves the selected project and rejects ambiguous shortcuts", () => {
  const roots = {
    home: "C:\\Users\\测试用户",
    installation: "C:\\Users\\测试用户\\.codant-programs\\app",
  };
  const project = path.join(roots.home, "Projects", "项目一");
  for (const args of [
    ["-c"],
    ["--mode", "plan", "--continue"],
    ["resume"],
    ["resume", "--mode=auto"],
    ["resume", "--ascii", "--no-animation"],
  ]) {
    const request = normalTerminal(args, project, true, roots);
    assert.equal(request.workspace, project);
    assert.equal(request.createWorkspace, false);
    assert.equal(request.prepare, true);
    assert.deepEqual(request.args, args);
    const ascii = args.includes("--ascii");
    assert.throws(
      () => normalTerminal(args, roots.home, true, roots),
      ascii ? /project directory for the original session/u : /恢复会选择全局最近会话/u,
    );
    assert.throws(
      () => normalTerminal(["--from-shortcut", ...args], project, true, roots),
      ascii
        ? /shortcut cannot confirm the session's project directory/u
        : /快捷方式不能确认会话的项目目录/u,
    );
  }
  const nonInteractive = normalTerminal(["--from-shortcut", "resume"], roots.home, false, roots);
  assert.equal(nonInteractive.workspace, roots.home);
  assert.equal(nonInteractive.prepare, false);
  assert.deepEqual(nonInteractive.args, ["resume"]);
  const dumb = launchArguments(["-c"], roots.home, true, roots, "dumb");
  assert.equal(dumb.workspace, roots.home);
  assert.equal(dumb.createWorkspace, false);
  assert.equal(dumb.prepare, false);
  const newShortcut = normalTerminal(["--from-shortcut"], project, true, roots);
  assert.equal(newShortcut.workspace, path.join(roots.home, "CodantWorkspace"));
  assert.equal(newShortcut.createWorkspace, true);
});

test("MSI ASCII startup errors explain the original workspace refusal", () => {
  const roots = { home: "D:\\测试 用户", installation: "D:\\软件 😀\\Codant" };
  const cwd = path.join(roots.installation, "项目 一");
  assert.throws(
    () => normalTerminal(["chat"], cwd, true, roots),
    (error) => error.message.includes("安装目录重叠") && error.message.endsWith(cwd),
  );
  for (const [command, nextStep] of [
    ["chat", "Change to your project directory"],
    ["resume", "Change to the project directory for the original session"],
  ]) {
    assert.throws(
      () => normalTerminal([command, "--ascii", "--no-animation"], cwd, true, roots),
      (error) => {
        assert.match(error.message, /^[\x20-\x7e]+$/u);
        assert.ok(error.message.includes("overlaps the Codant installation directory"));
        assert.ok(error.message.includes(nextStep));
        assert.equal(JSON.parse(error.message.split("Workspace: ")[1]), cwd);
        return true;
      },
    );
  }
});

test("other installation overlaps explain the cause while protocols keep their directory", () => {
  const roots = { home: "C:\\Users\\user", installation: "C:\\Users\\user\\.codant-programs\\app" };
  for (const cwd of [
    "C:\\",
    "C:\\Users",
    roots.installation,
    path.join(roots.installation, "payload"),
  ]) {
    assert.throws(() => normalTerminal([], cwd, true, roots), /工作区与 Codant 程序安装目录重叠/u);
  }
  for (const args of [["--version"], ["bridge"], ["exec", "hi", "--json"], []]) {
    const request = normalTerminal(args, roots.home, false, roots);
    assert.equal(request.workspace, roots.home);
    assert.equal(request.createWorkspace, false);
  }
  assert.equal(normalTerminal(["bridge"], roots.home, true, roots).workspace, roots.home);
});
test("CLI arguments retain their values, and diagnostics do not request setup", () => {
  const args = ["sandbox", "status", "--offline", "--workspace", "D:\\我的 项目"];
  assert.deepEqual(normalTerminal(args, "D:\\当前", true).args, args);
  assert.equal(normalTerminal(args, "D:\\当前", true).prepare, false);
  assert.equal(normalTerminal(["--version"], "D:\\当前", true).prepare, false);
  assert.equal(normalTerminal(["chat", "包含 & 中文的消息"], "D:\\当前", true).prepare, false);
});

test("protocol and read-only commands never prepend setup output", () => {
  for (const args of [
    ["bridge"],
    ["serve", "--stdio"],
    ["mcp-server"],
    ["exec", "hi", "--json"],
    ["history"],
    ["model", "list"],
  ]) {
    const request = normalTerminal(args, "D:\\当前", true);
    assert.equal(request.prepare, false);
    assert.deepEqual(request.args, args);
  }
  assert.equal(
    normalTerminal(["--mode", "confirm", "--no-animation"], "D:\\当前", true).prepare,
    true,
  );
});

test("setup matches interactive mode syntax and requires a usable terminal", () => {
  for (const args of [
    [],
    ["--ascii", "--mode", "confirm"],
    ["--mode=confirm"],
    ["chat", "--mode", "plan"],
    ["chat", "--ascii", "--mode=plan"],
    ["resume", "--mode=auto"],
  ]) {
    assert.equal(normalTerminal(args, "D:\\当前", true).prepare, true);
    assert.equal(normalTerminal(args, "D:\\当前", false).prepare, false);
  }
  for (const args of [
    ["--mode"],
    ["--mode=invalid"],
    ["chat", "--ascii", "-c"],
    ["resume", "hello"],
  ]) {
    assert.equal(normalTerminal(args, "D:\\当前", true).prepare, false);
    assert.deepEqual(normalTerminal(args, "D:\\当前", true).args, args);
  }
});

test("a dumb terminal does not select a workspace or prepare the sandbox", () => {
  const roots = { home: "D:\\用户", installation: "D:\\用户\\.codant-programs\\app" };
  for (const args of [[], ["chat", "--ascii"], ["resume", "--mode=plan"]]) {
    const request = launchArguments(args, roots.home, true, roots, "dumb");
    assert.equal(request.workspace, roots.home);
    assert.equal(request.createWorkspace, false);
    assert.equal(request.prepare, false);
  }
  for (const term of ["", "xterm-256color"]) {
    const request = launchArguments([], roots.home, true, roots, term);
    assert.equal(request.workspace, path.join(roots.home, "CodantWorkspace"));
    assert.equal(request.prepare, true);
  }
});

test("bare MSI command selects ASCII only for an eligible English console", () => {
  const roots = { home: "D:\\Users\\user", installation: "D:\\Users\\user\\.codant-programs\\app" };
  const project = path.join(roots.home, "project");
  let probes = 0;
  const probe = () => {
    probes++;
    return true;
  };
  const run = (
    args = [],
    terminal = true,
    term = "",
    env = {},
    platform = "win32",
    candidate = probe,
  ) => launchArguments(args, project, terminal, roots, term, env, candidate, platform);
  assert.deepEqual(run(), {
    workspace: project,
    createWorkspace: false,
    prepare: true,
    args: ["--no-animation", "--ascii"],
  });
  assert.equal(probes, 1);
  for (const env of [
    { CODANT_CONSOLE_MODE: "unicode" },
    { codant_console_mode: "UNICODE" },
    { WT_SESSION: "session" },
    { TERM_PROGRAM: "vscode" },
    { ConEmuANSI: "ON" },
    { VSCODE_PID: "12" },
    { WEZTERM_PANE: "1" },
    { ALACRITTY_SOCKET: "socket" },
    { TERMINAL_EMULATOR: "JetBrains-JediTerm" },
    { SSH_CONNECTION: "remote" },
  ])
    assert.deepEqual(run([], true, "", env).args, ["--no-animation"]);
  assert.deepEqual(run([], true, "xterm-256color").args, ["--no-animation"]);
  assert.deepEqual(run([], true, "", {}, "linux").args, ["--no-animation"]);
  assert.deepEqual(run([], true, "", {}, "win32", () => false).args, ["--no-animation"]);
  assert.deepEqual(
    run([], true, "", {}, "win32", () => {
      throw new Error("unavailable");
    }).args,
    ["--no-animation"],
  );
  assert.deepEqual(run([], false).args, ["--no-animation"]);
  for (const args of [
    ["bridge"],
    ["--version"],
    ["chat"],
    ["resume"],
    ["--no-animation"],
    ["--ascii"],
  ])
    assert.deepEqual(run(args).args, args);
  assert.equal(probes, 1, "excluded commands and explicit choices must not probe");
  const installation = path.join(roots.installation, "项目");
  assert.throws(
    () => launchArguments([], installation, true, roots, "", {}, () => true, "win32"),
    (error) => {
      assert.match(error.message, /^[\x20-\x7e]+$/u);
      assert.equal(JSON.parse(error.message.split("Workspace: ")[1]), installation);
      return true;
    },
  );
});

test("console probe binds system functions and refuses unavailable or other consoles", () => {
  const calls = [];
  const hwnd = {};
  const make = ({
    language = 0x0409,
    visible = 1,
    window = hwnd,
    system = "C:\\Windows\\System32",
  } = {}) => ({
    load(name) {
      calls.push(name);
      return {
        func(convention, fn) {
          assert.equal(convention, "__stdcall");
          if (fn === "GetSystemDirectoryW")
            return (buffer) => {
              Buffer.from(system, "utf16le").copy(buffer);
              return system.length;
            };
          if (fn === "GetConsoleWindow") return () => window;
          if (fn === "IsWindowVisible")
            return (value) => {
              assert.equal(value, hwnd);
              return visible;
            };
          if (fn === "GetUserDefaultUILanguage") return () => language;
          throw new Error("unexpected function " + fn);
        },
      };
    },
  });
  assert.equal(
    visibleEnglishConsole(() => make()),
    true,
  );
  assert.deepEqual(calls, [
    "kernel32.dll",
    "C:\\Windows\\System32\\kernel32.dll",
    "C:\\Windows\\System32\\user32.dll",
  ]);
  assert.equal(
    visibleEnglishConsole(() => make({ language: 0x0809 })),
    true,
  );
  assert.equal(
    visibleEnglishConsole(() => make({ language: 0x0804 })),
    false,
  );
  assert.equal(
    visibleEnglishConsole(() => make({ visible: 0 })),
    false,
  );
  assert.equal(
    visibleEnglishConsole(() => make({ window: null })),
    false,
  );
  assert.equal(
    visibleEnglishConsole(() => make({ system: "relative" })),
    false,
  );
  assert.equal(
    visibleEnglishConsole(() => {
      throw new Error("missing bundled Koffi");
    }),
    false,
  );
});
