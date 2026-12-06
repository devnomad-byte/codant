/**
 * 受限 Token 进程操作（DDD16 T2a）：deepseek-harness win32-process/process.ts
 * 必要子集复刻——CommandLineToArgvW 引用规则、匿名管道 stdio、
 * kill-on-close Job 对象、EOF 排水、等待退出。
 * CreateProcessAsUserW 的 lpEnvironment 恒为 NULL：经 koffi 传显式环境块
 * 会触发 ERROR_INVALID_PARAMETER（deepseek 实证），环境重写由调用方
 * （runner）在自己进程内先行完成。
 */
import * as abi from "./win32-abi.js";
import {
  allocProcessInfo,
  allocPtrSlot,
  allocStartupInfo,
  allocUint32,
  decodePtr,
  decodeProcessInfo,
  decodeUint32,
  encodeStartupInfo,
  isNullPtr,
  koffiFree,
  throwLastError,
  throwWin32,
} from "./win32-ffi.js";
import type { NativePtr, Win32Ffi } from "./win32-ffi.js";

/** 按 CommandLineToArgvW 规则引用一个参数。 */
export function quoteArg(argument: string): string {
  if (argument === "") return '""';
  if (!/[\s"]/u.test(argument)) return argument;
  let quoted = '"';
  for (let index = 0; index < argument.length; index++) {
    let backslashes = 0;
    while (index < argument.length && argument.charAt(index) === "\\") {
      backslashes += 1;
      index += 1;
    }
    if (index === argument.length) {
      quoted += "\\".repeat(backslashes * 2);
    } else if (argument.charAt(index) === '"') {
      quoted += "\\".repeat(backslashes * 2 + 1) + '"';
    } else {
      quoted += "\\".repeat(backslashes) + argument.charAt(index);
    }
  }
  return quoted + '"';
}

/** 组装 CreateProcessAsUserW 接受的可变命令行。 */
export function buildCommandLine(program: string, args: readonly string[]): string {
  return [program, ...args].map(quoteArg).join(" ");
}

/** 管道式子进程资源（进程与读端句柄归调用方所有）。 */
export interface SpawnedPipedProcess {
  pid: number;
  /** waitForProcessExit 负责关闭。 */
  process: NativePtr;
  /** drainPipe 负责关闭。 */
  stdoutRead: NativePtr;
  stderrRead: NativePtr;
}

/** 挂入 kill-on-close Job 后恢复运行的子进程。 */
export interface SpawnedJobProcess {
  pid: number;
  /** waitForProcessExit 负责关闭。 */
  process: NativePtr;
  /** 生命周期持有者负责关闭。 */
  job: NativePtr;
}

interface PipePair {
  read: NativePtr;
  write: NativePtr;
}

function freeNative(pointer: NativePtr | undefined): void {
  if (pointer !== undefined) koffiFree(pointer);
}

function closeBestEffort(api: Win32Ffi, handle: NativePtr | null | undefined): void {
  if (!isNullPtr(handle)) api.closeHandle(handle);
}

function createPipe(api: Win32Ffi, owned: Set<NativePtr>): PipePair {
  const readSlot = allocPtrSlot();
  let writeSlot: NativePtr | undefined;
  try {
    writeSlot = allocPtrSlot();
    if (api.createPipe(readSlot, writeSlot, null, 0) === 0) throwLastError(api, "CreatePipe");
    const read = decodePtr(readSlot);
    const write = decodePtr(writeSlot);
    if (read === null || write === null) {
      closeBestEffort(api, read);
      closeBestEffort(api, write);
      throwLastError(api, "CreatePipe", "null pipe handle");
    }
    owned.add(read);
    owned.add(write);
    return { read, write };
  } finally {
    freeNative(writeSlot);
    koffiFree(readSlot);
  }
}

function closeAllOwned(api: Win32Ffi, owned: Set<NativePtr>): void {
  for (const handle of owned) api.closeHandle(handle);
  owned.clear();
}

function createRestrictedProcess(
  api: Win32Ffi,
  token: NativePtr,
  commandLine: string,
  cwd: string,
  creationFlags: number,
  startupInfo: NativePtr,
  processInfo: NativePtr,
): number {
  return api.createProcessAsUserW(
    token,
    null,
    commandLine,
    null,
    null,
    1,
    creationFlags,
    null,
    cwd,
    startupInfo,
    processInfo,
  );
}

/** 校验 CreateProcessAsUserW 的结果并解码句柄；失败路径自带清理。 */
function decodeCreatedProcess(
  api: Win32Ffi,
  processInfo: NativePtr,
): { hProcess: NativePtr; hThread: NativePtr; pid: number } {
  const info = decodeProcessInfo(processInfo);
  if (info.hProcess === null || info.hThread === null) {
    if (info.hProcess !== null) api.terminateProcess(info.hProcess, 1);
    closeBestEffort(api, info.hThread);
    closeBestEffort(api, info.hProcess);
    throw new Error(
      `CreateProcessAsUserW succeeded but returned null process/thread handles (pid ${info.dwProcessId})`,
    );
  }
  return { hProcess: info.hProcess, hThread: info.hThread, pid: info.dwProcessId };
} /** 受限 Token 生成输入：command+args（argv 模式）或 commandLine（shell 原生命令行模式）。 */
export interface RestrictedSpawnInput {
  command: string;
  args: readonly string[];
  cwd: string;
  /**
   * 覆盖 buildCommandLine 的原生命令行（shell 包装用）。
   * cmd.exe 不解析 MSVCRT 的 \" 转义——经 quoteArg 的重定向/引号会被
   * 打碎；shell 命令必须原样内联（node exec 的 windowsVerbatimArguments
   * 同款约束）。
   */
  commandLine?: string;
}

function resolveCommandLine(options: RestrictedSpawnInput): string {
  return options.commandLine ?? buildCommandLine(options.command, options.args);
}

/**
 * 以匿名管道 stdio + 立即 stdin EOF 生成受限 Token 子进程。
 * 新控制台窗口隐藏（不改变控制台继承语义）。
 */
export function spawnPipedProcess(
  api: Win32Ffi,
  token: NativePtr,
  options: RestrictedSpawnInput,
): SpawnedPipedProcess {
  const owned = new Set<NativePtr>();
  let startupInfo: NativePtr | undefined;
  let processInfo: NativePtr | undefined;
  try {
    const stdIn = createPipe(api, owned);
    const stdOut = createPipe(api, owned);
    const stdErr = createPipe(api, owned);
    for (const [handle, label] of [
      [stdIn.read, "stdin read end"],
      [stdOut.write, "stdout write end"],
      [stdErr.write, "stderr write end"],
    ] as const) {
      if (
        api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, abi.HANDLE_FLAG_INHERIT) === 0
      ) {
        throwLastError(api, "SetHandleInformation", label);
      }
    }
    startupInfo = allocStartupInfo();
    encodeStartupInfo(startupInfo, {
      cb: abi.STARTUPINFOW_SIZE,
      dwFlags: abi.STARTF_USESTDHANDLES | abi.STARTF_USESHOWWINDOW,
      wShowWindow: abi.SW_HIDE,
      hStdInput: stdIn.read,
      hStdOutput: stdOut.write,
      hStdError: stdErr.write,
    });
    processInfo = allocProcessInfo();
    const created = createRestrictedProcess(
      api,
      token,
      resolveCommandLine(options),
      options.cwd,
      0,
      startupInfo,
      processInfo,
    );
    if (created === 0) {
      throwWin32(
        api,
        "CreateProcessAsUserW",
        api.getLastError(),
        `command: ${options.command}, cwd: ${options.cwd}`,
      );
    }
    const { hProcess, hThread, pid } = decodeCreatedProcess(api, processInfo);
    // 管道式：父侧立即关闭不需要的端点，读端移交调用方。
    owned.delete(stdOut.read);
    owned.delete(stdErr.read);
    for (const handle of [stdIn.read, stdIn.write, stdOut.write, stdErr.write]) {
      api.closeHandle(handle);
      owned.delete(handle);
    }
    api.closeHandle(hThread);
    return { pid, process: hProcess, stdoutRead: stdOut.read, stderrRead: stdErr.read };
  } catch (error) {
    closeAllOwned(api, owned);
    throw error;
  } finally {
    freeNative(processInfo);
    freeNative(startupInfo);
  }
}

/** 排空一条匿名管道直到写端关闭（完毕后关闭读端句柄）。 */
export async function drainPipe(api: Win32Ffi, handle: NativePtr): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let countSlot: NativePtr | undefined;
  try {
    countSlot = allocUint32();
    for (;;) {
      const peeked = api.peekNamedPipe(handle, null, 0, null, countSlot, null);
      if (peeked === 0) {
        const win32Code = api.getLastError();
        if (win32Code === abi.ERROR_BROKEN_PIPE || win32Code === abi.ERROR_NO_DATA) break;
        throwLastError(api, "PeekNamedPipe", `drain failure after ${chunks.length} chunk(s)`);
      }
      const available = decodeUint32(countSlot);
      if (available > 0) {
        const chunk = Buffer.alloc(available);
        if (api.readFile(handle, chunk, chunk.length, countSlot, null) === 0) {
          throwLastError(api, "ReadFile", `drain failure after ${chunks.length} chunk(s)`);
        }
        chunks.push(chunk.subarray(0, decodeUint32(countSlot)));
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1);
      });
    }
    return Buffer.concat(chunks);
  } finally {
    freeNative(countSlot);
    api.closeHandle(handle);
  }
}

/** 等待进程退出并总是关闭其句柄；返回直接退出码。 */
export function waitForProcessExit(api: Win32Ffi, process: NativePtr): number {
  let exitCodeSlot: NativePtr | undefined;
  try {
    if (api.waitForSingleObject(process, abi.INFINITE) === 0xffffffff) {
      throwLastError(api, "WaitForSingleObject");
    }
    exitCodeSlot = allocUint32();
    if (api.getExitCodeProcess(process, exitCodeSlot) === 0)
      throwLastError(api, "GetExitCodeProcess");
    return decodeUint32(exitCodeSlot);
  } finally {
    freeNative(exitCodeSlot);
    api.closeHandle(process);
  }
}

function createKillOnCloseJob(api: Win32Ffi): NativePtr {
  const job = api.createJobObjectW(null, null);
  if (isNullPtr(job)) throwLastError(api, "CreateJobObjectW");
  const information = Buffer.alloc(abi.JOBOBJECT_EXTENDED_LIMIT_SIZE);
  information.writeUInt32LE(
    abi.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    abi.JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET,
  );
  if (
    api.setInformationJobObject(
      job,
      abi.JobObjectExtendedLimitInformation,
      information,
      information.length,
    ) === 0
  ) {
    const win32Code = api.getLastError();
    api.closeHandle(job);
    throwWin32(api, "SetInformationJobObject", win32Code);
  }
  return job;
}

function inheritedStandardHandles(api: Win32Ffi): {
  stdin: NativePtr;
  stdout: NativePtr;
  stderr: NativePtr;
} {
  const get = (selector: number, label: string): NativePtr => {
    const handle = api.getStdHandle(selector);
    if (!isNullPtr(handle)) return handle;
    throwLastError(api, "GetStdHandle", `null ${label} handle`);
  };
  return {
    stdin: get(abi.STD_INPUT_HANDLE, "stdin"),
    stdout: get(abi.STD_OUTPUT_HANDLE, "stdout"),
    stderr: get(abi.STD_ERROR_HANDLE, "stderr"),
  };
}

/**
 * 以继承 stdio 生成受限 Token 子进程：CREATE_SUSPENDED 创建 → 挂入
 * kill-on-close Job → ResumeThread。Job 保证子进程（含其派生）随 Job
 * 句柄关闭而终止——runner 被杀时受限子进程不残留。
 * Node 启动时清除 stdio 句柄可继承位（uv_disable_stdio_inheritance），
 * 此处临时恢复；事后清除是尽力而为，不得覆盖已创建子进程的结果。
 */
export function spawnInheritedJobProcess(
  api: Win32Ffi,
  token: NativePtr,
  options: RestrictedSpawnInput,
): SpawnedJobProcess {
  const job = createKillOnCloseJob(api);
  const enabled: NativePtr[] = [];
  let startupInfo: NativePtr | undefined;
  let processInfo: NativePtr | undefined;
  let created = 0;
  let createFailureCode = 0;
  try {
    const stdio = inheritedStandardHandles(api);
    const inherited: Array<readonly [NativePtr, string]> = [
      [stdio.stdin, "stdin"],
      [stdio.stdout, "stdout"],
      [stdio.stderr, "stderr"],
    ];
    for (const [handle, label] of inherited) {
      if (
        api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, abi.HANDLE_FLAG_INHERIT) === 0
      ) {
        throwLastError(api, "SetHandleInformation", `${label} (enable inherit)`);
      }
      enabled.push(handle);
    }
    startupInfo = allocStartupInfo();
    encodeStartupInfo(startupInfo, {
      cb: abi.STARTUPINFOW_SIZE,
      // 保留控制台继承：CREATE_NO_WINDOW 会破坏受限 Token 的 DLL 初始化。
      dwFlags: abi.STARTF_USESTDHANDLES | abi.STARTF_USESHOWWINDOW,
      wShowWindow: abi.SW_HIDE,
      hStdInput: stdio.stdin,
      hStdOutput: stdio.stdout,
      hStdError: stdio.stderr,
    });
    processInfo = allocProcessInfo();
    created = createRestrictedProcess(
      api,
      token,
      resolveCommandLine(options),
      options.cwd,
      abi.CREATE_SUSPENDED,
      startupInfo,
      processInfo,
    );
    if (created === 0) createFailureCode = api.getLastError();
  } catch (error) {
    freeNative(processInfo);
    api.closeHandle(job);
    throw error;
  } finally {
    freeNative(startupInfo);
    for (const handle of enabled) {
      api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, 0);
    }
  }
  if (created === 0) {
    freeNative(processInfo);
    api.closeHandle(job);
    throwWin32(
      api,
      "CreateProcessAsUserW",
      createFailureCode,
      `command: ${options.command}, cwd: ${options.cwd}`,
    );
  }
  const info = decodeProcessInfo(processInfo);
  freeNative(processInfo);
  if (info.hProcess === null || info.hThread === null) {
    if (info.hProcess !== null) api.terminateProcess(info.hProcess, 1);
    api.closeHandle(job);
    closeBestEffort(api, info.hThread);
    closeBestEffort(api, info.hProcess);
    throw new Error(
      `CreateProcessAsUserW succeeded but returned null process/thread handles (pid ${info.dwProcessId})`,
    );
  }
  if (api.assignProcessToJobObject(job, info.hProcess) === 0) {
    const win32Code = api.getLastError();
    api.terminateProcess(info.hProcess, 1);
    closeBestEffort(api, info.hThread);
    closeBestEffort(api, info.hProcess);
    api.closeHandle(job);
    throwWin32(api, "AssignProcessToJobObject", win32Code, `pid ${info.dwProcessId}`);
  }
  if (api.resumeThread(info.hThread) === 0xffffffff) {
    const win32Code = api.getLastError();
    closeBestEffort(api, info.hThread);
    closeBestEffort(api, info.hProcess);
    api.closeHandle(job);
    throwWin32(api, "ResumeThread", win32Code, `pid ${info.dwProcessId}`);
  }
  api.closeHandle(info.hThread);
  return { pid: info.dwProcessId, process: info.hProcess, job };
}

/** 终止 Job 内全部进程（超时击杀路径）。 */
export function terminateJob(api: Win32Ffi, job: NativePtr, exitCode: number): void {
  if (api.terminateJobObject(job, exitCode) === 0) throwLastError(api, "TerminateJobObject");
}
