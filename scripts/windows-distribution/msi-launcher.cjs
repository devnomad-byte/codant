"use strict";
// Windows Installer owns application files. This entry never copies or repairs its installation.
const fs = require("node:fs/promises");
const path = require("node:path");
const { homedir } = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const {
  prepareSandbox,
  readSandboxVersionReceipt,
  publishSandboxVersionReceipt,
  run,
  directory,
  dataDirectory,
  containsDirectory,
  displayPath,
  asciiText,
} = require("./start-codant.cjs");

// Keep both the producer and the background writer closed to arbitrary text.
const startupEvents = Object.freeze({
  launcher_started: [],
  workspace_ready: [],
  preflight_started: [],
  preflight_confirmed: ["required", "configured"],
  setup_started: ["required", "configured"],
  registration_observed: [],
  setup_unconfirmed_notice: [],
  setup_settled: ["completed", "not_required", "failed"],
  setup_unconfirmed: [],
  checker_code: [
    "unavailable",
    "preflight-failed",
    "spawn-failed",
    "protocol-failed",
    "observation-timeout",
    "native_execution_failed",
    "cancelled",
    "close-unconfirmed",
  ],
  checker_detail: [
    "tree-capture",
    "access-inspection",
    "access-preparation",
    "ancestor-preparation",
    "seal",
    "manifest-deadline",
    "tree-deadline",
    "graph-deadline",
    "registry-deadline",
    "installation-dacl-unavailable",
    "installation-attributes-denied",
    "preparation-stopped-or-expired",
  ],
  sandbox_ready: [],
  sandbox_stopped: [],
  receipt_confirmed: [],
  application_starting: [],
  application_closed: ["success", "failure", "signal"],
  launcher_failed: [],
});

function validStartupEvent(event, code) {
  if (!Object.hasOwn(startupEvents, event)) return false;
  const codes = startupEvents[event];
  return codes.length === 0 ? code === undefined : codes.includes(code);
}

// Never wait for disk IO on the launch path. The worker may be abandoned at
// process exit, so a log is a best-effort observation, not a close receipt.
function createStartupTrace(
  ascii,
  makeWorker = (data) => new Worker(__filename, { workerData: data }),
) {
  const runId = randomUUID();
  const date = new Date().toISOString().slice(0, 10);
  const started = process.hrtime.bigint();
  const pending = [];
  let worker;
  let expectedPaths;
  let availablePath;
  let failed = false;
  let announced = false;
  let closeTimer;
  let workerExited = false;
  const releaseWait = () => {
    if (closeTimer !== undefined) clearTimeout(closeTimer);
    closeTimer = undefined;
    worker?.unref();
    if (failed && !announced && availablePath === undefined) {
      announced = true;
      try {
        process.stderr.write(
          ascii
            ? "No startup log was confirmed; the private data or log directory may be absent or unavailable.\n"
            : "未确认启动日志；私有数据目录或日志目录可能不存在或不可用。\n",
        );
      } catch {
        // Do not replace the original startup result.
      }
    }
  };
  const announce = () => {
    if (!failed || announced || availablePath === undefined) return;
    announced = true;
    try {
      process.stderr.write(
        (ascii ? "Startup log (may be incomplete): " : "启动日志（可能不完整）：") +
          displayPath(availablePath, ascii) +
          "\n",
      );
    } catch {
      // Do not replace the original startup result.
    }
  };
  return {
    event(event, code) {
      if (!validStartupEvent(event, code)) return;
      try {
        const elapsedMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
        const record = {
          version: 1,
          runId,
          date,
          elapsedMs,
          event,
          ...(code === undefined ? {} : { code }),
        };
        if (pending.length < 32) pending.push(record);
        worker?.postMessage({ type: "event", record });
      } catch {
        // An unavailable logger does not affect the application.
      }
    },
    attach(dataRoot) {
      if (worker !== undefined || !path.isAbsolute(dataRoot)) return;
      const name = `startup-${date}-${runId}.jsonl`;
      expectedPaths = new Set([path.join(dataRoot, "logs", name), path.join(dataRoot, name)]);
      try {
        worker = makeWorker({ kind: "codant-msi-startup-log", dataRoot, runId, date });
        worker.unref();
        worker.on("message", (message) => {
          if (message?.type === "ready" && expectedPaths.has(message.path)) {
            availablePath = message.path;
            announce();
          }
          if (message?.type === "closed") releaseWait();
        });
        const ended = () => {
          workerExited = true;
          releaseWait();
        };
        worker.on("error", ended);
        worker.on("exit", ended);
        for (const record of pending) worker.postMessage({ type: "event", record });
        worker.unref();
      } catch {
        try {
          worker?.postMessage({ type: "close" });
          worker?.unref();
        } catch {}
        worker = undefined;
      }
    },
    fail() {
      failed = true;
      this.event("launcher_failed");
      announce();
    },
    close() {
      try {
        if (worker === undefined || workerExited) {
          releaseWait();
          return;
        }
        // The failure has already been shown. Give its final fixed record a short
        // opportunity to settle, but never wait for a slow disk indefinitely.
        if (failed && worker !== undefined) {
          worker.ref();
          closeTimer = setTimeout(releaseWait, 200);
          closeTimer.unref();
        }
        worker?.postMessage({ type: "close" });
      } catch {
        // The worker may already have closed.
        releaseWait();
      }
    },
  };
}

function sameStartupObject(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ino !== 0n && a.mode === b.mode;
}

// Never create a data root or logs directory: native setup owns first setup.
async function appendStartupLog(dataRoot, runId, date, records, previous, allowRoot = false) {
  if (
    process.platform !== "win32" ||
    !/^[a-z]:\\/iu.test(dataRoot) ||
    !/^[a-f0-9-]{36}$/u.test(runId) ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(date)
  )
    throw new Error("Startup log location unavailable");
  const root = path.resolve(dataRoot);
  let logs = previous?.directory ?? path.join(root, "logs");
  // Only fall back to the existing root after the original setup has settled.
  try {
    await fs.lstat(logs);
  } catch (error) {
    if (previous !== undefined || !allowRoot || error?.code !== "ENOENT") throw error;
    logs = root;
    await fs.lstat(root);
  }
  const dist = path.join(__dirname, "payload", "checker-runtime", "dist");
  const [
    { assertPrivateRuntimePath },
    { assertRuntimeAncestorIntegrity },
    { WindowsPrivateStoragePins },
  ] = await Promise.all([
    import(pathToFileURL(path.join(dist, "runtime-paths.js")).href),
    import(pathToFileURL(path.join(dist, "runtime-ancestor-integrity.js")).href),
    import(pathToFileURL(path.join(dist, "sandbox", "windows-private-storage.js")).href),
  ]);
  const pins = new WindowsPrivateStoragePins();
  let file;
  let closePins = true;
  try {
    const chain = [];
    for (let current = root; ; current = path.dirname(current)) {
      chain.unshift(current);
      if (path.dirname(current) === current) break;
    }
    if (logs !== root) chain.push(logs);
    for (const current of chain) {
      const before = await fs.lstat(current, { bigint: true });
      if (!before.isDirectory() || before.isSymbolicLink() || before.ino === 0n)
        throw new Error("Startup log directory unavailable");
      pins.pin(current, before, true);
      if (current === root || current === logs) await assertPrivateRuntimePath(current, before);
      else await assertRuntimeAncestorIntegrity(current, before);
      const after = await fs.lstat(current, { bigint: true });
      const canonical = await fs.realpath(current);
      if (
        !sameStartupObject(before, after) ||
        path.resolve(canonical).toLowerCase() !== path.resolve(current).toLowerCase()
      )
        throw new Error("Startup log directory changed");
    }
    const name = path.join(logs, `startup-${date}-${runId}.jsonl`);
    if (previous !== undefined) {
      const existing = await fs.lstat(name, { bigint: true });
      if (
        !existing.isFile() ||
        existing.isSymbolicLink() ||
        !sameStartupObject(previous.original, existing)
      )
        throw new Error("Startup log file changed before append");
    }
    file = await fs.open(name, previous === undefined ? "ax" : "r+", 0o600);
    const original = await file.stat({ bigint: true });
    const named = await fs.lstat(name, { bigint: true });
    const size = previous?.bytes ?? 0n;
    if (
      !original.isFile() ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      original.nlink !== 1n ||
      original.size !== size ||
      !sameStartupObject(original, named) ||
      (previous !== undefined && !sameStartupObject(previous.original, original))
    )
      throw new Error("Startup log file identity changed");
    pins.pin(name, original, false, "existing");
    await assertPrivateRuntimePath(name, original, file.fd);
    const checked = await file.stat({ bigint: true });
    const checkedName = await fs.lstat(name, { bigint: true });
    if (
      !sameStartupObject(original, checked) ||
      !sameStartupObject(checked, checkedName) ||
      checked.size !== size ||
      checkedName.size !== size
    )
      throw new Error("Startup log file changed during verification");
    const batch = Array.isArray(records) ? records : [records];
    const bytes = Buffer.from(batch.map((record) => JSON.stringify(record) + "\n").join(""));
    const written = await file.write(bytes, 0, bytes.length, Number(size));
    if (written.bytesWritten !== bytes.length) throw new Error("Startup log write incomplete");
    const total = size + BigInt(bytes.length);
    const after = await file.stat({ bigint: true });
    const afterName = await fs.lstat(name, { bigint: true });
    if (
      !sameStartupObject(original, after) ||
      !sameStartupObject(after, afterName) ||
      after.size !== total ||
      afterName.size !== total
    )
      throw new Error("Startup log changed during write");
    const ownedFile = file;
    file = undefined;
    await ownedFile.close();
    closePins = false;
    pins.close();
    return { name, directory: logs, original, bytes: total };
  } catch (error) {
    if (file !== undefined) {
      const ownedFile = file;
      file = undefined;
      try {
        await ownedFile.close();
      } catch {}
    }
    if (closePins) {
      closePins = false;
      try {
        pins.close();
      } catch {}
    }
    throw error;
  }
}

async function startupLogWorker(data, port, append = appendStartupLog) {
  let output;
  let disabled = false;
  let ready = false;
  let setupStarted = false;
  let rootAllowed = false;
  const pending = [];
  let sequence = Promise.resolve();
  const consume = async () => {
    if (disabled || pending.length === 0) return;
    while (pending.length) {
      const count = pending.length;
      try {
        output = await append(
          data.dataRoot,
          data.runId,
          data.date,
          pending.slice(0, count),
          output,
          rootAllowed,
        );
      } catch (error) {
        // Only an absent directory before the first write can become available later.
        if (output !== undefined || error?.code !== "ENOENT") disabled = true;
        return;
      }
      pending.splice(0, count);
      if (!ready) {
        ready = true;
        port.postMessage({ type: "ready", path: output.name });
      }
    }
  };
  port.on("message", (message) => {
    if (message?.type === "event") {
      const record = message.record;
      if (
        record?.version !== 1 ||
        record.runId !== data.runId ||
        record.date !== data.date ||
        !Number.isSafeInteger(record.elapsedMs) ||
        record.elapsedMs < 0 ||
        !validStartupEvent(record.event, record.code)
      )
        return;
      if (record.event === "setup_started") setupStarted = true;
      if (
        record.event === "setup_settled" ||
        (!setupStarted && ["sandbox_ready", "sandbox_stopped"].includes(record.event))
      )
        rootAllowed = true;
      // Copy only the fixed schema; never serialize caller-provided fields.
      if (pending.length < 32)
        pending.push({
          version: 1,
          runId: data.runId,
          date: data.date,
          elapsedMs: record.elapsedMs,
          event: record.event,
          ...(record.code === undefined ? {} : { code: record.code }),
        });
      sequence = sequence.then(consume).catch(() => {
        disabled = true;
      });
    } else if (message?.type === "close") {
      sequence = sequence
        .then(consume)
        .then(() => {
          port.postMessage({ type: "closed" });
          port.close();
        })
        .catch(() => {
          disabled = true;
          port.close();
        });
    }
  });
}

function isInteractiveTerminal() {
  return (
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    (process.stdout.columns ?? 0) > 0 &&
    (process.stdout.rows ?? 0) > 0 &&
    typeof process.stdin.setRawMode === "function"
  );
}

// The packaged Node host resolves Koffi only from this installation, not the project or PATH.
function loadBundledKoffi() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Fixed packaged CommonJS loader.
  return require(
    path.join(__dirname, "payload", "checker-runtime", "node_modules", "koffi", "index.cjs"),
  );
}

function visibleEnglishConsole(loadKoffi = loadBundledKoffi) {
  try {
    const koffi = loadKoffi();
    // kernel32 is a Windows KnownDLL. Ask it for the real system directory before
    // resolving either library, rather than trusting a caller-controlled PATH.
    const bootstrap = koffi.load("kernel32.dll", { global: false });
    const systemDirectory = bootstrap.func("__stdcall", "GetSystemDirectoryW", "uint32", [
      "void *",
      "uint32",
    ]);
    const buffer = Buffer.alloc(32768 * 2);
    const length = systemDirectory(buffer, 32768);
    if (!Number.isInteger(length) || length < 1 || length >= 32768) return false;
    const system = buffer.toString("utf16le", 0, length * 2);
    if (!/^[a-z]:\\/iu.test(system) || system.includes("\0") || !path.win32.isAbsolute(system))
      return false;
    const kernel = koffi.load(path.win32.join(system, "kernel32.dll"), { global: false });
    const user = koffi.load(path.win32.join(system, "user32.dll"), { global: false });
    const consoleWindow = kernel.func("__stdcall", "GetConsoleWindow", "void *", [])();
    if (consoleWindow === null || consoleWindow === undefined) return false;
    const visible = user.func("__stdcall", "IsWindowVisible", "int", ["void *"])(consoleWindow);
    if (!visible) return false;
    const language = kernel.func("__stdcall", "GetUserDefaultUILanguage", "uint16", [])();
    return Number.isInteger(language) && language > 0 && (language & 0x3ff) === 0x09;
  } catch {
    // A missing probe must not prevent the original launcher path from running.
    return false;
  }
}

function environmentValue(env, name) {
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

function useAutomaticAscii(args, interactive, term, env, probe, platform) {
  if (platform !== "win32" || !interactive || args.length !== 0) return false;
  const override = environmentValue(env, "CODANT_CONSOLE_MODE");
  if (typeof override === "string" && override.trim().toLowerCase() === "unicode") return false;
  // These are positive signs of another terminal or remote host, not proof of glyph support.
  const modern = [
    "WT_SESSION",
    "WT_PROFILE_ID",
    "TERM_PROGRAM",
    "VSCODE_PID",
    "VSCODE_INJECTION",
    "TERMINAL_EMULATOR",
    "WEZTERM_PANE",
    "WEZTERM_EXECUTABLE",
    "GHOSTTY_RESOURCES_DIR",
    "KITTY_WINDOW_ID",
    "ALACRITTY_SOCKET",
    "TERM_SESSION_ID",
    "ITERM_SESSION_ID",
    "ITERM_PROFILE",
    "KONSOLE_VERSION",
    "VTE_VERSION",
    "GNOME_TERMINAL_SCREEN",
    "CONEMUANSI",
    "CONEMUPID",
    "ANSICON",
    "MSYSTEM",
    "CYGWIN",
    "SSH_CONNECTION",
    "SSH_TTY",
    "TMUX",
    "TMUX_PANE",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
  ];
  if (term || modern.some((name) => Boolean(environmentValue(env, name)))) return false;
  try {
    return probe() === true;
  } catch {
    return false;
  }
}

function classifyArguments(
  args,
  terminal,
  term,
  env = process.env,
  probe = visibleEnglishConsole,
  platform = process.platform,
) {
  const shortcut = args[0] === "--from-shortcut";
  let forwarded = shortcut ? args.slice(1) : args;
  // Preserve machine protocols and read-only commands: only interactive entry prepares here.
  const displayFlags = new Set(["--no-animation", "--ascii"]);
  const restoreFlags = new Set(["-c", "--continue"]);
  const modes = new Set(["plan", "confirm", "auto", "full"]);
  const namedChat = ["chat", "resume"].includes(forwarded[0]);
  const candidate = namedChat ? forwarded.slice(1) : forwarded;
  let interactive = terminal && term !== "dumb";
  for (let index = 0; index < candidate.length; index++) {
    const arg = candidate[index];
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const mode = arg === "--mode" ? candidate[++index] : arg.slice(7);
      if (!modes.has(mode)) interactive = false;
    } else if (!displayFlags.has(arg) && (namedChat || !restoreFlags.has(arg))) {
      interactive = false;
    }
  }
  const restoring =
    forwarded[0] === "resume" || (!namedChat && forwarded.some((arg) => restoreFlags.has(arg)));
  if (useAutomaticAscii(args, interactive, term, env, probe, platform))
    forwarded = ["--no-animation", "--ascii"];
  return {
    shortcut,
    forwarded,
    interactive,
    restoring,
    ascii: interactive && forwarded.includes("--ascii"),
  };
}

function selectWorkspace({ shortcut, forwarded, interactive, restoring, ascii }, cwd, roots) {
  if (interactive && shortcut && restoring)
    throw new Error(
      ascii
        ? "The shortcut cannot confirm the session's project directory. Run the resume command from that directory in a terminal."
        : "快捷方式不能确认会话的项目目录。请在对应项目目录的终端中运行恢复命令。",
    );
  const useDefault =
    interactive &&
    !restoring &&
    (shortcut || path.relative(path.resolve(roots.home), path.resolve(cwd)) === "");
  const workspace = useDefault ? path.join(roots.home, "CodantWorkspace") : cwd;
  if (interactive) {
    const outside = (parent, child) => {
      const part = path.relative(parent, child);
      return part === ".." || part.startsWith(".." + path.sep) || path.isAbsolute(part);
    };
    if (!outside(workspace, roots.installation) || !outside(roots.installation, workspace)) {
      if (ascii) {
        const nextStep = restoring
          ? "Change to the project directory for the original session before resuming."
          : "Change to your project directory before running codant.";
        throw new Error(
          "The workspace overlaps the Codant installation directory. " +
            nextStep +
            " Workspace: " +
            displayPath(workspace, true),
        );
      }
      throw new Error(
        "当前工作区与 Codant 程序安装目录重叠。" +
          (restoring
            ? "恢复会选择全局最近会话，请先进入该会话对应的项目目录后重试。"
            : "请先 cd 到具体项目目录，再运行 codant。") +
          "工作区：" +
          displayPath(workspace),
      );
    }
  }
  return {
    workspace,
    createWorkspace: useDefault,
    prepare: interactive,
    args: forwarded.length ? forwarded : ["--no-animation"],
  };
}

function launchArguments(
  args,
  cwd,
  terminal = isInteractiveTerminal(),
  roots = { home: homedir(), installation: __dirname },
  term = process.env.TERM,
  env = process.env,
  probe = visibleEnglishConsole,
  platform = process.platform,
) {
  return selectWorkspace(classifyArguments(args, terminal, term, env, probe, platform), cwd, roots);
}

async function main(classification, term, trace) {
  const { ascii } = classification;
  const current = await directory(process.cwd(), false, ascii);
  const request = selectWorkspace(classification, current, {
    home: await directory(homedir(), false, ascii),
    installation: await directory(__dirname, false, ascii),
  });
  const data = request.prepare
    ? await dataDirectory(process.env.CODANT_DATA_DIR || path.join(homedir(), ".codant"), ascii)
    : undefined;
  if (data) trace?.attach(data.root);
  if (
    data &&
    !data.existed &&
    request.createWorkspace &&
    containsDirectory(data.root, request.workspace)
  )
    throw new Error(
      ascii
        ? "The data directory overlaps the default workspace. Choose a separate CODANT_DATA_DIR."
        : "首次数据目录不能与默认工作区重叠，请选择独立的数据目录。",
    );
  const workspace = await directory(request.workspace, request.createWorkspace, ascii);
  trace?.event("workspace_ready");
  if (request.createWorkspace) {
    process.stdout.write(
      ascii
        ? `Default workspace ${displayPath(workspace, true)}\nTo work in an existing project, change to its directory and run codant.\n`
        : "默认工作区：" + workspace + "\n如需处理已有项目，请进入项目目录后运行 codant。\n",
    );
  }
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (
      ["TERM", "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "BUN_BE_BUN"].includes(
        name.toUpperCase(),
      )
    )
      delete env[name];
  env.TERM = term || "xterm-256color";
  const executable = path.join(__dirname, "payload", "codant.exe");
  const options = {
    workspace,
    env,
    ascii,
    ...(trace === undefined ? {} : { trace: (event, code) => trace.event(event, code) }),
  };
  if (data) {
    let dataRoot = data.root;
    env.CODANT_DATA_DIR = dataRoot;
    const identity = (await fs.readFile(path.join(__dirname, "package-id.txt"), "utf8")).trim();
    if (!/^[a-f0-9]{64}$/u.test(identity))
      throw new Error(
        ascii
          ? "The package identity is invalid. Repair the installation with the verified installer."
          : "程序版本信息损坏，请使用安装包的“修复”。",
      );
    const mark = createHash("sha256")
      .update(identity + "\n" + __dirname)
      .digest("hex");
    const markerDirectoryFor = (root) => path.join(root, "sandbox", "launcher");
    let markerDirectoryExists = false;
    if (data.existed) {
      try {
        await directory(markerDirectoryFor(dataRoot), false, ascii);
        markerDirectoryExists = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    const prepared =
      markerDirectoryExists &&
      (await readSandboxVersionReceipt(
        path.join(markerDirectoryFor(dataRoot), mark + ".json"),
        { identity, dataRoot },
        ascii,
      ));
    await prepareSandbox(executable, options, prepared);
    const canonicalDataRoot = await directory(dataRoot, false, ascii);
    if (data.existed && canonicalDataRoot !== dataRoot)
      throw new Error(
        ascii
          ? "The data directory changed during startup. The original data was preserved."
          : "数据目录在启动期间发生变化，原数据已保留。",
      );
    dataRoot = canonicalDataRoot;
    env.CODANT_DATA_DIR = dataRoot;
    if (!prepared) {
      const markerDirectory = markerDirectoryFor(dataRoot);
      const marker = path.join(markerDirectory, mark + ".json");
      await directory(markerDirectory, true, ascii);
      await publishSandboxVersionReceipt(marker, { identity, dataRoot }, ascii);
    }
    trace?.event("receipt_confirmed");
  }
  trace?.event("application_starting");
  const result = await run(executable, request.args, options, true);
  trace?.event(
    "application_closed",
    result.signal ? "signal" : result.code === 0 ? "success" : "failure",
  );
  if (!result.signal && result.code !== 0) trace?.fail();
  process.exitCode = result.signal ? 1 : (result.code ?? 1);
}

module.exports = { launchArguments, visibleEnglishConsole, createStartupTrace, startupLogWorker };
if (!isMainThread && workerData?.kind === "codant-msi-startup-log" && parentPort) {
  void startupLogWorker(workerData, parentPort);
} else if (require.main === module) {
  // Classify before accessing paths so early refusals use the requested display mode.
  const term = process.env.TERM || "";
  const classification = classifyArguments(process.argv.slice(2), isInteractiveTerminal(), term);
  let trace;
  try {
    if (classification.interactive) trace = createStartupTrace(classification.ascii);
  } catch {
    // A diagnostic could not be initialized; startup still follows its original path.
  }
  trace?.event("launcher_started");
  main(classification, term, trace)
    .catch((error) => {
      trace?.fail();
      if (classification.ascii) {
        const message = asciiText(error.message);
        const detail = message.length <= 4096 ? message : message.slice(0, 4096) + "...";
        process.stderr.write("Codant could not start. " + detail + "\n");
      } else {
        process.stderr.write(
          "Codant could not start. Run codant sandbox status --offline to inspect the sandbox.\n" +
            "Codant 启动失败：" +
            error.message +
            "\n",
        );
      }
      process.exitCode = 1;
    })
    .finally(() => trace?.close());
}
