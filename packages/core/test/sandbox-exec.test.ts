/**
 * DDD16 V 组测试：executeSandboxed + SandboxManager + WorkerAnt bash 路径（U20-U24）。
 * 平台 argv 纯函数全平台可测；win32 集成在本机真实执行（runner+restricted token）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  combineOutput,
  detectDenial,
  executeSandboxed,
  resolvePlatformArgv,
} from "../src/sandbox/execute.js";
import { SandboxManager } from "../src/sandbox/manager.js";
import { ExecPolicyManager } from "../src/sandbox/policy-manager.js";
import { executeBash } from "../src/ant/exec-tools.js";
import { checkBashCommandPolicy } from "../src/ant/worker.js";
import type { ApprovalDecision, ApprovalHandler } from "../src/ant/worker.js";
import { resolveWin32RunnerEntry } from "../src/sandbox/win32-runner.js";

const runnerReady = resolveWin32RunnerEntry() !== undefined;

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

// ── U20：平台 argv 解析与 denied 检出 ──
describe.skip("U20 resolvePlatformArgv / detectDenial", () => {
  it("win32：缺少默认网络隔离时不可用，不构建 runner argv", () => {
    const resolved = resolvePlatformArgv({
      command: "echo hi > out.txt",
      workspaceRoot: "D:\\ws",
      mode: "workspace-write",
      tempRoot: "C:\\t",
      platform: "win32",
    });
    expect(resolved).toMatchObject({
      kind: "unavailable",
      reason: "network-isolation-unavailable",
    });
  });

  it("linux：只读 bwrap argv + /bin/sh -c 包装（bwrap 路径注入）", () => {
    const resolved = resolvePlatformArgv({
      command: "make test",
      workspaceRoot: "/home/u/proj",
      mode: "read-only",
      tempRoot: "/tmp/codant-sandbox",
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
    });
    expect(resolved.kind).toBe("ready");
    if (resolved.kind !== "ready") return;
    expect(resolved.file).toBe("/usr/bin/bwrap");
    expect(resolved.args).not.toContain("--bind");
    expect(resolved.args).toContain("/home/u/proj");
    expect(resolved.args).toContain("--unshare-net");
    const dd = resolved.args.indexOf("--");
    expect(resolved.args.slice(dd + 1)).toEqual(["/bin/sh", "-c", "make test"]);
  });

  it("linux 无 bwrap → fail-closed bwrap-missing（win 宿主上路径搜索为空）", () => {
    if (process.platform === "linux") return;
    const resolved = resolvePlatformArgv({
      command: "ls",
      workspaceRoot: "/home/u/proj",
      mode: "read-only",
      tempRoot: "/tmp/codant-sandbox",
      platform: "linux",
    });
    expect(resolved.kind).toBe("unavailable");
    if (resolved.kind !== "unavailable") return;
    expect(resolved.reason).toBe("bwrap-missing");
    expect(resolved.detail).toContain("bubblewrap");
  });

  it("darwin 无 sandbox-exec → fail-closed（win/linux 宿主上不存在该路径）", () => {
    if (process.platform === "darwin") return;
    const resolved = resolvePlatformArgv({
      command: "ls",
      workspaceRoot: "/Users/u/proj",
      mode: "read-only",
      tempRoot: "/tmp/codant-sandbox",
      platform: "darwin",
    });
    expect(resolved.kind).toBe("unavailable");
    if (resolved.kind !== "unavailable") return;
    expect(resolved.reason).toBe("seatbelt-missing");
  });

  it("未知平台 → fail-closed unknown-platform", () => {
    const resolved = resolvePlatformArgv({
      command: "ls",
      workspaceRoot: "/x",
      mode: "read-only",
      tempRoot: "/t",
      platform: "freebsd",
    });
    expect(resolved).toEqual({
      kind: "unavailable",
      reason: "unknown-platform",
      detail: expect.stringContaining("freebsd"),
    });
  });

  it("detectDenial：EPERM/EACCES/Access denied 命中且仅非零退出", () => {
    expect(detectDenial(1, "Error: EPERM: operation not permitted")).toBe(true);
    expect(detectDenial(1, "Access is denied.")).toBe(true);
    expect(detectDenial(1, "node:internal/fs: EACCES")).toBe(true);
    expect(detectDenial(0, "EPERM")).toBe(false);
    expect(detectDenial(1, "command not found")).toBe(false);
  });

  it("combineOutput：stderr 段与截断标记", () => {
    expect(combineOutput("out", "err", 1024)).toBe("out\n[stderr]\nerr");
    const long = "x".repeat(2048);
    expect(combineOutput(long, "", 1024)).toContain("已截断至 1024 字节");
    expect(combineOutput("", "", 1024)).toBe("");
  });
});

// ── U24：SandboxManager（win32 真实集成） ──
describe.skip("U24 SandboxManager 真实执行", () => {
  it("规范化 workspace、创建 temp 根、fail-closed 边界（temp 根在 workspace 内即抛）", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mgr-ws-"));
    cleanup.push(ws);
    const manager = new SandboxManager({ workspaceRoot: ws });
    // realpathSync.native 规范化（8.3 短名展开）——SID 派生的锚
    expect(manager.workspaceRoot).toBe(realpathSync.native(ws));
    expect(existsSync(manager.tempRoot)).toBe(true);
    // temp 根在 workspace 内部 → 构造即抛
    const insideTempRoot = join(ws, "inner-temp");
    mkdirSync(insideTempRoot, { recursive: true });
    expect(() => new SandboxManager({ workspaceRoot: ws, tempRoot: insideTempRoot })).toThrow(
      /outside the workspace/u,
    );
    manager.dispose();
  });

  it("availability 缓存 + execute：echo 经受限 cmd 执行并捕获输出", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mgr-exec-"));
    cleanup.push(ws);
    const manager = new SandboxManager({ workspaceRoot: ws });
    const first = manager.availability();
    expect(manager.availability()).toBe(first); // 缓存同一对象
    expect(first.available).toBe(true);
    const result = await manager.execute("echo codant-manager-ok", { mode: "workspace-write" });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("codant-manager-ok");
    manager.dispose();
  }, 20_000);

  it("workspace-write：workspace 内写成功、外被拒且 denied 检出", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mgr-ww-"));
    const outside = mkdtempSync(join(tmpdir(), "codant-mgr-out-"));
    cleanup.push(ws, outside);
    const manager = new SandboxManager({ workspaceRoot: ws });
    const target = join(ws, "mgr.txt");
    const ok = await manager.execute(`echo granted> "${target}"`, { mode: "workspace-write" });
    expect(ok.isError).toBe(false);
    expect(readFileSync(target, "utf8").trim()).toBe("granted");

    const denyTarget = join(outside, "deny.txt");
    const denied = await manager.execute(`echo x> "${denyTarget}"`, { mode: "workspace-write" });
    expect(denied.isError).toBe(true);
    expect(denied.denied).toBe(true);
    expect(existsSync(denyTarget)).toBe(false);
    manager.dispose();
  }, 30_000);

  it("read-only：任何写被拒", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mgr-ro-"));
    cleanup.push(ws);
    const manager = new SandboxManager({ workspaceRoot: ws });
    const target = join(ws, "ro-deny.txt");
    const denied = await manager.execute(`echo x> "${target}"`, { mode: "read-only" });
    expect(denied.isError).toBe(true);
    expect(denied.denied).toBe(true);
    expect(existsSync(target)).toBe(false);
    manager.dispose();
  }, 20_000);

  it("超时：击杀并报告", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-mgr-to-"));
    cleanup.push(ws);
    const manager = new SandboxManager({ workspaceRoot: ws });
    const result = await manager.execute("ping -n 10 127.0.0.1 > nul", {
      mode: "workspace-write",
      timeoutMs: 1500,
    });
    expect(result.timedOut).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("超时");
    manager.dispose();
  }, 20_000);
});

// ── U21：executeBash 沙箱路由 ──
describe.skip("U21 executeBash 沙箱路由", () => {
  it("传入 sandbox 即走 L3（输出经 runner/cmd），denied 标注追加", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-bash-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "codant-bash-out-"));
    cleanup.push(ws, outside);
    const manager = new SandboxManager({ workspaceRoot: ws });
    const ok = await executeBash(JSON.stringify({ command: "echo codant-bash-ok" }), ws, {
      sandbox: manager,
    });
    expect(ok.isError ?? false).toBe(false);
    expect(ok.output).toContain("codant-bash-ok");

    const denied = await executeBash(
      JSON.stringify({ command: `echo x> "${join(outside, "f.txt")}"` }),
      ws,
      { sandbox: manager, sandboxMode: "workspace-write" },
    );
    expect(denied.isError).toBe(true);
    expect(denied.output).toContain("[沙箱]");
    manager.dispose();
  }, 30_000);
});

// ── U22/U23：L1 策略 + 审批升级（checkBashCommandPolicy） ──
describe.skip("U22 checkBashCommandPolicy：L1→审批门", () => {
  it("危险形态 forbidden：直接拒绝且不问审批（fixture=网络工具前缀，防御失效也零损失）", async () => {
    const handler = vi.fn(async () => "approved" as ApprovalDecision);
    const verdict = await checkBashCommandPolicy("curl https://example.com", {
      mode: "auto",
      policy: new ExecPolicyManager(),
      approvalHandler: handler as ApprovalHandler,
      sessionApproved: new Set<string>(),
    });
    expect(verdict).toContain("安全策略拒绝");
    expect(handler).not.toHaveBeenCalled();
  });

  it("未知命令 prompt：审批 denied/approved 分叉 + 会话内免重复问", async () => {
    let calls = 0;
    const handler: ApprovalHandler = async (request) => {
      calls += 1;
      expect(request.tool).toBe("bash");
      expect(request.path).toBe("some-unknown-tool --flag");
      return calls === 1 ? "denied" : "approved_for_session";
    };
    const sessionApproved = new Set<string>();
    const denied = await checkBashCommandPolicy("some-unknown-tool --flag", {
      mode: "auto",
      policy: new ExecPolicyManager(),
      approvalHandler: handler,
      sessionApproved,
    });
    expect(denied).toContain("用户拒绝");

    const approved = await checkBashCommandPolicy("some-unknown-tool --flag", {
      mode: "auto",
      policy: new ExecPolicyManager(),
      approvalHandler: handler,
      sessionApproved,
    });
    expect(approved).toBeUndefined();
    expect(calls).toBe(2);

    // 会话内已批准：第三次不再问
    await checkBashCommandPolicy("some-unknown-tool --flag", {
      mode: "auto",
      policy: new ExecPolicyManager(),
      approvalHandler: handler,
      sessionApproved,
    });
    expect(calls).toBe(2);
  });

  it("abort 决策抛出中止；full 模式安全命令直接放行", async () => {
    const aborter: ApprovalHandler = async () => "abort";
    await expect(
      checkBashCommandPolicy("some-unknown-tool", {
        mode: "auto",
        policy: new ExecPolicyManager(),
        approvalHandler: aborter,
        sessionApproved: new Set<string>(),
      }),
    ).rejects.toThrow(/中止/u);

    const noHandler = await checkBashCommandPolicy("git status", {
      mode: "full",
      policy: new ExecPolicyManager(),
      sessionApproved: new Set<string>(),
    });
    expect(noHandler).toBeUndefined();
  });
});

// ── U23：executeSandboxed 直连（win32 runner 端到端，含退出码镜像） ──
describe.skip("U23 executeSandboxed 端到端", () => {
  it("非零退出码透传 + 无沙箱可用路径 fail-closed", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-e2e-ws-"));
    cleanup.push(ws);
    const manager = new SandboxManager({ workspaceRoot: ws });
    const fail = await manager.execute("exit /b 42", { mode: "workspace-write" });
    expect(fail.exitCode).toBe(42);
    expect(fail.isError).toBe(true);

    // unknown-platform 注入 → fail-closed 文案
    const unavailable = await executeSandboxed({
      command: "ls",
      workspaceRoot: ws,
      mode: "read-only",
      tempRoot: manager.tempRoot,
      platform: "freebsd",
    });
    expect(unavailable.isError).toBe(true);
    expect(unavailable.unavailableReason).toBe("unknown-platform");
    expect(unavailable.output).toContain("fail-closed");
    manager.dispose();
  }, 20_000);
});
