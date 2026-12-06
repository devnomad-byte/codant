/**
 * Windows ACL 写受限沙箱（DDD16 T7）：deepseek-harness
 * sandbox-windows-acl/index.ts 复刻。
 * WRITE_RESTRICTED Token + 限制 SID 含互异的 workspace/temp 写 SID，
 * 沙箱把这些 SID 加进其所属目录的 DACL——交集检查恰好允许在任一
 * capability 有 Write ACE 的位置写，别处（就这些 SID 而言）一律拒绝。
 *
 * 已知边界（受限 Token 固有，非移植缺陷）：
 *  - 只限制写；读、网络、进程可见性不受限（WRITE_RESTRICTED 只交写访问）；
 *  - 控制台隔离不可用——子进程共享宿主控制台（CREATE_NO_WINDOW/
 *    CREATE_NEW_CONSOLE 子进程在限制下死于 STATUS_DLL_INIT_FAILED）；
 *  - 私有 temp 目录与每个可写目录须为调用方所有（所有者隐式 WRITE_DAC）；
 *  - 授予是对真实目录的常驻 ACE 变更。WORKSPACE 授予刻意永不回收——
 *    ACE 就是跨会话复用缓存（回收会迫使下一会话整树重传播）。TEMP
 *    授予可回收：dispose() 移除它们，常驻可继承 ACE 不超出其会话的
 *    temp 目录生命周期。环境 temp 根永不隐式授予。
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { grantWrite, revokeWrite } from "./win32-acl.js";
import {
  allocPtrSlot,
  decodePtr,
  isNullPtr,
  throwLastError,
  win32Ffi,
  Win32Error,
} from "./win32-ffi.js";
import type { NativePtr, Win32Ffi } from "./win32-ffi.js";
import { assertPrivateTempDisjoint } from "./win32-boundary.js";
import {
  drainPipe,
  spawnInheritedJobProcess,
  spawnPipedProcess,
  waitForProcessExit,
} from "./win32-proc.js";
import type { SpawnedJobProcess, SpawnedPipedProcess } from "./win32-proc.js";
import {
  createRestrictedToken,
  findLogonSid,
  makeWellKnownSid,
  openCurrentProcessToken,
  setTokenDefaultDaclGrant,
} from "./win32-token.js";
import * as abi from "./win32-abi.js";

/** 构造选项：workspace/temp 允许清单与互异的 SID 身份。 */
export interface AclSandboxOptions {
  /** 受限子进程可写入的目录（须存在且为调用方所有）。 */
  writableDirs: readonly string[];
  /**
   * 已存在的私有 temp 目录。workspace-write 必须显式传入或传 null 禁用
   * temp 写；环境 temp 根绝不是隐式授予。read-only 只接受 null/undefined。
   */
  tempDir?: string | null;
  /**
   * workspace-write 允许清单的写 SID：workspace-write 必填，read-only
   * 必须缺席。调用方经 workspaceWriteSid 从 workspace 派生——身份按
   * workspace 而非按实例，workspace 根 ACE 存活于一切实例之外，
   * 后续供给命中精确 ACE 跳过。
   */
  writeSid?: string;
  /** 私有 temp 目录的写 SID。workspace-write 授予 temp 目录时必填，其余缺席。 */
  tempWriteSid?: string;
  /** 文件生效模式——选受限 Token 的限制 SID 列表，必须与授予形态匹配。 */
  mode: "read-only" | "workspace-write";
  /**
   * 本实例是否持有其 DACL 授予（默认 true）。false = 调用方已物化
   * ACE（沙箱接缝的 workspace/temp capability 生命周期）：
   * init()/dispose() 完全跳过授予/回收。
   */
  manageDacls?: boolean;
}

/** 单次生成选项：程序、argv/cwd、stdio 形态。 */
export interface AclSandboxSpawnOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  /**
   * 原生命令行覆盖（shell 包装）：cmd.exe 不解析 MSVCRT \" 转义，
   * shell 命令必须原样内联，不经 quoteArg。
   */
  commandLine?: string;
  /**
   * 'pipe'（默认）：匿名管道捕获 stdout/stderr。'inherit'：子进程直接
   * 继承调用方 stdio（runner 用法——字节直通），总裹 kill-on-close
   * Job 使子进程随调用方死亡；结果中 stdout/stderr 为空。
   */
  stdio?: "pipe" | "inherit";
}

/** 已收敛的受限子进程：捕获的 stdio 与退出码。 */
export interface AclSandboxChildResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

/** 运行中的受限子进程：pid 与收敛 Promise。 */
export interface AclSandboxChild {
  pid: number;
  wait(): Promise<AclSandboxChildResult>;
  /** 终止（超时/中断路径）：杀 Job 内全部进程。 */
  kill(): void;
}

/** 尽力释放一个可选 SID，保留失败供兄弟清理聚合。 */
function freeSidBestEffort(
  api: Win32Ffi,
  sidPtr: NativePtr | undefined,
  label: string,
  failures: unknown[],
): void {
  if (sidPtr === undefined) return;
  try {
    const freed = api.localFree(sidPtr);
    if (!isNullPtr(freed)) throwLastError(api, "LocalFree", label);
  } catch (error) {
    failures.push(error);
  }
}

/**
 * 一个写受限沙箱实例：Token + 写 SID 授予 + 生成。
 * init() fail-closed——任何 Win32 失败回收可回收（temp）授予并抛出；
 * dispose() 回收 temp 授予、保留常驻 workspace ACE（跨实例复用缓存）、
 * 释放全部分配并报告每个清理失败。manageDacls: false 时调用方持有
 * 授予：init() 不施加、dispose() 不回收。
 */
export class AclSandbox {
  readonly writableDirs: string[];
  readonly writeSid: string | undefined;
  readonly tempWriteSid: string | undefined;
  readonly mode: "read-only" | "workspace-write";
  readonly #tempDirOption: string | null | undefined;
  readonly #manageDacls: boolean;
  #tempDirResolved: string | null | undefined;
  #api: Win32Ffi | undefined;
  #token: NativePtr | undefined;
  #writeSidPtr: NativePtr | undefined;
  #tempWriteSidPtr: NativePtr | undefined;
  /** init() 造的 well-known/登录 SID 分配；dispose() 与写 SID 一并释放。 */
  #sidAllocations: NativePtr[] = [];
  #grantedPaths: Array<{ path: string; sidPtr: NativePtr }> = [];

  constructor(options: AclSandboxOptions) {
    this.mode = options.mode;
    this.#manageDacls = options.manageDacls ?? true;
    this.writableDirs = options.writableDirs.map((directory) => {
      const absolute = resolve(directory);
      if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
        throw new Error(
          `AclSandbox writable dir does not exist or is not a directory: ${absolute}`,
        );
      }
      return absolute;
    });
    this.#tempDirOption = options.tempDir;
    this.writeSid = options.writeSid;
    this.tempWriteSid = options.tempWriteSid;
    if (this.mode === "workspace-write" && this.writeSid === undefined) {
      throw new Error(
        "AclSandbox workspace-write requires a write SID — derive it from the workspace via workspaceWriteSid()",
      );
    }
    if (this.mode === "workspace-write" && this.#tempDirOption === undefined) {
      throw new Error(
        "AclSandbox workspace-write requires an explicit private temp directory or null",
      );
    }
    if (
      this.mode === "read-only" &&
      this.#tempDirOption !== undefined &&
      this.#tempDirOption !== null
    ) {
      throw new Error("AclSandbox read-only does not accept a temp directory");
    }
    if (
      this.mode === "read-only" &&
      (this.writeSid !== undefined || this.tempWriteSid !== undefined)
    ) {
      throw new Error("AclSandbox read-only does not accept write SIDs");
    }
    if (
      this.mode === "workspace-write" &&
      this.#tempDirOption !== null &&
      this.tempWriteSid === undefined
    ) {
      throw new Error(
        "AclSandbox workspace-write with temp requires a temp write SID — derive it via tempWriteSid()",
      );
    }
    if (this.#tempDirOption === null && this.tempWriteSid !== undefined) {
      throw new Error("AclSandbox temp write SID requires a temp directory");
    }
    if (this.writeSid !== undefined && this.tempWriteSid === this.writeSid) {
      throw new Error("AclSandbox workspace and temp write SIDs must be distinct");
    }
  }

  /** 已解析的 temp 目录（init 后可用；temp 授予禁用时 null）。 */
  get tempDir(): string | null | undefined {
    return this.#tempDirResolved;
  }

  /** 造受限 Token 并施加 capability SID 授予。每实例一次。 */
  init(): void {
    if (this.#api !== undefined) throw new Error("AclSandbox is already initialized");
    const api = win32Ffi();
    const currentToken = openCurrentProcessToken(api);
    let currentTokenOpen = true;
    let restrictedToken: NativePtr | undefined;
    try {
      const parseSid = (sid: string): NativePtr => {
        const sidSlot = allocPtrSlot();
        if (api.convertStringSidToSidW(sid, sidSlot) === 0) {
          throwLastError(api, "ConvertStringSidToSidW", sid);
        }
        const parsedSid = decodePtr(sidSlot);
        if (parsedSid === null)
          throw new Win32Error("ConvertStringSidToSidW", api.getLastError(), sid);
        return parsedSid;
      };
      this.#writeSidPtr = this.writeSid === undefined ? undefined : parseSid(this.writeSid);
      this.#tempWriteSidPtr =
        this.tempWriteSid === undefined ? undefined : parseSid(this.tempWriteSid);

      const tempDir =
        this.mode === "read-only" || this.#tempDirOption === null ? null : this.#tempDirOption;
      if (tempDir === undefined) {
        throw new Error("AclSandbox workspace-write temp directory was not resolved");
      }
      if (tempDir !== null) {
        if (!existsSync(tempDir) || !statSync(tempDir).isDirectory()) {
          throw new Error(`AclSandbox temp dir does not exist or is not a directory: ${tempDir}`);
        }
        assertPrivateTempDisjoint(this.writableDirs, tempDir);
      }
      this.#tempDirResolved = tempDir;

      // manageDacls: false —— 调用方（沙箱接缝的授予层）已物化 ACE；
      // 本实例既不施加也不移除。本实例持有 DACL 时，writableDir ACE
      // 是常驻的（按 workspace 复用缓存——dispose() 永不回收，否则下一
      // 次供给会整树重传播），temp ACE 可回收（dispose() 在私有目录删除
      // 前移除；环境 temp 根永不授予）。
      if (this.#manageDacls) {
        if (this.#writeSidPtr !== undefined) {
          for (const path of this.writableDirs) {
            grantWrite(api, path, this.#writeSidPtr);
          }
          if (tempDir !== null && this.#tempWriteSidPtr !== undefined) {
            // 先记录后授予：grantWrite 可能在成功应用后抛出（LocalFree
            // 失败），fail-closed 的 catch 仍须回收该路径（回收未授予的
            // 路径是无害合并）。
            this.#grantedPaths.push({ path: tempDir, sidPtr: this.#tempWriteSidPtr });
            grantWrite(api, tempDir, this.#tempWriteSidPtr);
          }
        }
      }
      const logonSid = findLogonSid(api, currentToken);
      this.#sidAllocations.push(logonSid);
      const worldSid = makeWellKnownSid(api, abi.WinWorldSid);
      this.#sidAllocations.push(worldSid);
      const writeSids = [this.#writeSidPtr, this.#tempWriteSidPtr].filter(
        (sid): sid is NativePtr => sid !== undefined,
      );
      restrictedToken = createRestrictedToken(
        api,
        currentToken,
        logonSid,
        writeSids,
        { world: worldSid },
        this.mode,
      );
      this.#token = restrictedToken;
      // 受限 Token 的默认 DACL 仍只点名用户的环境 SID——没有任何限制
      // SID。受限进程新建的每个对象（匿名 stdio 管道、同步对象）取该
      // 默认 DACL，写 pass-2 检查会拒绝管道创建（ERROR_ACCESS_DENIED；
      // Node EPERM）并打断所有管道 stdio 孙进程。合并一个限制 SID 的
      // 全访问 ACE（有私有 temp SID 用之，否则 workspace SID，read-only
      // 用 Everyone）：新对象创建仍受父对象 DACL 把关，而新对象自身的
      // DACL 通过 pass-2。选 temp SID 防止默认 DACL 对象在本会话 temp
      // 树外获得共享 workspace capability。
      setTokenDefaultDaclGrant(
        api,
        restrictedToken,
        this.#tempWriteSidPtr ?? this.#writeSidPtr ?? worldSid,
      );
      if (api.closeHandle(currentToken) === 0)
        throwLastError(api, "CloseHandle", "current process token");
      currentTokenOpen = false;
      this.#api = api;
    } catch (error) {
      // fail-closed 清理：失败的 init 之后不留任何可回收（temp）授予或
      // SID 分配。常驻 workspace ACE 不回收——它们是预期终态（复用
      // 缓存），不是错误残留。
      const cleanupFailures: unknown[] = [];
      if (currentTokenOpen && api.closeHandle(currentToken) === 0) {
        cleanupFailures.push(
          new Win32Error(
            "CloseHandle",
            api.getLastError(),
            "current process token after init failure",
          ),
        );
      }
      if (restrictedToken !== undefined && api.closeHandle(restrictedToken) === 0) {
        cleanupFailures.push(
          new Win32Error("CloseHandle", api.getLastError(), "restricted token after init failure"),
        );
      }
      for (const grant of this.#grantedPaths) {
        try {
          revokeWrite(api, grant.path, grant.sidPtr);
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
      }
      for (const [label, sidPtr] of [
        ["workspace write SID", this.#writeSidPtr],
        ["temp write SID", this.#tempWriteSidPtr],
      ] as const) {
        freeSidBestEffort(api, sidPtr, label, cleanupFailures);
      }
      for (const sidPtr of this.#sidAllocations.splice(0)) {
        freeSidBestEffort(api, sidPtr, "init SID allocation", cleanupFailures);
      }
      this.#token = undefined;
      this.#writeSidPtr = undefined;
      this.#tempWriteSidPtr = undefined;
      this.#tempDirResolved = undefined;
      this.#grantedPaths = [];
      if (cleanupFailures.length > 0) {
        throw new AggregateError(
          [error, ...cleanupFailures],
          `AclSandbox init failed and ${cleanupFailures.length} cleanup operation(s) also failed`,
        );
      }
      throw error;
    }
  }

  /**
   * 在受限 Token 下生成进程。fail-closed：每次 Win32 失败抛出；
   * 子进程绝不无限制创建。stdio: 'inherit' 时子进程直接共享调用方
   * stdio 并挂入 kill-on-close Job（随调用方死亡）。所有子进程退出后
   * 才能 dispose()——活跃子进程下回收授予会移除其剩余写额度。
   */
  spawn(options: AclSandboxSpawnOptions): AclSandboxChild {
    const api = this.#api;
    const token = this.#token;
    if (api === undefined || token === undefined)
      throw new Error("AclSandbox is not initialized: call init() first");
    const args = options.args ?? [];
    const cwd = options.cwd ?? process.cwd();

    if (options.stdio === "inherit") {
      const native: SpawnedJobProcess = spawnInheritedJobProcess(api, token, {
        command: options.command,
        args,
        cwd,
        ...(options.commandLine !== undefined ? { commandLine: options.commandLine } : {}),
      });
      let exitCodePromise: Promise<number> | undefined;
      let killed = false;
      return {
        pid: native.pid,
        kill: () => {
          killed = true;
          api.terminateJobObject(native.job, 1);
        },
        wait: async () => {
          exitCodePromise ??= Promise.resolve(waitForProcessExit(api, native.process));
          const exitCode = await exitCodePromise;
          if (api.closeHandle(native.job) === 0)
            throwLastError(api, "CloseHandle", "kill-on-close job");
          return {
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            exitCode: killed ? 1 : exitCode,
          };
        },
      };
    }

    const native: SpawnedPipedProcess = spawnPipedProcess(api, token, {
      command: options.command,
      args,
      cwd,
      ...(options.commandLine !== undefined ? { commandLine: options.commandLine } : {}),
    });
    const stdout = drainPipe(api, native.stdoutRead);
    const stderr = drainPipe(api, native.stderrRead);
    // 此处刻意不启动 waitForExit：WaitForSingleObject 会阻塞线程并在
    // 子进程仍运行时饿死排水（管道缓冲死锁）。排水只在子进程关闭其
    // 管道端后收敛——届时等待立即返回。
    let exitCodePromise: Promise<number> | undefined;
    return {
      pid: native.pid,
      kill: () => {
        api.terminateProcess(native.process, 1);
      },
      wait: async () => {
        const stdoutBuffer = await stdout;
        const stderrBuffer = await stderr;
        exitCodePromise ??= Promise.resolve(waitForProcessExit(api, native.process));
        return { stdout: stdoutBuffer, stderr: stderrBuffer, exitCode: await exitCodePromise };
      },
    };
  }

  /**
   * 回收可回收（temp）授予、释放 SID、关闭 Token；常驻 workspace ACE
   * 保留（复用缓存）。报告每个清理失败。
   */
  dispose(): void {
    const api = this.#api;
    if (api === undefined) return;
    const failures: unknown[] = [];
    if (this.#manageDacls) {
      for (const grant of this.#grantedPaths) {
        try {
          revokeWrite(api, grant.path, grant.sidPtr);
        } catch (error) {
          failures.push(error);
        }
      }
    }
    for (const [label, sidPtr] of [
      ["workspace write SID", this.#writeSidPtr],
      ["temp write SID", this.#tempWriteSidPtr],
    ] as const) {
      freeSidBestEffort(api, sidPtr, label, failures);
    }
    const token = this.#token;
    if (token !== undefined) {
      try {
        if (api.closeHandle(token) === 0) throwLastError(api, "CloseHandle", "restricted token");
      } catch (error) {
        failures.push(error);
      }
    }
    for (const sidPtr of this.#sidAllocations.splice(0)) {
      freeSidBestEffort(api, sidPtr, "init SID allocation", failures);
    }
    this.#api = undefined;
    this.#token = undefined;
    this.#writeSidPtr = undefined;
    this.#tempWriteSidPtr = undefined;
    this.#grantedPaths = [];
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `AclSandbox dispose completed with ${failures.length} cleanup failure(s)`,
      );
    }
  }
}
