"use strict";
// Sandbox setup invocations are replaced; the terminal rejection uses an isolated child.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const { copyFile, mkdir, mkdtemp, rmdir, unlink } = fs;
const { tmpdir } = require("node:os");
const path = require("node:path");
const {
  displayPath,
  prepareSandbox,
  publishSandboxVersionReceipt,
  readSandboxVersionReceipt,
  validateManifest,
} = require("./start-codant.cjs");
const options = { workspace: "D:\\中文 工作区", env: { CODANT_DATA_DIR: "D:\\用户 数据" } };
const status = (state) => ({
  helper: { state: "verified" },
  layout: { state: "inspected" },
  setup: { state },
});
const response = (value, code = 0) => ({
  code,
  signal: null,
  stdout: JSON.stringify(value),
  stderr: "",
});
const completed = () => response({ state: "completed", message: "沙箱已初始化。" });

for (const [name, prepared, initial, setupCount] of [
  ["existing version does not initialize again", true, "configured", 0],
  ["new machine initializes then rechecks", false, "required", 1],
  ["new version prepares its helper directory even with existing accounts", false, "configured", 1],
])
  test(name, async () => {
    let queries = 0,
      setups = 0;
    await prepareSandbox(
      "C:\\程序 文件\\codant.exe",
      options,
      prepared,
      async (exe, args, passed) => {
        assert.equal(exe, "C:\\程序 文件\\codant.exe");
        assert.equal(passed, options);
        if (args[1] === "status") {
          assert.deepEqual(args.slice(-2), ["--workspace", options.workspace]);
          return response(status(queries++ ? "configured" : initial));
        }
        assert.deepEqual(args, ["sandbox", "setup", "--json"]);
        setups++;
        return completed();
      },
    );
    assert.equal(setups, setupCount);
    assert.equal(queries, setupCount + 1);
  });

test("cancelled or unknown setup never retries or proceeds", async () => {
  for (const state of ["failed", "unknown"]) {
    let calls = 0;
    await assert.rejects(
      prepareSandbox("codant.exe", options, false, async () =>
        ++calls === 1
          ? response(status("required"))
          : response({ state, message: "保留原状态" }, 1),
      ),
      state === "failed" ? /初始化未完成/u : /初始化结果未确认.*请勿重复启动或重试/u,
    );
    assert.equal(calls, 2);
  }
});

test("startup trace records only confirmed fixed sandbox facts", async () => {
  const events = [];
  const launch = { ...options, trace: (event, code) => events.push([event, code]) };
  let calls = 0;
  await assert.rejects(
    prepareSandbox("codant.exe", launch, false, async (_, args) => {
      calls++;
      return args[1] === "status"
        ? response(status("configured"))
        : response(
            {
              state: "failed",
              message:
                "private path and SID [checker-code/native_execution_failed] [checker-code-detail/tree-capture]",
            },
            1,
          );
    }),
    /初始化未完成/u,
  );
  assert.equal(calls, 2);
  assert.deepEqual(events, [
    ["preflight_started", undefined],
    ["preflight_confirmed", "configured"],
    ["setup_started", "configured"],
    ["setup_settled", "failed"],
    ["checker_code", "native_execution_failed"],
    ["checker_detail", "tree-capture"],
    ["sandbox_stopped", undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private path|SID/u);

  const rejectedTrace = {
    ...options,
    trace() {
      throw new Error("trace failed");
    },
  };
  let queries = 0;
  await prepareSandbox("codant.exe", rejectedTrace, true, async () => {
    queries++;
    return response(status("configured"));
  });
  assert.equal(queries, 1);
});

test("unconfirmed or ambiguous startup diagnostics do not become confirmed details", async () => {
  for (const [receipt, code] of [
    [
      { state: "unknown", message: "[checker-code/close-unconfirmed] [checker-code-detail/seal]" },
      1,
    ],
    [
      { state: "failed", message: "[checker-code-detail/seal] [checker-code-detail/tree-capture]" },
      1,
    ],
    [{ state: "failed", message: "[checker-code-detail/attacker-controlled]" }, 1],
    [{ state: "failed", message: "[checker-code-detail/seal]" }, 1],
  ]) {
    const events = [];
    const launch = { ...options, trace: (event, value) => events.push([event, value]) };
    await assert.rejects(
      prepareSandbox("codant.exe", launch, false, async (_, args) =>
        args[1] === "status" ? response(status("configured")) : response(receipt, code),
      ),
    );
    assert.equal(
      events.some(([event]) => event === "checker_detail"),
      false,
    );
    if (receipt.state === "unknown")
      assert.ok(
        events.some(([event, value]) => event === "checker_code" && value === "close-unconfirmed"),
      );
  }
});

test("ASCII launcher progress preserves setup and workdir behavior", async (t) => {
  const messages = [];
  const write = t.mock.method(process.stdout, "write", (message) => {
    messages.push(message);
    return true;
  });
  try {
    for (const initial of ["required", "configured"]) {
      let checks = 0;
      let setups = 0;
      const launch = { ...options, ascii: true };
      await prepareSandbox("codant.exe", launch, false, async (_, args, passed) => {
        assert.equal(passed, launch);
        if (args[1] === "status") {
          assert.deepEqual(args.slice(-2), ["--workspace", options.workspace]);
          return response(status(checks++ ? "configured" : initial));
        }
        assert.deepEqual(args, ["sandbox", "setup", "--json"]);
        setups++;
        return completed();
      });
      assert.equal(checks, 2);
      assert.equal(setups, 1);
    }
  } finally {
    write.mock.restore();
  }
  assert.deepEqual(messages, [
    "Checking sandbox installation...\n",
    "First-time sandbox setup. Review and confirm the Windows UAC prompt if shown. Cancel stops startup.\n",
    "Checking sandbox installation...\n",
    "Preparing this version to use the existing sandbox...\n",
  ]);
  const rawPath = "D:\\中文😀\\literal\\u200f";
  const visible = displayPath(rawPath, true);
  assert.match(visible, /^[\x20-\x7e]+$/u);
  assert.equal(JSON.parse(visible), rawPath);
  assert.equal(displayPath("界".repeat(350), true), "(path too long to display)");
});

test("Ctrl+C waits for original preparation exit and prevents launch", async () => {
  const { promise: started, resolve: start } = Promise.withResolvers();
  const { promise: retired, resolve: retire } = Promise.withResolvers();
  let calls = 0;
  const signals = process.listenerCount("SIGINT");
  const operation = prepareSandbox("codant.exe", options, false, async (_, args) => {
    calls++;
    if (args[1] === "status") return response(status("configured"));
    start();
    return retired;
  });
  try {
    await started;
    process.emit("SIGINT");
    await Promise.resolve();
    assert.equal(process.listenerCount("SIGINT"), signals + 1);
    assert.equal(calls, 2);
    retire(completed());
    await assert.rejects(operation, {
      message: "已收到原初始化结果，已取消打开 Codant。",
    });
    assert.equal(process.listenerCount("SIGINT"), signals);
    assert.equal(calls, 2);
  } finally {
    retire(completed());
    await Promise.allSettled([operation]);
  }
});

test("Ctrl+C preserves an unconfirmed setup result", async (t) => {
  const unknown = response({ state: "unknown", message: "[checker-code/close-unconfirmed]" }, 1);
  for (const [ascii, result, detail] of [
    [false, unknown, "[checker-code/close-unconfirmed]"],
    [true, unknown, "[checker-code/close-unconfirmed]"],
    [
      true,
      { code: null, signal: "SIGINT", stdout: '{"state":', stderr: "" },
      "No confirmed receipt was returned.",
    ],
    [false, { ...completed(), code: 1 }, "未收到可确认的回执。"],
  ]) {
    const calls = [];
    const signals = process.listenerCount("SIGINT");
    const operation = prepareSandbox(
      "codant.exe",
      { ...options, ascii },
      false,
      async (_, args) => {
        calls.push(args[1]);
        if (args[1] === "status") return response(status("required"));
        process.emit("SIGINT");
        return result;
      },
    );
    const summary = ascii
      ? "Sandbox setup is unconfirmed. System changes may be partial. Do not launch again or retry. Run codant sandbox status --offline to inspect it."
      : "沙箱初始化结果未确认，系统可能已部分修改，请勿重复启动或重试。可运行 codant sandbox status --offline 查看状态。";
    await assert.rejects(operation, (error) => {
      assert.equal(error.message, summary + " " + detail);
      t.diagnostic(error.message);
      return true;
    });
    assert.deepEqual(calls, ["status", "setup"]);
    assert.equal(process.listenerCount("SIGINT"), signals);
  }
});

test("missing helper or unknown setup stops before mutation", async () => {
  for (const state of [
    { ...status("required"), helper: { state: "missing" } },
    status("unknown"),
  ]) {
    let calls = 0;
    await assert.rejects(
      prepareSandbox("codant.exe", options, false, async () => {
        calls++;
        return response(state);
      }),
      /前置检查未通过/u,
    );
    assert.equal(calls, 1);
  }
});

test("ASCII sandbox preparation errors preserve the observed result and stop", async () => {
  const launch = { ...options, ascii: true };
  const calls = [];
  await assert.rejects(
    prepareSandbox("codant.exe", launch, false, async (_, args) => {
      calls.push(args[1]);
      return response({ ...status("required"), helper: { state: "missing", reason: "缺失" } });
    }),
    (error) => {
      assert.match(error.message, /^Sandbox preflight failed\./u);
      assert.match(error.message, /^[\x20-\x7e]+$/u);
      assert.ok(error.message.includes('"state":"missing"'));
      return true;
    },
  );
  assert.deepEqual(calls, ["status"]);
  calls.length = 0;
  await assert.rejects(
    prepareSandbox("codant.exe", launch, false, async (_, args) => {
      calls.push(args[1]);
      return args[1] === "status"
        ? response(status("required"))
        : response({ state: "unknown", message: "保留原状态" }, 1);
    }),
    (error) => {
      assert.match(error.message, /^Sandbox setup is unconfirmed\./u);
      assert.match(
        error.message,
        /System changes may be partial\. Do not launch again or retry\./u,
      );
      assert.match(error.message, /^[\x20-\x7e]+$/u);
      assert.ok(error.message.includes("codant sandbox status --offline"));
      assert.ok(error.message.includes("\\u4fdd"));
      return true;
    },
  );
  assert.deepEqual(calls, ["status", "setup"]);
});

test("setup receipt alone cannot confirm initialization", async () => {
  let calls = 0;
  await assert.rejects(
    prepareSandbox("codant.exe", options, false, async (_, args) => {
      calls++;
      return args[1] === "setup" ? completed() : response(status("required"));
    }),
    /初始化结果未确认/u,
  );
  assert.equal(calls, 3);
});

async function versionReceiptFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "codant-version-receipt-"));
  const marker = path.join(root, "receipt.json");
  t.after(async () => {
    await unlink(marker).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rmdir(root);
  });
  return { root, marker, receipt: { identity: "a".repeat(64), dataRoot: root } };
}

test("sandbox version receipt is visible only after complete exclusive publication", async (t) => {
  const { root, marker, receipt } = await versionReceiptFixture(t);
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalLink = fs.link;
  let calls = 0;
  t.mock.method(fs, "link", async (candidate, destination) => {
    if (++calls === 1) {
      reached.resolve(candidate);
      await release.promise;
    }
    return originalLink(candidate, destination);
  });
  const first = publishSandboxVersionReceipt(marker, receipt);
  const candidate = await Promise.race([
    reached.promise,
    first.then(() => assert.fail("publication skipped the link boundary")),
  ]);
  try {
    assert.equal(await readSandboxVersionReceipt(marker, receipt), false);
    assert.equal(await fs.readFile(candidate, "utf8"), JSON.stringify(receipt));
    await publishSandboxVersionReceipt(marker, receipt);
    assert.equal(await readSandboxVersionReceipt(marker, receipt), true);
  } finally {
    release.resolve();
    await first;
  }
  assert.equal(calls, 2);
  assert.deepEqual(await fs.readdir(root), [path.basename(marker)]);
  assert.equal(await fs.readFile(marker, "utf8"), JSON.stringify(receipt));
});

test("sandbox version receipt preserves existing data and recognizes the legacy JSON", async (t) => {
  const { root, marker, receipt } = await versionReceiptFixture(t);
  const old = `{ "dataRoot": ${JSON.stringify(root)}, "identity": "${receipt.identity}" }\n`;
  await fs.writeFile(marker, old, { flag: "wx" });
  assert.equal(await readSandboxVersionReceipt(marker, receipt), true);
  await publishSandboxVersionReceipt(marker, receipt);
  assert.equal(await fs.readFile(marker, "utf8"), old);
  for (const [value, diagnostic] of [
    ["", /无法读取沙箱版本记录/u],
    ['{"identity":', /无法读取沙箱版本记录/u],
    [JSON.stringify({ ...receipt, identity: "b".repeat(64) }), /沙箱版本记录不匹配/u],
  ]) {
    await fs.writeFile(marker, value);
    await assert.rejects(readSandboxVersionReceipt(marker, receipt), diagnostic);
    await assert.rejects(publishSandboxVersionReceipt(marker, receipt), diagnostic);
    assert.equal(await fs.readFile(marker, "utf8"), value);
  }
  assert.deepEqual(await fs.readdir(root), [path.basename(marker)]);
});

test("sandbox version receipt stops when exclusive publication is unsupported", async (t) => {
  const { root, marker, receipt } = await versionReceiptFixture(t);
  t.mock.method(fs, "link", async () => {
    throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
  });
  await assert.rejects(
    publishSandboxVersionReceipt(marker, receipt, true),
    /Could not publish.*codant sandbox status --offline/u,
  );
  assert.equal(await readSandboxVersionReceipt(marker, receipt), false);
  assert.deepEqual(await fs.readdir(root), []);
});

test("manifest rejects traversal, duplicate Windows targets and missing payload", () => {
  const row = (path) => ({ path, bytes: 1, sha256: "0".repeat(64) });
  const files = [
    "payload/codant.exe",
    "payload/checker-runtime/runtime/node.exe",
    "start-codant.cjs",
    "Start-Codant.cmd",
  ].map(row);
  assert.doesNotThrow(() => validateManifest({ schema: 1, files }));
  for (const extra of [
    "../outside",
    "C:/outside",
    "a\\outside",
    "payload/CODANT.exe",
    "payload/CODANT.EXE/nested.txt",
    "a./file",
  ])
    assert.throws(() => validateManifest({ schema: 1, files: [...files, row(extra)] }));
  assert.throws(() => validateManifest({ schema: 1, files: files.slice(1) }));
});

test(
  "redirected portable startup rejects before creating user state",
  { skip: process.platform !== "win32" },
  async (t) => {
    const fixtureRoot = await mkdtemp(path.join(tmpdir(), "codant-portable-terminal-"));
    const packageDir = path.join(fixtureRoot, "package");
    const profileDir = path.join(fixtureRoot, "profile");
    await mkdir(packageDir);
    await mkdir(profileDir);
    const script = path.join(packageDir, "start-codant.cjs");
    await copyFile(path.join(__dirname, "start-codant.cjs"), script);
    t.after(async () => {
      await unlink(script);
      await rmdir(packageDir);
      await rmdir(profileDir);
      await rmdir(fixtureRoot);
    });
    const env = { ...process.env };
    for (const key of Object.keys(env))
      if (["TERM", "USERPROFILE", "CODANT_DATA_DIR"].includes(key.toUpperCase())) delete env[key];
    env.USERPROFILE = profileDir;
    env.CODANT_DATA_DIR = path.join(fixtureRoot, "data");
    for (const term of ["dumb", "xterm-256color"]) {
      env.term = term;
      const result = spawnSync(process.execPath, [script, path.join(fixtureRoot, "中文 工作区")], {
        cwd: fixtureRoot,
        env,
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /当前终端不支持交互启动/u);
      assert.equal(result.stdout, "");
    }
  },
);
