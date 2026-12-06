"use strict";
const fs = require("node:fs/promises");
const { constants, createReadStream } = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { homedir } = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- The packaged launcher is CommonJS.
const { pipeline } = require("node:stream/promises");
const path = require("node:path");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function fileDigest(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), async (source) => {
    for await (const chunk of source) hash.update(chunk);
  });
  return hash.digest("hex");
}

function asciiText(value) {
  return value.replace(/[^\x20-\x7e]/gu, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

function displayPath(value, ascii = false) {
  if (ascii) {
    const escaped = asciiText(JSON.stringify(value));
    return escaped.length <= 2048 ? escaped : "(path too long to display)";
  }
  return value.replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (character) => `\\u${character.codePointAt(0).toString(16).padStart(4, "0")}`,
  );
}

// Use known column widths only; unfamiliar Unicode is rendered as ASCII escapes.
function progressTail(value, maximum) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const parts = Array.from(segmenter.segment(value), ({ segment }) => {
    let text = "";
    let width = 0;
    for (const character of segment) {
      const point = character.codePointAt(0);
      if (point >= 0x20 && point <= 0x7e) {
        text += character;
        width++;
      } else if (
        (point >= 0x4e00 && point <= 0x9fff) ||
        (point >= 0x3040 && point <= 0x30ff) ||
        (point >= 0xac00 && point <= 0xd7a3) ||
        (point >= 0xff01 && point <= 0xff60)
      ) {
        text += character;
        width += 2;
      } else {
        const escaped = `\\u{${point.toString(16)}}`;
        text += escaped;
        width += escaped.length;
      }
    }
    return { text, width };
  });
  const width = parts.reduce((sum, part) => sum + part.width, 0);
  const shortened = width > maximum;
  if (shortened && maximum < 4) return "";
  const budget = maximum - (shortened ? 3 : 0);
  let text = "";
  let used = 0;
  for (let index = parts.length - 1; index >= 0; index--) {
    if (used + parts[index].width > budget) break;
    used += parts[index].width;
    text = parts[index].text + text;
  }
  return (shortened ? "..." : "") + text;
}

const recoveryFiles = [
  "start-codant.cjs",
  "Start-Codant.cmd",
  "Codant.cmd",
  "payload/codant.exe",
  "payload/checker-runtime/runtime/node.exe",
  "payload/checker-runtime/manifest.json",
  "payload/native/windows-x64/manifest.json",
  "payload/native/windows-x64/codant-windows-sandbox.exe",
  "payload/native/windows-x64/codant-windows-sandbox-setup.exe",
  "payload/native/windows-x64/codant-command-runner.exe",
];

// A missing file is an incomplete installation; unknown access or links are not.
async function installedFile(target, name) {
  const file = path.join(target, name);
  try {
    await directory(path.dirname(file));
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error("已有安装含无法信任的文件：" + displayPath(file));
    return info;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function completedInstallation(
  target,
  identity,
  manifestBytes,
  manifest,
  recovery,
  npm = false,
) {
  const receiptInfo = await installedFile(target, "installed.json");
  if (!receiptInfo || receiptInfo.size > 4096) return false;
  let receipt;
  try {
    receipt = JSON.parse(await fs.readFile(path.join(target, "installed.json"), "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === "ENOENT") return false;
    throw error;
  }
  const stored = await installedFile(target, "distribution.json");
  if (!stored || stored.size !== manifestBytes.length || receipt?.manifest !== identity)
    return false;
  let storedBytes;
  try {
    storedBytes = await fs.readFile(path.join(target, "distribution.json"));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (digest(storedBytes) !== identity) return false;
  if (!recovery && !npm) return true;

  const expected = new Map(manifest.files.map((file) => [file.path.toLowerCase(), file]));
  const required = npm ? [...recoveryFiles, "msi-launcher.cjs", "package-id.txt"] : recoveryFiles;
  for (const name of required) {
    const file = expected.get(name.toLowerCase());
    if (!file) throw new Error("分发包缺少恢复所需文件：" + name);
    const info = await installedFile(target, file.path);
    if (!info || info.size !== file.bytes) return false;
    try {
      if ((await fileDigest(path.join(target, file.path))) !== file.sha256) return false;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }
  return true;
}

async function verifyNpmInstallation(target, manifestSha256) {
  const manifestPath = path.join(target, "distribution.json");
  const info = await installedFile(target, "distribution.json");
  if (!info || info.size > 16 * 1024 * 1024) return false;
  const bytes = await fs.readFile(manifestPath);
  if (digest(bytes) !== manifestSha256) return false;
  return completedInstallation(
    target,
    manifestSha256,
    bytes,
    validateManifest(JSON.parse(bytes)),
    true,
    true,
  );
}

function installationProgress(total, output) {
  const enabled =
    process.stdin.isTTY === true &&
    output.isTTY === true &&
    (process.env.TERM || "").toLowerCase() !== "dumb";
  let active = false;
  let completed = 0;
  let current = "";
  const render = () => {
    const columns = output.columns;
    if (!Number.isInteger(columns) || columns < 18) {
      if (active) output.write("\r\u001b[2K\n");
      active = false;
      return;
    }
    const count = `${completed}/${total}`;
    const filled = Math.floor((completed * 10) / total);
    const bar = columns >= 50 ? ` [${"=".repeat(filled)}${" ".repeat(10 - filled)}]` : "";
    const width = 5 + count.length + bar.length;
    if (columns <= width) {
      if (active) output.write("\r\u001b[2K\n");
      active = false;
      return;
    }
    const prefix = `安装 ${count}${bar}`;
    const tail = progressTail(current, Math.max(0, columns - width - 2));
    output.write(`\r\u001b[2K${prefix}${tail ? " " + tail : ""}`);
    active = true;
  };
  const timer = enabled ? setInterval(render, 1000) : undefined;
  timer?.unref();
  return {
    update(done, name, force = false) {
      if (!enabled) return;
      completed = done;
      current = name;
      if (force) render();
    },
    receipt() {
      if (timer) clearInterval(timer);
      if (active) output.write("\r\u001b[2K");
      output.write("正在写入安装回执…\n");
      active = false;
    },
    close() {
      if (timer) clearInterval(timer);
      if (active) output.write("\n");
      active = false;
    },
  };
}

// Installation never follows directory links or merges into a half-installed release.
async function directory(input, create = false, ascii = false) {
  const absolute = path.resolve(input);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let info;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      if (!create || error.code !== "ENOENT") throw error;
      try {
        await fs.mkdir(current);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      info = await fs.lstat(current);
    }
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error(
        (ascii ? "Expected a directory with no links: " : "目录不能是链接或文件：") +
          displayPath(current, ascii),
      );
  }
  return fs.realpath(absolute);
}

// Resolve existing ancestors without creating the data root. The native setup owns
// creation of absent components and can set the requesting user's Windows owner.
async function dataDirectory(input, ascii = false) {
  if (!path.isAbsolute(input))
    throw new Error(
      ascii ? "CODANT_DATA_DIR must be an absolute path." : "CODANT_DATA_DIR 必须是绝对路径。",
    );
  let current = path.resolve(input);
  const missing = [];
  for (;;) {
    try {
      const existing = await directory(current, false, ascii);
      return { root: path.join(existing, ...missing), existed: missing.length === 0 };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function containsDirectory(parent, child) {
  const part = path.relative(path.resolve(parent).toLowerCase(), path.resolve(child).toLowerCase());
  return (
    part === "" || (part !== ".." && !part.startsWith(".." + path.sep) && !path.isAbsolute(part))
  );
}

async function readSandboxVersionReceipt(marker, expected, ascii = false) {
  let info;
  try {
    info = await fs.lstat(marker);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error(
      ascii ? "The sandbox version record is not a regular file." : "沙箱版本记录不是普通文件。",
    );
  let receipt;
  try {
    receipt = JSON.parse(await fs.readFile(marker, "utf8"));
  } catch (error) {
    throw new Error(
      ascii
        ? "The sandbox version record could not be read. The original record was preserved. Run codant sandbox status --offline."
        : "无法读取沙箱版本记录，已保留原记录。可运行 codant sandbox status --offline 查看状态。",
      { cause: error },
    );
  }
  if (receipt?.identity !== expected.identity || receipt?.dataRoot !== expected.dataRoot)
    throw new Error(
      ascii
        ? "The sandbox version record does not match this launch. The original record was preserved."
        : "沙箱版本记录不匹配，已保留原记录。",
    );
  return true;
}

async function publishSandboxVersionReceipt(marker, receipt, ascii = false) {
  const candidate = path.join(path.dirname(marker), ".sandbox-receipt-" + randomUUID() + ".tmp");
  const file = await fs.open(candidate, "wx", 0o600);
  let closed = false;
  try {
    let writeError;
    try {
      await file.writeFile(JSON.stringify(receipt), "utf8");
      await file.sync();
    } catch (error) {
      writeError = error;
    }
    try {
      await file.close();
      closed = true;
    } catch (error) {
      if (writeError)
        throw new AggregateError([writeError, error], writeError.message, { cause: writeError });
      throw error;
    }
    if (writeError) throw writeError;
    try {
      // The same-volume link publishes the closed file and cannot replace the final name.
      await fs.link(candidate, marker);
    } catch (error) {
      if (error.code === "EEXIST") {
        if (await readSandboxVersionReceipt(marker, receipt, ascii)) return;
      }
      throw new Error(
        ascii
          ? "Could not publish the sandbox version record. Run codant sandbox status --offline."
          : "无法发布沙箱版本记录。可运行 codant sandbox status --offline 查看状态。",
        { cause: error },
      );
    }
  } finally {
    // A cleanup error must not turn a published receipt into a failed launch.
    if (closed) await fs.unlink(candidate).catch(() => {});
  }
}

function validateManifest(manifest) {
  if (manifest.schema !== 1 || !Array.isArray(manifest.files) || !manifest.files.length)
    throw new Error("分发包清单无效，请重新完整解压。");
  const names = new Set();
  for (const file of manifest.files) {
    if (
      typeof file.path !== "string" ||
      file.path
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            /[\\:\x00-\x1f<>"|?*]/u.test(part) ||
            /[. ]$/u.test(part),
        ) ||
      names.has(file.path.toLowerCase()) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      !/^[a-f0-9]{64}$/u.test(file.sha256)
    )
      throw new Error("分发包清单含无效或重复路径。");
    names.add(file.path.toLowerCase());
  }
  for (const name of names) {
    for (let slash = name.indexOf("/"); slash !== -1; slash = name.indexOf("/", slash + 1)) {
      if (names.has(name.slice(0, slash))) throw new Error("分发包清单中的文件路径与父目录冲突。");
    }
  }
  for (const required of [
    "payload/codant.exe",
    "payload/checker-runtime/runtime/node.exe",
    "start-codant.cjs",
    "start-codant.cmd",
  ])
    if (!names.has(required)) throw new Error("分发包缺少必要程序：" + required);
  return manifest;
}

async function install(source, installParent, options) {
  try {
    return await installFiles(source, installParent, options);
  } catch (error) {
    const where = typeof error.path === "string" ? error.path : installParent;
    if (error.code === "ENOSPC" || error.code === "EDQUOT")
      throw new Error("安装磁盘空间不足，已保留已有目录：" + displayPath(where), { cause: error });
    if (error.code === "EACCES" || error.code === "EPERM")
      throw new Error("安装时访问被拒绝，请检查分发包和安装目录权限：" + displayPath(where), {
        cause: error,
      });
    if (error.code === "ENOENT")
      throw new Error("安装需要的文件或目录不存在：" + displayPath(where), { cause: error });
    throw error;
  }
}

async function installFiles(
  source,
  installParent,
  { manifestSha256, output = process.stdout } = {},
) {
  await directory(source);
  const bytes = await fs.readFile(path.join(source, "distribution.json"));
  const manifest = validateManifest(JSON.parse(bytes));
  const identity = digest(bytes);
  if (manifestSha256 && manifestSha256 !== identity) throw new Error("npm 分发包清单摘要不匹配。");
  if (
    manifestSha256 &&
    !["msi-launcher.cjs", "package-id.txt"].every((name) =>
      manifest.files.some((file) => file.path === name),
    )
  )
    throw new Error("npm 启动文件缺失。");
  const parent = await directory(installParent, true);
  const base = "windows-x64-" + identity.slice(0, 16);
  const candidates = Array.from({ length: 9 }, (_, attempt) =>
    path.join(parent, base + (attempt ? `-recovery-${attempt}` : "")),
  );
  const reuse = async (candidate, attempt) => {
    try {
      await directory(candidate);
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    if (
      !(await completedInstallation(
        candidate,
        identity,
        bytes,
        manifest,
        attempt > 0,
        Boolean(manifestSha256),
      ))
    )
      return false;
    if (attempt) output.write("正在复用已恢复的安装：" + displayPath(candidate) + "\n");
    return true;
  };
  // Search all existing candidates first; an earlier empty slot must not hide a complete one.
  for (const [attempt, candidate] of candidates.entries()) {
    if (await reuse(candidate, attempt)) return { target: candidate, identity };
  }
  let target;
  for (const [attempt, candidate] of candidates.entries()) {
    try {
      await fs.mkdir(candidate);
      target = candidate;
      if (attempt) output.write("原安装目录未完成，已保留；正在安装到新目录。\n");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (await reuse(candidate, attempt)) return { target: candidate, identity };
    }
  }
  if (!target)
    throw new Error(
      "未完成的安装目录过多，均已保留；请检查磁盘空间，或使用 MSI 安装。安装根：" +
        displayPath(parent),
    );
  output.write("正在安装完整程序和运行附件…\n安装目录：" + displayPath(target) + "\n");
  const progress = installationProgress(manifest.files.length, output);
  try {
    progress.update(0, "", true);
    let completed = 0;
    const batchSize = 4;
    for (let offset = 0; offset < manifest.files.length; offset += batchSize) {
      const batch = manifest.files.slice(offset, offset + batchSize);
      progress.update(completed, batch[0].path);
      // Settle every started copy before the launcher can retire the archive or release its lock.
      const results = await Promise.allSettled(
        batch.map(async (file) => {
          const from = path.join(source, file.path);
          await directory(path.dirname(from));
          const info = await fs.lstat(from);
          if (!info.isFile() || info.isSymbolicLink() || info.size !== file.bytes)
            throw new Error("分发包文件缺失或异常：" + displayPath(file.path));
          const to = path.join(target, file.path);
          await directory(path.dirname(to), true);
          await fs.copyFile(from, to, constants.COPYFILE_EXCL);
          if ((await fileDigest(to)) !== file.sha256)
            throw new Error("文件校验失败：" + displayPath(file.path));
          progress.update(++completed, file.path, completed === manifest.files.length);
        }),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
    progress.receipt();
    await fs.writeFile(path.join(target, "distribution.json"), bytes, { flag: "wx" });
    await fs.writeFile(
      path.join(target, "installed.json"),
      JSON.stringify({ manifest: identity }),
      {
        flag: "wx",
      },
    );
    output.write("安装文件已准备完成。\n");
    return { target, identity };
  } finally {
    progress.close();
  }
}

function run(executable, args, options, interactive = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.workspace,
      env: options.env,
      shell: false,
      windowsHide: !interactive,
      stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "",
      failure,
      registrationNoticeShown = false,
      setupNoticeShown = false;
    const setup = args[0] === "sandbox" && args[1] === "setup";
    child.on("error", (error) => {
      failure = error;
    });
    if (!interactive) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout = (stdout + chunk).slice(-1024 * 1024);
      });
      child.stderr.on("data", (chunk) => {
        const observed = stderr + chunk;
        if (setup && !registrationNoticeShown && observed.includes("[codant-setup-registering]")) {
          registrationNoticeShown = true;
          traceStartup(options, "registration_observed");
          try {
            process.stdout.write(
              "Checking this version's isolated runtime. First-time preparation may take a moment.\n" +
                (options.ascii ? "" : "正在核验当前版本的隔离运行时，首次可能需要等待。\n"),
            );
          } catch {
            // The child still owns the original preparation.
          }
        }
        if (setup && !setupNoticeShown && observed.includes("[codant-setup-unconfirmed]")) {
          setupNoticeShown = true;
          traceStartup(options, "setup_unconfirmed_notice");
          try {
            process.stderr.write(
              "Sandbox setup is unconfirmed. The original operation may still be running. Do not launch again or retry.\n" +
                (options.ascii
                  ? ""
                  : "初始化结果未确认，原操作可能仍在运行，请勿重复启动或重试。\n"),
            );
          } catch {
            // The notification is best-effort; keep waiting for the original process.
          }
        }
        stderr = observed.slice(-65536);
      });
    }
    child.once("close", (code, signal) => {
      if (failure) reject(failure);
      else resolve({ code, signal, stdout, stderr });
    });
  });
}

// This callback is local to the MSI launcher. It never receives a response body.
function traceStartup(options, event, code) {
  try {
    options.trace?.(event, code);
  } catch {
    // Diagnostics must not change the original setup operation.
  }
}

const checkerCodes = new Set([
  "unavailable",
  "preflight-failed",
  "spawn-failed",
  "protocol-failed",
  "observation-timeout",
  "native_execution_failed",
  "cancelled",
  "close-unconfirmed",
]);
const checkerDetails = new Set([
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
]);

function singleStartupCode(message, prefix, allowed) {
  if (typeof message !== "string" || message.length > 65536) return undefined;
  const matches = [...message.matchAll(/\[checker-code(?:-detail)?\/[a-z0-9_-]{1,80}\]/gu)].filter(
    (token) => token[0].startsWith(`[${prefix}/`),
  );
  if (matches.length !== 1) return undefined;
  const code = matches[0][0].slice(prefix.length + 2, -1);
  return allowed.has(code) ? code : undefined;
}

async function prepareSandbox(executable, options, prepared, invoke = run) {
  const { ascii } = options;
  const statusHint = "Run codant sandbox status --offline to inspect it.";
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  const query = async () => {
    traceStartup(options, "preflight_started");
    const result = await invoke(
      executable,
      ["sandbox", "status", "--offline", "--json", "--workspace", options.workspace],
      options,
    );
    if (interrupted)
      throw new Error(
        ascii
          ? "Startup cancelled. The original sandbox check has exited."
          : "已取消打开 Codant，原沙箱启动检查已退出。",
      );
    if (result.code !== 0 || result.signal)
      throw new Error(
        ascii
          ? "Could not read the sandbox status. " + statusHint
          : "沙箱状态读取失败，请运行 codant sandbox status --offline 检查。",
      );
    const status = JSON.parse(result.stdout);
    if (
      status.helper?.state !== "verified" ||
      status.layout?.state !== "inspected" ||
      !["required", "configured"].includes(status.setup?.state)
    ) {
      const details = JSON.stringify({
        helper: status.helper,
        layout: status.layout,
        setup: status.setup,
      });
      throw new Error(
        ascii
          ? "Sandbox preflight failed. " + statusHint + " " + asciiText(details)
          : "沙箱前置检查未通过：" + details,
      );
    }
    traceStartup(options, "preflight_confirmed", status.setup.state);
    return status;
  };
  process.on("SIGINT", interrupt);
  try {
    process.stdout.write(
      options.ascii
        ? "Checking sandbox installation...\n"
        : "Checking sandbox installation... / 正在检查沙箱安装…\n",
    );
    let status = await query();
    if (!prepared || status.setup.state === "required") {
      traceStartup(options, "setup_started", status.setup.state);
      process.stdout.write(
        status.setup.state === "required"
          ? "First-time sandbox setup. Review and confirm the Windows UAC prompt if shown. Cancel stops startup.\n" +
              (options.ascii
                ? ""
                : "首次初始化本机沙箱。若 Windows 显示 UAC，请确认。取消后会停止启动。\n")
          : "Preparing this version to use the existing sandbox..." +
              (options.ascii ? "\n" : " / 正在为当前版本准备沙箱运行时…\n"),
      );
      const result = await invoke(executable, ["sandbox", "setup", "--json"], options);
      let receipt;
      try {
        receipt = JSON.parse(result.stdout);
      } catch {
        // Closing the child alone does not confirm the original native operation.
      }
      const detail = typeof receipt?.message === "string" ? receipt.message : undefined;
      const settled =
        !result.signal &&
        detail !== undefined &&
        ((result.code === 0 && ["completed", "not_required"].includes(receipt.state)) ||
          (result.code === 1 && receipt.state === "failed"));
      // Only a closed child with its matching result is a confirmed setup outcome.
      if (settled) {
        traceStartup(options, "setup_settled", receipt.state);
        if (receipt.state === "failed") {
          const code = singleStartupCode(detail, "checker-code", checkerCodes);
          const classification = singleStartupCode(detail, "checker-code-detail", checkerDetails);
          if (code !== undefined && code !== "close-unconfirmed")
            traceStartup(options, "checker_code", code);
          if (code === "native_execution_failed" && classification !== undefined)
            traceStartup(options, "checker_detail", classification);
        }
      } else {
        traceStartup(options, "setup_unconfirmed");
        if (receipt?.state === "unknown") {
          const code = singleStartupCode(detail, "checker-code", checkerCodes);
          if (code === "close-unconfirmed") traceStartup(options, "checker_code", code);
        }
      }
      if (!settled) {
        const unconfirmedDetail = receipt?.state === "unknown" ? detail : undefined;
        throw new Error(
          ascii
            ? "Sandbox setup is unconfirmed. System changes may be partial. Do not launch again or retry. " +
                statusHint +
                " " +
                asciiText(unconfirmedDetail || "No confirmed receipt was returned.")
            : "沙箱初始化结果未确认，系统可能已部分修改，请勿重复启动或重试。可运行 codant sandbox status --offline 查看状态。 " +
                (unconfirmedDetail || "未收到可确认的回执。"),
        );
      }
      if (interrupted)
        throw new Error(
          ascii
            ? "Startup cancelled after receiving the original sandbox setup result."
            : "已收到原初始化结果，已取消打开 Codant。",
        );
      if (receipt.state !== "completed")
        throw new Error(
          ascii
            ? "Sandbox setup did not complete. " + statusHint + " " + asciiText(detail)
            : "沙箱初始化未完成：" + detail,
        );
      status = await query();
    }
    if (status.setup.state !== "configured")
      throw new Error(
        ascii
          ? "Sandbox setup is unconfirmed. Startup stopped. " + statusHint
          : "沙箱初始化结果未确认，停止启动。",
      );
    traceStartup(options, "sandbox_ready");
  } catch (error) {
    traceStartup(options, "sandbox_stopped");
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
  }
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("此包用于 Windows x64。");
  const supplied = process.argv[2];
  if (process.argv.length > 3 || (supplied && !path.isAbsolute(supplied)))
    throw new Error('用法：Start-Codant.cmd "工作区绝对路径"，或直接双击使用默认工作区。');
  const term = process.env.TERM || "";
  if (
    term === "dumb" ||
    process.stdin.isTTY !== true ||
    process.stdout.isTTY !== true ||
    (process.stdout.columns ?? 0) <= 0 ||
    (process.stdout.rows ?? 0) <= 0 ||
    typeof process.stdin.setRawMode !== "function"
  )
    throw new Error(
      '当前终端不支持交互启动。请检查 TERM 及终端输入输出，然后在 Windows Terminal 运行 Start-Codant.cmd；非交互命令可使用 "' +
        path.join(__dirname, "Codant.cmd") +
        '" --help。工具任务仍需按现有规则初始化沙箱并经过审批。',
    );
  const dataInput = process.env.CODANT_DATA_DIR || path.join(homedir(), ".codant");
  const data = await dataDirectory(dataInput);
  let dataRoot = data.root;
  const home = await directory(homedir());
  const workspaceInput = supplied || path.join(home, "CodantWorkspace");
  const installParent = path.join(home, ".codant-programs");
  if (
    !data.existed &&
    ((!supplied && containsDirectory(dataRoot, workspaceInput)) ||
      containsDirectory(dataRoot, installParent) ||
      containsDirectory(installParent, dataRoot))
  )
    throw new Error("首次数据目录不能与默认工作区或程序安装目录重叠，请选择独立的数据目录。");
  const workspace = await directory(workspaceInput, !supplied);
  const { target, identity } = await install(__dirname, installParent);
  // Never interpret a project directory as executable shell text or a configuration source.
  const env = {
    ...process.env,
    CODANT_DATA_DIR: dataRoot,
  };
  for (const key of Object.keys(env))
    if (
      ["TERM", "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "BUN_BE_BUN"].includes(key.toUpperCase())
    )
      delete env[key];
  env.TERM = term || "xterm-256color";
  const executable = path.join(target, "payload", "codant.exe");
  const markerFor = (root) => path.join(target, "sandbox-" + digest(root.toLowerCase()) + ".json");
  const prepared =
    data.existed && (await readSandboxVersionReceipt(markerFor(dataRoot), { identity, dataRoot }));
  const options = { workspace, env };
  try {
    await prepareSandbox(executable, options, prepared);
  } catch (error) {
    try {
      const logDirectory = await directory(target);
      // A user-selected data root must never receive a failure log here.
      if (!containsDirectory(dataRoot, logDirectory)) {
        const log = path.join(logDirectory, `startup-${Date.now()}-${randomUUID()}.log`);
        const message = error instanceof Error ? error.message : String(error);
        const bounded = message.slice(0, 4096) + (message.length > 4096 ? "\n…（已截断）" : "");
        await fs.writeFile(log, bounded, { encoding: "utf8", flag: "wx" });
        process.stderr.write("启动诊断：" + displayPath(log) + "\n");
      }
    } catch {
      // Failure to persist or display diagnostics must not replace the original error.
    }
    throw error;
  }
  const canonicalDataRoot = await directory(dataRoot);
  if (data.existed && canonicalDataRoot !== dataRoot)
    throw new Error("数据目录在启动期间发生变化，原数据已保留。");
  dataRoot = canonicalDataRoot;
  env.CODANT_DATA_DIR = dataRoot;
  if (!prepared) await publishSandboxVersionReceipt(markerFor(dataRoot), { identity, dataRoot });
  process.stdout.write(
    `安装目录：${displayPath(target)}\n工作区：${displayPath(workspace)}\n数据目录：${displayPath(dataRoot)}\n模型未配置时，请在 Codant 中输入 /model setup。\n正在打开 Codant，后台服务将自动启动…\n`,
  );
  const result = await run(executable, ["--no-animation"], options, true);
  process.exitCode = result.signal ? 1 : (result.code ?? 1);
}

module.exports = {
  asciiText,
  displayPath,
  validateManifest,
  prepareSandbox,
  readSandboxVersionReceipt,
  publishSandboxVersionReceipt,
  install,
  verifyNpmInstallation,
  fileDigest,
  run,
  directory,
  dataDirectory,
  containsDirectory,
};
if (require.main === module)
  main().catch((error) => {
    process.stderr.write("Codant 启动失败：" + error.message + "\n");
    process.exitCode = 1;
  });
