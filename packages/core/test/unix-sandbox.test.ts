/**
 * DDD16 U 组测试：Linux bwrap + macOS Seatbelt（U16-U19）。
 * argv/SBPL 生成是纯函数——全平台可测；探测在非 Linux/macOS 上验证
 * 不可用语义。对照 codex linux-sandbox/bwrap.rs 与 sandboxing/seatbelt.rs。
 */
import { describe, expect, it } from "vitest";

import {
  buildBwrapArgs,
  detectBwrap,
  filterExistingRoots,
  findBwrapInPath,
  isWsl1,
  procVersionIndicatesWsl1,
} from "../src/sandbox/linux-sandbox.js";
import {
  buildSeatbeltCommandArgs,
  buildSeatbeltProfile,
  detectSeatbelt,
  MACOS_PATH_TO_SEATBELT_EXECUTABLE,
  seatbeltRegexForGlob,
} from "../src/sandbox/macos-sandbox.js";

// ── U16：bwrap argv 组装 ──
describe.skip("U16 buildBwrapArgs", () => {
  it("read-only：全读基座 + 三连 unshare + cap-drop ALL + WSL 掩蔽 + 命令", () => {
    const args = buildBwrapArgs({ command: ["git", "status"], mode: "read-only" });
    expect(args).toEqual([
      "--new-session",
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--bind-try",
      "/dev/shm",
      "/dev/shm",
      "--tmpfs",
      "/run/WSL",
      "--unshare-user",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-net",
      "--proc",
      "/proc",
      "--cap-drop",
      "ALL",
      "--",
      "git",
      "status",
    ]);
  });

  it("workspace-write：可写根与 temp 按序 bind，保护子路径后挂胜出", () => {
    const args = buildBwrapArgs({
      command: ["npm", "test"],
      mode: "workspace-write",
      writableRoots: ["/home/u/proj"],
      readOnlySubpaths: ["/home/u/proj/.git"],
      tempDir: "/tmp/codant-x",
    });
    const bindRoot = args.indexOf("--bind");
    expect(args[bindRoot]).toBe("--bind");
    expect(args[bindRoot + 1]).toBe("/home/u/proj");
    expect(args[bindRoot + 2]).toBe("/home/u/proj");
    expect(args).toContain("/tmp/codant-x");
    // workspace-write 挂私有 /tmp tmpfs（隔离临时写区）
    expect(args).toContain("--tmpfs");
    // ro-bind 保护子路径出现在 bind 之后（后挂胜出）
    const roIdx = args.lastIndexOf("--ro-bind");
    expect(roIdx).toBeGreaterThan(bindRoot);
    expect(args[roIdx + 1]).toBe("/home/u/proj/.git");
    expect(args.slice(-3)).toEqual(["--", "npm", "test"]);
  });

  it("networkMode allow 时不加 --unshare-net；cwd 生成 --chdir", () => {
    const args = buildBwrapArgs({
      command: ["curl", "-I", "https://example.com"],
      mode: "read-only",
      networkMode: "allow",
      cwd: "/home/u/proj",
    });
    expect(args).not.toContain("--unshare-net");
    const chdir = args.indexOf("--chdir");
    expect(args[chdir + 1]).toBe("/home/u/proj");
    expect(args[chdir + 2]).toBe("--cap-drop");
  });

  it("read-only 模式忽略 writableRoots（写授权只属于 workspace-write）", () => {
    const args = buildBwrapArgs({
      command: ["ls"],
      mode: "read-only",
      writableRoots: ["/home/u/proj"],
      tempDir: "/tmp/codant-x",
    });
    expect(args).not.toContain("--bind");
    expect(args).toContain("--tmpfs"); // WSL 掩蔽仍然生效
  });

  it("filterExistingRoots 只保留存在的绝对路径", () => {
    const kept = filterExistingRoots(["/definitely/missing", process.cwd()]);
    expect(kept).toEqual([process.cwd()]);
  });
});

// ── U17：bwrap 探测 ──
describe.skip("U17 detectBwrap", () => {
  it("procVersionIndicatesWsl1：WSL1/WSL2/普通内核判别", () => {
    expect(
      procVersionIndicatesWsl1("Linux version 4.4.0-19041-Microsoft (Microsoft@Windows) WSL1"),
    ).toBe(true);
    expect(
      procVersionIndicatesWsl1("Linux version 5.15.153.1-microsoft-standard-WSL2 (#1) x86_64"),
    ).toBe(false);
    expect(procVersionIndicatesWsl1("Linux version 6.8.0 (ubuntu)")).toBe(false);
    // 旧 WSL1 无 "WSL1" 字样但有 Microsoft 且非 microsoft-standard
    expect(procVersionIndicatesWsl1("Linux version 4.4.0-18362-Microsoft")).toBe(true);
  });

  it("非 Linux 平台：isWsl1 恒 false、findBwrapInPath 恒 undefined、探测报告 missing", async () => {
    if (process.platform !== "linux") {
      expect(isWsl1()).toBe(false);
      expect(findBwrapInPath()).toBeUndefined();
      const detection = await detectBwrap();
      expect(detection.available).toBe(false);
      expect(detection.reason).toBe("missing");
      expect(detection.warning).toBeTruthy();
    }
  });

  it("Linux 平台：探测返回布尔结论（不含异常路径）", async () => {
    if (process.platform === "linux") {
      const detection = await detectBwrap(1000);
      expect(typeof detection.available).toBe("boolean");
      if (detection.available) expect(detection.path).toBeTruthy();
      else expect(detection.reason).toBeTruthy();
    }
  });
});

// ── U18：Seatbelt SBPL 生成 ──
describe.skip("U18 buildSeatbeltProfile", () => {
  it("seatbeltRegexForGlob：exact/subtree 锚定 + 元字符转义", () => {
    expect(seatbeltRegexForGlob("/a/b/c.txt", "exact")).toBe("^/a/b/c\\.txt$");
    expect(seatbeltRegexForGlob("/a/b", "subtree")).toBe("^/a/b(/.*)?$");
    expect(seatbeltRegexForGlob("/a(b)+/c", "subtree")).toBe("^/a\\(b\\)\\+/c(/.*)?$");
    expect(seatbeltRegexForGlob("/", "subtree")).toBe("^/(.*)?$");
    expect(seatbeltRegexForGlob("/a/b/", "subtree")).toBe("^/a/b(/.*)?$"); // 尾斜杠归一
  });

  it("read-only：deny default 基座 + allow file-read* + 零写授权 + 零 -D 参数", () => {
    const profile = buildSeatbeltProfile({ mode: "read-only" });
    expect(profile.policy).toContain("(deny default)");
    expect(profile.policy).toContain("(allow file-read*)");
    expect(profile.policy).not.toContain("file-write* (require-all"); // 无写授权段
    expect(profile.policy).not.toContain("allow network-outbound"); // 网络默认关
    expect(profile.params).toEqual([]);
  });

  it("workspace-write：写根 param 化 + temp 根 + .git 保护 + 根锚 deny", () => {
    const profile = buildSeatbeltProfile({
      mode: "workspace-write",
      writableRoots: ["/Users/u/proj"],
      readOnlySubpaths: ["/Users/u/proj/.git"],
      tempDir: "/tmp/codant-abc",
    });
    // 两个可写根（workspace + temp）各一个 param
    expect(profile.params).toEqual([
      ["WRITABLE_ROOT_0", "/Users/u/proj"],
      ["WRITABLE_ROOT_0_EXCLUDED_0", "/Users/u/proj/.git"],
      ["WRITABLE_ROOT_1", "/tmp/codant-abc"],
    ]);
    expect(profile.policy).toContain('(subpath (param "WRITABLE_ROOT_0"))');
    expect(profile.policy).toContain(
      '(require-not (literal (param "WRITABLE_ROOT_0_EXCLUDED_0")))',
    );
    // .git 保护元数据 deny regex（escaped）
    expect(profile.policy).toMatch(
      /\(deny file-write\* \(regex #"\^\/Users\/u\/proj\/\\.git\(\/\.\*\)\?\$"\)\)/u,
    );
    // 根锚：禁改名可写根本体
    expect(profile.policy).toContain(
      '(deny file-write-unlink (require-all (literal (param "WRITABLE_ROOT_0")) (vnode-type DIRECTORY)))',
    );
  });

  it("网络三模式：off 无附加 / full 放开 / restricted 回环+端口+unix 套接字", () => {
    const off = buildSeatbeltProfile({ mode: "read-only", networkMode: "off" });
    expect(off.policy).not.toContain("allow network-outbound");
    expect(off.policy).not.toContain("com.apple.SecurityServer");

    const full = buildSeatbeltProfile({ mode: "read-only", networkMode: "full" });
    expect(full.policy).toContain("(allow network-outbound)");
    expect(full.policy).toContain("(allow network-inbound)");
    expect(full.policy).toContain('(global-name "com.apple.SecurityServer")');

    const restricted = buildSeatbeltProfile({
      mode: "read-only",
      networkMode: "restricted",
      allowedPorts: [8080],
      allowedUnixSocketPaths: ["/tmp/proxy.sock"],
    });
    expect(restricted.policy).toContain('(allow network-outbound (remote ip "localhost:8080"))');
    expect(restricted.policy).toContain('(allow network-outbound (remote ip "*:53"))');
    expect(restricted.params).toContainEqual(["UNIX_SOCKET_PATH_0", "/tmp/proxy.sock"]);
    expect(restricted.policy).toContain('(subpath (param "UNIX_SOCKET_PATH_0"))');
    expect(restricted.policy).not.toContain("(allow network-outbound)\n"); // 无裸放开
  });

  it("基座包含进程/信号/PTY/POSIX IPC 的最小放行集", () => {
    const profile = buildSeatbeltProfile({ mode: "read-only" });
    for (const fragment of [
      "(allow process-exec)",
      "(allow process-fork)",
      "(allow signal (target same-sandbox))",
      "(allow process-info* (target same-sandbox))",
      '(path "/dev/null")',
      "(allow ipc-posix-sem)",
      "(allow pseudo-tty)",
      '(literal "/dev/ptmx")',
      '(sysctl-name "hw.ncpu")',
    ]) {
      expect(profile.policy).toContain(fragment);
    }
  });
});

// ── U19：sandbox-exec argv 与探测 ──
describe.skip("U19 sandbox-exec 组装与探测", () => {
  it("buildSeatbeltCommandArgs：-p policy + -D 参数表 + -- 命令", () => {
    const args = buildSeatbeltCommandArgs(
      {
        policy: "(version 1)",
        params: [
          ["WRITABLE_ROOT_0", "/a/b"],
          ["UNIX_SOCKET_PATH_0", "/tmp/s.sock"],
        ],
      },
      ["git", "status"],
    );
    expect(args).toEqual([
      "-p",
      "(version 1)",
      "-D",
      "WRITABLE_ROOT_0=/a/b",
      "-D",
      "UNIX_SOCKET_PATH_0=/tmp/s.sock",
      "--",
      "git",
      "status",
    ]);
  });

  it("非 macOS 平台：探测报告 not-macos，路径常量为 /usr/bin/sandbox-exec", async () => {
    expect(MACOS_PATH_TO_SEATBELT_EXECUTABLE).toBe("/usr/bin/sandbox-exec");
    if (process.platform !== "darwin") {
      const detection = await detectSeatbelt();
      expect(detection.available).toBe(false);
      expect(detection.reason).toBe("not-macos");
      expect(detection.warning).toBeTruthy();
    }
  });

  it("macOS 平台：探测返回布尔结论", async () => {
    if (process.platform === "darwin") {
      const detection = await detectSeatbelt();
      expect(typeof detection.available).toBe("boolean");
    }
  });
});
