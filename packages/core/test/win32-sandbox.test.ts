/**
 * DDD16 T 组测试：Windows restricted-token 沙箱（U09-U15）。
 * 对照 deepseek-harness sandbox-windows-acl 的行为契约。
 * 历史契约全部保持 skip；真实生产执行已迁至 DDD40 Rust broker。
 * 本入口永久拒绝原生/文件/子进程副作用，取消 skip 也不恢复旧 runner。
 * DDD40 的有限 RAM/原生证据不代表这里的 28 项已通过。
 */
import { mkdirSync, mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as abi from "../src/sandbox/win32-abi.js";
import {
  allocBytes,
  allocPtrSlot,
  decodePtr,
  decodeUint32At,
  decodeUint8At,
  encodePtr,
  encodeUint32,
  koffiFree,
  ptrAddress,
  sameSidAt,
  win32Ffi,
} from "../src/sandbox/win32-ffi.js";
import type { NativePtr, Win32Ffi } from "../src/sandbox/win32-ffi.js";
import {
  buildRestrictingSids,
  createRestrictedToken,
  findLogonSid,
  makeWellKnownSid,
} from "../src/sandbox/win32-token.js";
import { tempWriteSid, workspaceWriteSid } from "../src/sandbox/win32-sid.js";
import {
  buildExplicitAccess,
  grantWrite,
  hasExactGrant,
  lockFilePath,
  revokeWrite,
} from "../src/sandbox/win32-acl.js";
import {
  assertPrivateTempDisjoint,
  assertTempRootOutsideWorkspace,
} from "../src/sandbox/win32-boundary.js";
import { AclSandbox } from "../src/sandbox/win32-sandbox.js";
import {
  buildWin32RunnerArgv,
  parseRunnerArgs,
  requireDirectory,
  resolveWin32RunnerEntry,
  RUNNER_SIGNATURE,
} from "../src/sandbox/win32-runner.js";

const legacyIo = vi.hoisted(() => {
  const calls: string[] = [];
  const deny = (name: string): never => {
    calls.push(name);
    throw new Error(`Retired Windows test I/O denied: ${name}`);
  };
  return { calls, deny };
});
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: () => legacyIo.deny("native FFI") }));
vi.mock("node:fs", () => ({
  mkdirSync: () => legacyIo.deny("mkdir"),
  mkdtempSync: () => legacyIo.deny("mkdtemp"),
  existsSync: () => legacyIo.deny("exists"),
  readFileSync: () => legacyIo.deny("readFile"),
  statSync: () => legacyIo.deny("stat"),
  rmSync: () => legacyIo.deny("rm"),
  realpathSync: Object.assign(() => legacyIo.deny("realpath"), {
    native: () => legacyIo.deny("realpath.native"),
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: () => legacyIo.deny("spawn"),
  spawnSync: () => legacyIo.deny("spawnSync"),
  exec: () => legacyIo.deny("exec"),
  execFile: () => legacyIo.deny("execFile"),
  execFileSync: () => legacyIo.deny("execFileSync"),
  fork: () => legacyIo.deny("fork"),
}));
afterEach(() => {
  expect(legacyIo.calls.splice(0)).toEqual([]);
});

// ── U09：ABI 常量（x64 已验证值） ──
describe.skip("U09 win32-abi 常量", () => {
  it("GRANT_MASK = 0x110156 且排除 WRITE_DAC/WRITE_OWNER", () => {
    expect(abi.GRANT_MASK).toBe(0x110156);
    expect(abi.GRANT_MASK & abi.WRITE_DAC).toBe(0);
    expect(abi.GRANT_MASK & abi.WRITE_OWNER).toBe(0);
  });

  it("FILE_GENERIC_WRITE 用精确文件掩码而非 GENERIC 位", () => {
    expect(abi.FILE_GENERIC_WRITE).toBe(0x00120116);
    expect(abi.FILE_GENERIC_WRITE).not.toBe(0x40000000);
  });

  it("CreateRestrictedToken 三旗值", () => {
    expect(abi.DISABLE_MAX_PRIVILEGE).toBe(0x1);
    expect(abi.LUA_TOKEN).toBe(0x4);
    expect(abi.WRITE_RESTRICTED).toBe(0x8);
  });

  it("Token/结构体布局常量", () => {
    expect(abi.TOKEN_ADJUST_DEFAULT).toBe(0x0080);
    expect(
      abi.TOKEN_QUERY | abi.TOKEN_DUPLICATE | abi.TOKEN_ADJUST_DEFAULT | abi.TOKEN_ASSIGN_PRIMARY,
    ).toBe(0x008b);
    expect(abi.STARTUPINFOW_SIZE).toBe(104);
    expect(abi.PROCESS_INFORMATION_SIZE).toBe(24);
    expect(abi.SID_AND_ATTRIBUTES_SIZE).toBe(16);
    expect(abi.TOKEN_GROUPS_OFFSET).toBe(8);
    expect(abi.EXPLICIT_ACCESS_W_SIZE).toBe(48);
    expect(abi.WinWorldSid).toBe(1);
  });
});

// ── U10：token 层（win32 实 FFI + 桩注入） ──
describe.skip("U10 win32-token", () => {
  it("makeWellKnownSid(WinWorldSid) 产出 S-1-1-0", () => {
    const api = win32Ffi();
    const world = makeWellKnownSid(api, abi.WinWorldSid);
    expect(api.isValidSid(world)).toBe(1);
    // S-1-1-0：Revision=1, SubAuthorityCount=1, Authority=1(6字节大端), RID=0
    expect(decodeUint8At(world, 0)).toBe(1);
    expect(decodeUint8At(world, 1)).toBe(1);
    expect(decodeUint8At(world, 7)).toBe(1); // IdentifierAuthority 末字节
    expect(decodeUint32At(world, 8)).toBe(0);
    api.localFree(world);
  });

  it("createRestrictedToken：三旗连用 + 两模式的限制列表形态", () => {
    const api = win32Ffi();
    const dummy = allocBytes(8) as NativePtr;
    let flags = -1;
    let disableCount = -1;
    let privilegeCount = -1;
    let restrictCount = -1;
    let sidsLength = -1;
    const fake: Win32Ffi = Object.create(api);
    fake.createRestrictedToken = (
      _existing: NativePtr,
      fl: number,
      dc: number,
      _ds: null,
      pc: number,
      _pv: null,
      rc: number,
      sids: Buffer,
      slot: NativePtr,
    ): number => {
      flags = fl;
      disableCount = dc;
      privilegeCount = pc;
      restrictCount = rc;
      sidsLength = sids.length;
      encodePtr(slot, dummy);
      return 1;
    };
    const logon = allocBytes(28) as NativePtr;
    const world = allocBytes(28) as NativePtr;
    const write1 = allocBytes(28) as NativePtr;
    try {
      // read-only：[logon, world]
      const ro = createRestrictedToken(fake, dummy, logon, [], { world }, "read-only");
      expect(ptrAddress(ro)).toBe(ptrAddress(dummy)); // 槽位写回生效
      expect(flags).toBe(abi.DISABLE_MAX_PRIVILEGE | abi.LUA_TOKEN | abi.WRITE_RESTRICTED);
      expect(disableCount).toBe(0);
      expect(privilegeCount).toBe(0);
      expect(restrictCount).toBe(2);
      expect(sidsLength).toBe(2 * abi.SID_AND_ATTRIBUTES_SIZE);

      // workspace-write：[logon, world, write1]
      createRestrictedToken(fake, dummy, logon, [write1], { world }, "workspace-write");
      expect(flags).toBe(abi.DISABLE_MAX_PRIVILEGE | abi.LUA_TOKEN | abi.WRITE_RESTRICTED);
      expect(restrictCount).toBe(3);
      expect(sidsLength).toBe(3 * abi.SID_AND_ATTRIBUTES_SIZE);

      // workspace-write 空写 SID 列表 → 抛（fail-closed）
      expect(() =>
        createRestrictedToken(fake, dummy, logon, [], { world }, "workspace-write"),
      ).toThrow(/at least one write SID/u);
    } finally {
      for (const pointer of [dummy, logon, world, write1]) {
        api.localFree(pointer);
      }
    }
  });

  it("findLogonSid 从 TokenGroups 提取 SE_GROUP_LOGON_ID 组并复制", () => {
    const api = win32Ffi();
    // 造一个真实 SID 并解析出指针
    const sidSlot = allocPtrSlot();
    expect(api.convertStringSidToSidW("S-1-5-5-2143692381-1294182775", sidSlot)).toBe(1);
    const logonSid = decodePtr(sidSlot);
    expect(logonSid).not.toBeNull();

    // 桩 api：getTokenInformation 第一次报尺寸、第二次回填 Groups 缓冲
    const size = abi.TOKEN_GROUPS_OFFSET + abi.SID_AND_ATTRIBUTES_SIZE * 2;
    let call = 0;
    const fake: Win32Ffi = Object.create(api);
    fake.getTokenInformation = (
      _token: NativePtr,
      _cls: number,
      info: Buffer | null,
      _length: number,
      needed: NativePtr,
    ): number => {
      call += 1;
      encodeUint32(needed, size);
      if (call === 1 || info === null) return 0; // 预期的 ERROR_INSUFFICIENT_BUFFER 路径
      info.writeUInt32LE(2, 0); // GroupCount = 2
      // 组0：普通组（属性不带 LOGON_ID）
      info.writeBigUInt64LE(ptrAddress(logonSid as NativePtr), abi.TOKEN_GROUPS_OFFSET);
      info.writeUInt32LE(0x00000007, abi.TOKEN_GROUPS_OFFSET + 8);
      // 组1：登录 SID（属性 SE_GROUP_LOGON_ID，bit31）
      info.writeBigUInt64LE(
        ptrAddress(logonSid as NativePtr),
        abi.TOKEN_GROUPS_OFFSET + abi.SID_AND_ATTRIBUTES_SIZE,
      );
      info.writeUInt32LE(
        abi.SE_GROUP_LOGON_ID,
        abi.TOKEN_GROUPS_OFFSET + abi.SID_AND_ATTRIBUTES_SIZE + 8,
      );
      return 1;
    };
    const dummyToken = allocBytes(8);
    const copy = findLogonSid(fake, dummyToken);
    expect(sameSidAt(copy, 0, logonSid as NativePtr, 0)).toBe(true);
    // 复制品是独立内存
    expect(ptrAddress(copy)).not.toBe(ptrAddress(logonSid as NativePtr));
    api.localFree(copy);
    api.localFree(dummyToken);
    api.localFree(logonSid as NativePtr);
  });

  it("buildRestrictingSids 按 16 字节步长打包指针", () => {
    const a = allocBytes(28) as NativePtr;
    const b = allocBytes(28) as NativePtr;
    const packed = buildRestrictingSids([a, b]);
    expect(packed.length).toBe(32);
    expect(packed.readBigUInt64LE(0)).toBe(ptrAddress(a));
    expect(packed.readBigUInt64LE(16)).toBe(ptrAddress(b));
    expect(packed.readUInt32LE(8)).toBe(0); // Attributes 恒 0
    const api = win32Ffi();
    api.localFree(a);
    api.localFree(b);
  });
});

// ── U11：SID 派生（纯逻辑，全平台） ──
describe.skip("U11 workspace/temp SID 派生", () => {
  it("格式 S-1-4-x-y 且子授权为 30-bit 正整数", () => {
    const sid = workspaceWriteSid("D:\\work\\project");
    expect(sid).toMatch(/^S-1-4-\d+-\d+$/u);
    const parts = sid.split("-").slice(4).map(Number);
    for (const part of parts) {
      expect(part).toBeGreaterThan(0);
      expect(part).toBeLessThan(2 ** 30);
    }
  });

  it("确定性：同路径同 SID，异路径异 SID", () => {
    expect(workspaceWriteSid("D:\\a")).toBe(workspaceWriteSid("D:\\a"));
    expect(workspaceWriteSid("D:\\a")).not.toBe(workspaceWriteSid("D:\\b"));
  });

  it("temp SID 带第三子授权 1 做域分离，与 workspace SID 互异", () => {
    const temp = tempWriteSid("C:\\Users\\t\\AppData\\Local\\Temp\\codant-x");
    expect(temp).toMatch(/^S-1-4-\d+-\d+-1$/u);
    expect(temp).not.toBe(workspaceWriteSid("C:\\Users\\t\\AppData\\Local\\Temp\\codant-x"));
  });

  it("temp 前缀域分离：不同前缀不同摘要", () => {
    expect(tempWriteSid("D:\\x")).not.toBe(tempWriteSid("D:\\y"));
  });
});

// ── U12：ACL 编辑（win32 集成） ──
describe.skip("U12 win32-acl", () => {
  it("buildExplicitAccess 的 48 字节布局", () => {
    const api = win32Ffi();
    const fakeSid = allocBytes(28);
    const entry = buildExplicitAccess(fakeSid, abi.GRANT_ACCESS, abi.GRANT_MASK);
    expect(entry.length).toBe(48);
    expect(entry.readUInt32LE(0)).toBe(abi.GRANT_MASK); // grfAccessPermissions
    expect(entry.readUInt32LE(4)).toBe(abi.GRANT_ACCESS); // grfAccessMode
    expect(entry.readUInt32LE(8)).toBe(abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT); // OI|CI
    expect(entry.readUInt32LE(24)).toBe(abi.NO_MULTIPLE_TRUSTEE);
    expect(entry.readUInt32LE(28)).toBe(abi.TRUSTEE_IS_SID);
    expect(entry.readUInt32LE(32)).toBe(abi.TRUSTEE_IS_UNKNOWN);
    expect(entry.readBigUInt64LE(40)).toBe(ptrAddress(fakeSid)); // ptstrName
    api.localFree(fakeSid);
  });

  it("lockFilePath：temp 根下按小写路径散列，大小写拼写收敛同锁", () => {
    const api = win32Ffi();
    const lock = lockFilePath(api, "D:\\Work\\Project");
    expect(lock).toContain("codant-acl-locks");
    expect(lock).toMatch(/[0-9a-f]{16}\.lock$/u);
    expect(lockFilePath(api, "d:\\work\\project")).toBe(lock);
    expect(lockFilePath(api, "D:\\Work\\Other")).not.toBe(lock);
  });

  it("grantWrite 幂等（精确 ACE 跳过）+ revokeWrite 回收（真实 DACL）", () => {
    const api = win32Ffi();
    const dir = mkdtempSync(join(tmpdir(), "codant-acl-test-"));

    const sidSlot = allocPtrSlot();
    let sid: NativePtr | null = null;
    try {
      encodePtr(sidSlot, 0n as NativePtr);
      expect(api.convertStringSidToSidW("S-1-4-123456-789012", sidSlot)).toBe(1);
      sid = decodePtr(sidSlot);
      expect(sid).not.toBeNull();

      const readHasExactGrant = (): boolean => {
        const slots: NativePtr[] = [];
        let descriptor: NativePtr | null = null;
        try {
          const slot = (): NativePtr => {
            const pointer = allocPtrSlot();
            slots.push(pointer);
            encodePtr(pointer, 0n as NativePtr);
            return pointer;
          };
          const owner = slot(),
            group = slot(),
            daclSlot = slot(),
            sacl = slot(),
            desc = slot();
          const rc = api.getNamedSecurityInfoW(
            dir,
            abi.SE_FILE_OBJECT,
            abi.DACL_SECURITY_INFORMATION,
            owner,
            group,
            daclSlot,
            sacl,
            desc,
          );
          descriptor = decodePtr(desc);
          expect(rc).toBe(abi.ERROR_SUCCESS);
          // The DACL points into descriptor: finish the assertion's read before freeing it.
          return hasExactGrant(decodePtr(daclSlot) as NativePtr, sid as NativePtr);
        } finally {
          try {
            if (descriptor !== null) api.localFree(descriptor);
          } finally {
            for (const pointer of slots) koffiFree(pointer);
          }
        }
      };

      grantWrite(api, dir, sid as NativePtr);
      expect(readHasExactGrant()).toBe(true);
      // 幂等：再次授予（命中精确 ACE 跳过路径）不抛不错
      expect(() => grantWrite(api, dir, sid as NativePtr)).not.toThrow();
      expect(readHasExactGrant()).toBe(true);
      // 回收后精确授予消失
      expect(revokeWrite(api, dir, sid as NativePtr)).toBe(true);
      expect(readHasExactGrant()).toBe(false);
    } finally {
      try {
        if (sid !== null) api.localFree(sid);
      } finally {
        koffiFree(sidSlot);
      }
    }
  });
});

// ── U13：边界检查（真实目录，全平台） ──
describe.skip("U13 path-boundary", () => {
  it("temp 根在 workspace 内部被拒绝", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-bd-ws-"));
    const sub = join(ws, "sub");
    mkdirSync(sub, { recursive: true });

    expect(() => assertTempRootOutsideWorkspace(ws, sub)).toThrow(/outside the workspace/u);
    expect(() => assertTempRootOutsideWorkspace(ws, ws)).toThrow(/outside the workspace/u);
  });

  it("temp 根在 workspace 外部通过", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-bd-ws-"));
    const temp = mkdtempSync(join(tmpdir(), "codant-bd-t-"));

    expect(() => assertTempRootOutsideWorkspace(ws, temp)).not.toThrow();
  });

  it("私有 temp 与可写目录任一方向重叠都被拒绝", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-bd-ws-"));
    const inside = mkdtempSync(join(ws, "sub-"));

    expect(() => assertPrivateTempDisjoint([ws], inside)).toThrow(/disjoint/u);
    expect(() => assertPrivateTempDisjoint([inside], ws)).toThrow(/disjoint/u);
    const outside = mkdtempSync(join(tmpdir(), "codant-bd-o-"));

    expect(() => assertPrivateTempDisjoint([ws], outside)).not.toThrow();
  });
});

// ── U14：AclSandbox 端到端（真实受限 Token 进程） ──
describe.skip("U14 AclSandbox 受限执行（真实集成）", () => {
  it("构造校验：模式与 SID/温度目录的组合约束", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-sb-ws-"));
    const temp = mkdtempSync(join(tmpdir(), "codant-sb-t-"));

    // read-only 不接受写 SID
    expect(
      () => new AclSandbox({ writableDirs: [], mode: "read-only", writeSid: "S-1-4-1-2" }),
    ).toThrow(/read-only/u);
    // read-only 不接受 temp 目录
    expect(() => new AclSandbox({ writableDirs: [], mode: "read-only", tempDir: temp })).toThrow(
      /read-only/u,
    );
    // workspace-write 必须有写 SID
    expect(
      () => new AclSandbox({ writableDirs: [ws], mode: "workspace-write", tempDir: null }),
    ).toThrow(/write SID/u);
    // workspace-write 必须显式 temp 或 null
    expect(
      () => new AclSandbox({ writableDirs: [ws], mode: "workspace-write", writeSid: "S-1-4-1-2" }),
    ).toThrow(/temp/u);
    // workspace 与 temp SID 必须互异
    expect(
      () =>
        new AclSandbox({
          writableDirs: [ws],
          mode: "workspace-write",
          tempDir: temp,
          writeSid: "S-1-4-1-2",
          tempWriteSid: "S-1-4-1-2",
        }),
    ).toThrow(/distinct/u);
    // 可写目录必须存在
    expect(() => new AclSandbox({ writableDirs: [join(ws, "nope")], mode: "read-only" })).toThrow(
      /does not exist/u,
    );
  });

  it("read-only：子进程可执行可读，但任何写都被拒", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-ro-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "codant-ro-out-"));

    const sandbox = new AclSandbox({ writableDirs: [], mode: "read-only" });
    sandbox.init();
    try {
      // 执行与 stdout 捕获正常
      const ok = sandbox.spawn({
        command: process.execPath,
        args: ["-e", "process.stdout.write('codant-ok')"],
      });
      const okResult = await ok.wait();
      expect(okResult.exitCode).toBe(0);
      expect(okResult.stdout.toString("utf8")).toBe("codant-ok");

      // workspace 内写被拒（EACCES → node 抛异常退出 1）
      const target = join(ws, "deny.txt");
      const denied = sandbox.spawn({
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1],'x')", "--", target],
      });
      const deniedResult = await denied.wait();
      expect(deniedResult.exitCode).not.toBe(0);
      expect(existsSync(target)).toBe(false);

      // workspace 外写同样被拒
      const outsideTarget = join(outside, "deny.txt");
      const denied2 = sandbox.spawn({
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1],'x')", "--", outsideTarget],
      });
      const denied2Result = await denied2.wait();
      expect(denied2Result.exitCode).not.toBe(0);
      expect(existsSync(outsideTarget)).toBe(false);
    } finally {
      sandbox.dispose();
    }
  });

  it("workspace-write：workspace 内可写、外被拒、temp 可写、退出码镜像", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-ww-ws-"));
    const temp = mkdtempSync(join(tmpdir(), "codant-ww-t-"));
    const outside = mkdtempSync(join(tmpdir(), "codant-ww-out-"));

    const sandbox = new AclSandbox({
      writableDirs: [ws],
      tempDir: temp,
      mode: "workspace-write",
      writeSid: workspaceWriteSid(ws),
      tempWriteSid: tempWriteSid(temp),
    });
    sandbox.init();
    try {
      expect(sandbox.tempDir).toBe(temp);
      // workspace 内写成功
      const insideTarget = join(ws, "allow.txt");
      const allowed = sandbox.spawn({
        command: process.execPath,
        args: [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1],'granted')",
          "--",
          insideTarget,
        ],
      });
      const allowedResult = await allowed.wait();
      expect(allowedResult.exitCode).toBe(0);
      expect(readFileSync(insideTarget, "utf8")).toBe("granted");

      // temp 目录内写成功
      const tempTarget = join(temp, "allow.txt");
      const tempWrite = sandbox.spawn({
        command: process.execPath,
        args: [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1],'temp-ok')",
          "--",
          tempTarget,
        ],
      });
      expect((await tempWrite.wait()).exitCode).toBe(0);
      expect(readFileSync(tempTarget, "utf8")).toBe("temp-ok");

      // 授予清单之外的写被拒
      const outsideTarget = join(outside, "deny.txt");
      const denied = sandbox.spawn({
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1],'x')", "--", outsideTarget],
      });
      const deniedResult = await denied.wait();
      expect(deniedResult.exitCode).not.toBe(0);
      expect(existsSync(outsideTarget)).toBe(false);

      // 退出码镜像（非零码透传）
      const mirror = sandbox.spawn({ command: process.execPath, args: ["-e", "process.exit(42)"] });
      expect((await mirror.wait()).exitCode).toBe(42);
    } finally {
      sandbox.dispose();
    }
    // dispose 后 temp ACE 已回收：再次授予/回收是幂等无害的（此处仅验证 dispose 不抛）
  });

  it("init 失败清理：temp 与可写目录重叠时抛出且不留授予", () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-f-ws-"));
    const insideTemp = mkdtempSync(join(ws, "sub-"));

    const sandbox = new AclSandbox({
      writableDirs: [ws],
      tempDir: insideTemp,
      mode: "workspace-write",
      writeSid: workspaceWriteSid(ws),
      tempWriteSid: tempWriteSid(insideTemp),
    });
    expect(() => sandbox.init()).toThrow(/disjoint/u);
    // dispose 在未完成 init 时是 no-op
    sandbox.dispose();
  });
});

// ── U15：runner（argv 契约 + 端到端进程） ──
describe.skip("U15 win32-runner", () => {
  it("parseRunnerArgs：完整解析与未知参数拒绝", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const parsed = parseRunnerArgs([
        "--workspace",
        "D:\\ws",
        "--temp",
        "C:\\t",
        "--mode",
        "workspace-write",
        "--write-sid",
        "S-1-4-1-2",
        "--temp-write-sid",
        "S-1-4-3-4-1",
        "--",
        "node",
        "-e",
        "0",
      ]);
      expect(parsed.workspace).toBe("D:\\ws");
      expect(parsed.mode).toBe("workspace-write");
      expect(parsed.writeSid).toBe("S-1-4-1-2");
      expect(parsed.tempWriteSid).toBe("S-1-4-3-4-1");
      expect(parsed.command).toBe("node");
      expect(parsed.args).toEqual(["-e", "0"]);

      expect(() =>
        parseRunnerArgs([
          "--workspace",
          "D:\\ws",
          "--temp",
          "C:\\t",
          "--mode",
          "read-only",
          "--bogus",
          "x",
          "--",
          "c",
        ]),
      ).toThrow();
      expect(() => parseRunnerArgs(["--temp", "C:\\t", "--mode", "read-only", "--", "c"])).toThrow(
        /--workspace/u,
      );
      expect(() =>
        parseRunnerArgs(["--workspace", "D:\\ws", "--temp", "C:\\t", "--", "c"]),
      ).toThrow(/mode/u);
      expect(() =>
        parseRunnerArgs(["--workspace", "D:\\ws", "--temp", "C:\\t", "--mode", "read-only"]),
      ).toThrow(/command/u);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("buildWin32RunnerArgv：接缝与独立两种形态的稳定顺序", () => {
    const seam = buildWin32RunnerArgv({
      runnerEntry: "D:\\dist\\win32-runner-entry.js",
      workspace: "D:\\ws",
      tempRoot: "C:\\t",
      mode: "workspace-write",
      writeSid: "S-1-4-1-2",
      tempWriteSid: "S-1-4-3-4-1",
      command: "node",
      args: ["-e", "0"],
    });
    expect(seam).toEqual([
      "D:\\dist\\win32-runner-entry.js",
      "--workspace",
      "D:\\ws",
      "--temp",
      "C:\\t",
      "--mode",
      "workspace-write",
      "--write-sid",
      "S-1-4-1-2",
      "--temp-write-sid",
      "S-1-4-3-4-1",
      "--",
      "node",
      "-e",
      "0",
    ]);
    const standalone = buildWin32RunnerArgv({
      runnerEntry: "r",
      workspace: "w",
      tempRoot: "t",
      mode: "read-only",
      command: "cmd",
      args: ["/c"],
    });
    expect(standalone).toEqual([
      "r",
      "--workspace",
      "w",
      "--temp",
      "t",
      "--mode",
      "read-only",
      "--",
      "cmd",
      "/c",
    ]);
  });

  it("requireDirectory 对缺失目录抛出", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(() => requireDirectory("--workspace", "Z:\\definitely\\missing")).toThrow(
        /existing directory/u,
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe.skip("端到端（编译产物 runner 入口）", () => {
    function spawnRunner(
      _argv: readonly string[],
    ): Promise<{ code: number | null; stdout: string; stderr: string }> {
      // No child or pending Promise exists on failure; the retired launcher cannot be resumed.
      void _argv;
      return legacyIo.deny("legacy runner spawn");
    }

    it("workspace-write：TMP/TEMP 重写为私有 temp + 子进程退出码镜像", async () => {
      const entry = resolveWin32RunnerEntry() as string;
      const ws = mkdtempSync(join(tmpdir(), "codant-run-ws-"));
      const tempRoot = mkdtempSync(join(tmpdir(), "codant-run-t-"));

      const argv = buildWin32RunnerArgv({
        runnerEntry: entry,
        workspace: ws,
        tempRoot,
        mode: "workspace-write",
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.env.TMP||'')"],
      });
      const result = await spawnRunner(argv);
      expect(result.code).toBe(0);
      expect(result.stdout.toLowerCase()).toContain("codant-run-t-"); // 私有 temp 在根之下
      expect(result.stdout.toLowerCase()).toContain("codant-");

      // workspace 内写成功
      const target = join(ws, "runner.txt");
      const writeArgv = buildWin32RunnerArgv({
        runnerEntry: entry,
        workspace: ws,
        tempRoot,
        mode: "workspace-write",
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1],'r')", "--", target],
      });
      const writeResult = await spawnRunner(writeArgv);
      expect(writeResult.code).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("r");
    }, 30_000);

    it("read-only：写被拒且错误可见", async () => {
      const entry = resolveWin32RunnerEntry() as string;
      const ws = mkdtempSync(join(tmpdir(), "codant-run-ro-"));
      const tempRoot = mkdtempSync(join(tmpdir(), "codant-run-rot-"));

      const target = join(ws, "deny.txt");
      const argv = buildWin32RunnerArgv({
        runnerEntry: entry,
        workspace: ws,
        tempRoot,
        mode: "read-only",
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1],'x')", "--", target],
      });
      const result = await spawnRunner(argv);
      expect(result.code).not.toBe(0);
      expect(existsSync(target)).toBe(false);
    }, 30_000);

    it("失败契约：坏 argv → 127 + codant-sandbox-run 签名", async () => {
      const entry = resolveWin32RunnerEntry() as string;
      const result = await spawnRunner([
        entry,
        "--workspace",
        "Z:\\missing",
        "--temp",
        "Z:\\missing",
        "--mode",
        "read-only",
        "--",
        "cmd",
      ]);
      expect(result.code).toBe(127);
      expect(result.stderr).toContain(RUNNER_SIGNATURE);
    }, 30_000);
  });
});
