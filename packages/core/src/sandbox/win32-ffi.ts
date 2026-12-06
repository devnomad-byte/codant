/**
 * Win32 FFI 绑定（DDD16 T2）：koffi 延迟加载 + advapi32/kernel32 绑定表。
 * deepseek-harness sandbox-windows-acl/ffi.ts + win32-process/ffi.ts 同构复刻：
 *  - 全部指针参数用 PVOID（koffi.pointer('void')），输出参数走预分配槽位
 *    （allocPtrSlot/allocUint32），不用 koffi.out/koffi.struct 出参；
 *  - 结构体按 x64 布局手工打包进 Buffer（EXPLICIT_ACCESS_W 等）或
 *    koffi.struct（STARTUPINFOW/PROCESS_INFORMATION，带大小断言）；
 *  - NativePtr 是 bigint 品牌类型，杜绝误当数字用；
 *  - 内存契约：LocalAlloc 的内存用 LocalFree 释放，koffi.alloc 的槽位用
 *    koffi.free 释放——两条通道不混用。
 * koffi 为纯预构建二进制（无 node-gyp），非 Windows 平台首次调用即抛错，
 * 模块本身可被任何平台安全 import。
 */
import { loadKoffi } from "../native-koffi.js";

import * as abi from "./win32-abi.js";

import type * as KoffiModule from "koffi";

type Koffi = typeof KoffiModule;
type Ptr = ReturnType<Koffi["pointer"]>;

declare const nativePtr: unique symbol;
/** koffi 原生指针品牌类型（bigint 底座）。 */
export type NativePtr = bigint & { readonly [nativePtr]: true };

let cachedKoffi: Koffi | undefined;

/** 延迟加载 koffi（仅 Windows；Linux/macOS 走 bwrap/Seatbelt 后端，永不触达）。 */
function koffi(): Koffi {
  if (cachedKoffi === undefined) {
    if (process.platform !== "win32") {
      throw new Error("win32 FFI is only available on Windows; use the platform sandbox instead");
    }
    cachedKoffi = loadKoffi();
  }
  return cachedKoffi;
}

/** 指针与进程结构布局（首次原生操作时物化并缓存）。 */
interface Win32Types {
  PVOID: Ptr;
  PPVOID: Ptr;
  STARTUPINFOW: ReturnType<Koffi["struct"]>;
  PROCESS_INFORMATION: ReturnType<Koffi["struct"]>;
}

let cachedTypes: Win32Types | undefined;

function win32Types(): Win32Types {
  if (cachedTypes !== undefined) return cachedTypes;
  const k = koffi();
  const PVOID = k.pointer("void");
  const STARTUPINFOW = k.struct("CODANT_STARTUPINFOW", {
    cb: "uint32",
    lpReserved: "str16",
    lpDesktop: "str16",
    lpTitle: "str16",
    dwX: "uint32",
    dwY: "uint32",
    dwXSize: "uint32",
    dwYSize: "uint32",
    dwXCountChars: "uint32",
    dwYCountChars: "uint32",
    dwFillAttribute: "uint32",
    dwFlags: "uint32",
    wShowWindow: "uint16",
    cbReserved2: "uint16",
    lpReserved2: k.pointer("uint8"),
    hStdInput: PVOID,
    hStdOutput: PVOID,
    hStdError: PVOID,
  });
  const PROCESS_INFORMATION = k.struct("CODANT_PROCESS_INFORMATION", {
    hProcess: PVOID,
    hThread: PVOID,
    dwProcessId: "uint32",
    dwThreadId: "uint32",
  });
  if (STARTUPINFOW.size !== abi.STARTUPINFOW_SIZE) {
    throw new Error(
      `STARTUPINFOW layout mismatch: koffi computed ${STARTUPINFOW.size}, expected ${abi.STARTUPINFOW_SIZE}`,
    );
  }
  if (PROCESS_INFORMATION.size !== abi.PROCESS_INFORMATION_SIZE) {
    throw new Error(
      `PROCESS_INFORMATION layout mismatch: koffi computed ${PROCESS_INFORMATION.size}, expected ${abi.PROCESS_INFORMATION_SIZE}`,
    );
  }
  cachedTypes = { PVOID, PPVOID: k.pointer(PVOID), STARTUPINFOW, PROCESS_INFORMATION };
  return cachedTypes;
}

/** Win32 调用失败：精确 API 名 + Win32 错误码。 */
export class Win32Error extends Error {
  readonly api: string;
  readonly win32Code: number;

  constructor(api: string, win32Code: number, detail?: string) {
    super(`${api} failed (Win32 ${win32Code})${detail === undefined ? "" : `: ${detail}`}`);
    this.name = "Win32Error";
    this.api = api;
    this.win32Code = win32Code;
  }
}

/** 完整绑定表：进程/stdio/Job + token/ACL。 */
export interface Win32Ffi {
  // kernel32：进程与句柄
  getFileAttributesW(path: string): number;
  getVolumeNameForVolumeMountPointW(path: string, buffer: Buffer, length: number): number;
  queryDosDeviceW(device: string, buffer: Buffer, length: number): number;
  closeHandle(handle: NativePtr): number;
  getLastError(): number;
  formatMessageW(
    flags: number,
    source: null,
    messageId: number,
    languageId: number,
    buffer: Buffer,
    size: number,
    args: null,
  ): number;
  getStdHandle(stdHandle: number): NativePtr;
  createPipe(readHandle: NativePtr, writeHandle: NativePtr, attributes: null, size: number): number;
  setHandleInformation(handle: NativePtr, mask: number, flags: number): number;
  createProcessAsUserW(
    token: NativePtr,
    applicationName: string | null,
    commandLine: string,
    processAttributes: null,
    threadAttributes: null,
    inheritHandles: number,
    creationFlags: number,
    environment: null,
    currentDirectory: string | null,
    startupInfo: NativePtr,
    processInfo: NativePtr,
  ): number;
  readFile(
    file: NativePtr,
    buffer: Buffer,
    count: number,
    bytesRead: NativePtr,
    overlapped: null,
  ): number;
  peekNamedPipe(
    pipe: NativePtr,
    buffer: null,
    size: number,
    bytesRead: null,
    totalAvail: NativePtr,
    leftThisMessage: null,
  ): number;
  waitForSingleObject(handle: NativePtr, milliseconds: number): number;
  getExitCodeProcess(process: NativePtr, exitCode: NativePtr): number;
  createJobObjectW(attributes: null, name: null): NativePtr;
  setInformationJobObject(job: NativePtr, cls: number, information: Buffer, length: number): number;
  assignProcessToJobObject(job: NativePtr, process: NativePtr): number;
  resumeThread(thread: NativePtr): number;
  terminateProcess(process: NativePtr, exitCode: number): number;
  terminateJobObject(job: NativePtr, exitCode: number): number;
  // kernel32：内存与杂项
  localAlloc(flags: number, bytes: number): NativePtr;
  localFree(memory: NativePtr): NativePtr;
  getTempPathW(length: number, buffer: Buffer): number;
  setEnvironmentVariableW(name: string, value: string): number;
  setConsoleCtrlHandler(handler: null, add: number): number;
  createFileW(
    fileName: string,
    desiredAccess: number,
    shareMode: number,
    attributes: null,
    creationDisposition: number,
    flagsAndAttributes: number,
    templateFile: null,
  ): NativePtr;
  getFileInformationByHandle(handle: NativePtr, information: Buffer): number;
  lockFileEx(
    file: NativePtr,
    flags: number,
    reserved: number,
    bytesLow: number,
    bytesHigh: number,
    overlapped: NativePtr,
  ): number;
  unlockFileEx(
    file: NativePtr,
    reserved: number,
    bytesLow: number,
    bytesHigh: number,
    overlapped: NativePtr,
  ): number;
  // advapi32：token
  openProcess(desiredAccess: number, inheritHandle: number, pid: number): NativePtr;
  openProcessToken(process: NativePtr, desiredAccess: number, tokenHandle: NativePtr): number;
  convertStringSidToSidW(stringSid: string, sid: NativePtr): number;
  createWellKnownSid(type: number, domainSid: null, sid: NativePtr, size: NativePtr): number;
  isValidSid(sid: NativePtr): number;
  checkTokenMembership(token: NativePtr | null, sid: NativePtr, member: NativePtr): number;
  getLengthSid(sid: NativePtr): number;
  copySid(length: number, destination: NativePtr, source: NativePtr): number;
  getTokenInformation(
    token: NativePtr,
    cls: number,
    info: Buffer | null,
    length: number,
    needed: NativePtr,
  ): number;
  setTokenInformation(token: NativePtr, cls: number, info: Buffer, length: number): number;
  createRestrictedToken(
    existing: NativePtr,
    flags: number,
    disableCount: number,
    disableSids: null,
    deletePrivilegeCount: number,
    privilegesToDelete: null,
    restrictCount: number,
    restrictingSids: Buffer,
    newToken: NativePtr,
  ): number;
  // advapi32：ACL
  setEntriesInAclW(
    count: number,
    entries: Buffer,
    oldAcl: NativePtr | null,
    newAcl: NativePtr,
  ): number;
  setNamedSecurityInfoW(
    path: string,
    objectType: number,
    information: number,
    owner: null,
    group: null,
    dacl: NativePtr | null,
    sacl: null,
  ): number;
  getNamedSecurityInfoW(
    path: string,
    objectType: number,
    information: number,
    owner: NativePtr,
    group: NativePtr,
    dacl: NativePtr,
    sacl: NativePtr,
    descriptor: NativePtr,
  ): number;
}

let cachedFfi: Win32Ffi | undefined;

/** 解析（并缓存）完整绑定表；非 Windows 平台抛错。 */
export function win32Ffi(): Win32Ffi {
  if (cachedFfi !== undefined) return cachedFfi;
  const k = koffi();
  const { PVOID, PPVOID, STARTUPINFOW, PROCESS_INFORMATION } = win32Types();
  const kernel32 = k.load("kernel32.dll");
  const advapi32 = k.load("advapi32.dll");
  // x64 只有一种调用约定；stdcall 标注保持与 deepseek 参考一致。
  const bind = (
    lib: ReturnType<Koffi["load"]>,
    name: string,
    result: Ptr | string,
    args: Array<Ptr | string>,
  ) => lib.func("__stdcall", name, result, args) as (...fnArgs: unknown[]) => unknown;
  cachedFfi = {
    getFileAttributesW: bind(kernel32, "GetFileAttributesW", "uint32", ["str16"]),
    closeHandle: bind(kernel32, "CloseHandle", "int", [PVOID]),
    getLastError: bind(kernel32, "GetLastError", "uint32", []),
    formatMessageW: bind(kernel32, "FormatMessageW", "uint32", [
      "uint32",
      PVOID,
      "uint32",
      "uint32",
      PVOID,
      "uint32",
      PVOID,
    ]),
    getStdHandle: bind(kernel32, "GetStdHandle", PVOID, ["int"]),
    createPipe: bind(kernel32, "CreatePipe", "int", [PPVOID, PPVOID, PVOID, "uint32"]),
    setHandleInformation: bind(kernel32, "SetHandleInformation", "int", [
      PVOID,
      "uint32",
      "uint32",
    ]),
    createProcessAsUserW: bind(advapi32, "CreateProcessAsUserW", "int", [
      PVOID,
      "str16",
      "str16",
      PVOID,
      PVOID,
      "int",
      "uint32",
      PVOID,
      "str16",
      k.pointer(STARTUPINFOW),
      k.pointer(PROCESS_INFORMATION),
    ]),
    readFile: bind(kernel32, "ReadFile", "int", [
      PVOID,
      PVOID,
      "uint32",
      k.pointer("uint32"),
      PVOID,
    ]),
    peekNamedPipe: bind(kernel32, "PeekNamedPipe", "int", [
      PVOID,
      PVOID,
      "uint32",
      k.pointer("uint32"),
      k.pointer("uint32"),
      k.pointer("uint32"),
    ]),
    waitForSingleObject: bind(kernel32, "WaitForSingleObject", "uint32", [PVOID, "uint32"]),
    getExitCodeProcess: bind(kernel32, "GetExitCodeProcess", "int", [PVOID, k.pointer("uint32")]),
    createJobObjectW: bind(kernel32, "CreateJobObjectW", PVOID, [PVOID, "str16"]),
    setInformationJobObject: bind(kernel32, "SetInformationJobObject", "int", [
      PVOID,
      "int",
      PVOID,
      "uint32",
    ]),
    assignProcessToJobObject: bind(kernel32, "AssignProcessToJobObject", "int", [PVOID, PVOID]),
    resumeThread: bind(kernel32, "ResumeThread", "uint32", [PVOID]),
    terminateProcess: bind(kernel32, "TerminateProcess", "int", [PVOID, "uint32"]),
    terminateJobObject: bind(kernel32, "TerminateJobObject", "int", [PVOID, "uint32"]),
    localAlloc: bind(kernel32, "LocalAlloc", PVOID, ["uint32", "size_t"]),
    localFree: bind(kernel32, "LocalFree", PVOID, [PVOID]),
    getTempPathW: bind(kernel32, "GetTempPathW", "uint32", ["uint32", PVOID]),
    getVolumeNameForVolumeMountPointW: bind(kernel32, "GetVolumeNameForVolumeMountPointW", "int", [
      "str16",
      PVOID,
      "uint32",
    ]),
    queryDosDeviceW: bind(kernel32, "QueryDosDeviceW", "uint32", ["str16", PVOID, "uint32"]),
    setEnvironmentVariableW: bind(kernel32, "SetEnvironmentVariableW", "int", ["str16", "str16"]),
    setConsoleCtrlHandler: bind(kernel32, "SetConsoleCtrlHandler", "int", [PVOID, "int"]),
    createFileW: bind(kernel32, "CreateFileW", PVOID, [
      "str16",
      "uint32",
      "uint32",
      PVOID,
      "uint32",
      "uint32",
      PVOID,
    ]),
    getFileInformationByHandle: bind(kernel32, "GetFileInformationByHandle", "int", [PVOID, PVOID]),
    lockFileEx: bind(kernel32, "LockFileEx", "int", [
      PVOID,
      "uint32",
      "uint32",
      "uint32",
      "uint32",
      PVOID,
    ]),
    unlockFileEx: bind(kernel32, "UnlockFileEx", "int", [
      PVOID,
      "uint32",
      "uint32",
      "uint32",
      PVOID,
    ]),
    openProcess: bind(kernel32, "OpenProcess", PVOID, ["uint32", "int", "uint32"]),
    openProcessToken: bind(advapi32, "OpenProcessToken", "int", [PVOID, "uint32", PPVOID]),
    convertStringSidToSidW: bind(advapi32, "ConvertStringSidToSidW", "int", ["str16", PPVOID]),
    createWellKnownSid: bind(advapi32, "CreateWellKnownSid", "int", [
      "int",
      PVOID,
      PVOID,
      k.pointer("uint32"),
    ]),
    isValidSid: bind(advapi32, "IsValidSid", "int", [PVOID]),
    checkTokenMembership: bind(advapi32, "CheckTokenMembership", "int", [PVOID, PVOID, PVOID]),
    getLengthSid: bind(advapi32, "GetLengthSid", "uint32", [PVOID]),
    copySid: bind(advapi32, "CopySid", "int", ["uint32", PVOID, PVOID]),
    getTokenInformation: bind(advapi32, "GetTokenInformation", "int", [
      PVOID,
      "int",
      PVOID,
      "uint32",
      k.pointer("uint32"),
    ]),
    setTokenInformation: bind(advapi32, "SetTokenInformation", "int", [
      PVOID,
      "int",
      PVOID,
      "uint32",
    ]),
    createRestrictedToken: bind(advapi32, "CreateRestrictedToken", "int", [
      PVOID,
      "uint32",
      "uint32",
      PVOID,
      "uint32",
      PVOID,
      "uint32",
      PVOID,
      PPVOID,
    ]),
    setEntriesInAclW: bind(advapi32, "SetEntriesInAclW", "uint32", [
      "uint32",
      PVOID,
      PVOID,
      PPVOID,
    ]),
    setNamedSecurityInfoW: bind(advapi32, "SetNamedSecurityInfoW", "uint32", [
      "str16",
      "int",
      "uint32",
      PVOID,
      PVOID,
      PVOID,
      PVOID,
    ]),
    getNamedSecurityInfoW: bind(advapi32, "GetNamedSecurityInfoW", "uint32", [
      "str16",
      "int",
      "uint32",
      PPVOID,
      PPVOID,
      PPVOID,
      PPVOID,
      PPVOID,
    ]),
  } as unknown as Win32Ffi;
  return cachedFfi;
}

// ── 指针判定 ──

/** 指针是否为 NULL（null/undefined/0n）。 */
export function isNullPtr(value: NativePtr | null | undefined): value is null | undefined {
  return value === null || value === undefined || (value as bigint) === 0n;
}

/** CreateFileW 是否返回 INVALID_HANDLE_VALUE（null/0/-1/全 1）。 */
export function isInvalidHandle(handle: NativePtr | null | undefined): boolean {
  if (isNullPtr(handle)) return true;
  const big = handle as bigint;
  return big === 0xffff_ffff_ffff_ffffn || big === -1n;
}

// ── 槽位分配（koffi.alloc，配对 koffi.free） ──

/** 分配一个指针大小的输出参数槽位。 */
export function allocPtrSlot(): NativePtr {
  return koffi().alloc(win32Types().PVOID, 1) as NativePtr;
}

/** 分配一个 uint32 输出参数槽位。 */
export function allocUint32(): NativePtr {
  return koffi().alloc("uint32", 1) as NativePtr;
}

// ── 内存分配（LocalAlloc LPTR，配对 LocalFree） ──

/** 分配一块清零的原生内存（SID 缓冲、OVERLAPPED 等）。 */
export function allocBytes(length: number): NativePtr {
  return win32Ffi().localAlloc(abi.LPTR, length);
}

/** 分配一个清零的 x64 OVERLAPPED（LockFileEx 收 NULL 会崩，清零即 offset 0）。 */
export function allocOverlapped(): NativePtr {
  return allocBytes(32);
}

// ── 编码/解码 ──

/** 解码指针输出槽位（地址 0 → null）。 */
export function decodePtr(slot: NativePtr): NativePtr | null {
  const value = koffi().decode(slot, win32Types().PVOID) as NativePtr | null;
  return isNullPtr(value) ? null : value;
}

/** 解码 uint32 输出槽位。 */
export function decodeUint32(slot: NativePtr): number {
  return koffi().decode(slot, "uint32") as number;
}

/** 解码 Buffer 内偏移处的指针字段。 */
export function decodePtrAt(buffer: Buffer, offset: number): NativePtr | null {
  const value = koffi().decode(buffer, offset, win32Types().PVOID) as NativePtr | null;
  return isNullPtr(value) ? null : value;
}

/** 解码原生指针偏移处的 uint8 字段。 */
export function decodeUint8At(ptr: NativePtr, offset: number): number {
  return koffi().decode(ptr, offset, "uint8") as number;
}

/** 解码原生指针偏移处的 uint16 字段。 */
export function decodeUint16At(ptr: NativePtr, offset: number): number {
  return koffi().decode(ptr, offset, "uint16") as number;
}

/** 解码原生指针偏移处的 uint32 字段。 */
export function decodeUint32At(ptr: NativePtr, offset: number): number {
  return koffi().decode(ptr, offset, "uint32") as number;
}

/** 向 uint32 槽位写入值（CreateWellKnownSid 的入参尺寸）。 */
export function encodeUint32(slot: NativePtr, value: number): void {
  koffi().encode(slot, "uint32", value);
}

/** 向指针槽位写入一个指针值（测试桩模拟 Win32 写回句柄/SID 时用）。 */
export function encodePtr(slot: NativePtr, ptr: NativePtr): void {
  koffi().encode(slot, win32Types().PVOID, ptr as unknown as bigint);
}

/** 取 koffi 指针的数值地址（打包进结构体 Buffer 用）。 */
export function ptrAddress(ptr: NativePtr | Buffer): bigint {
  return koffi().address(ptr) as bigint;
}

/** 释放 koffi.alloc 分配的槽位（与 LocalAlloc/LocalFree 通道严格分离）。 */
export function koffiFree(ptr: NativePtr): void {
  koffi().free(ptr as unknown as bigint);
}

// ── STARTUPINFOW / PROCESS_INFORMATION ──

export interface StartupInfoInput {
  cb: number;
  dwFlags: number;
  wShowWindow: number;
  hStdInput: NativePtr;
  hStdOutput: NativePtr;
  hStdError: NativePtr;
}

export interface ProcessInfoOutput {
  hProcess: NativePtr | null;
  hThread: NativePtr | null;
  dwProcessId: number;
  dwThreadId: number;
}

/** 分配清零的 STARTUPINFOW。 */
export function allocStartupInfo(): NativePtr {
  return koffi().alloc(win32Types().STARTUPINFOW, 1) as NativePtr;
}

/** 写入 STARTUPINFOW 的 stdio 字段（其余字段保持清零）。 */
export function encodeStartupInfo(startupInfo: NativePtr, fields: StartupInfoInput): void {
  koffi().encode(startupInfo, win32Types().STARTUPINFOW, fields);
}

/** 分配清零的 PROCESS_INFORMATION。 */
export function allocProcessInfo(): NativePtr {
  return koffi().alloc(win32Types().PROCESS_INFORMATION, 1) as NativePtr;
}

/** 解码 PROCESS_INFORMATION。 */
export function decodeProcessInfo(processInfo: NativePtr): ProcessInfoOutput {
  return koffi().decode(processInfo, win32Types().PROCESS_INFORMATION) as ProcessInfoOutput;
}

// ── SID 比较（字段级，无字符串分配） ──

/** 比较两个内存位置的内联 SID（Revision+Authority+全部 SubAuthority）。 */
export function sameSidAt(
  left: NativePtr,
  leftOffset: number,
  right: NativePtr,
  rightOffset: number,
): boolean {
  if (decodeUint8At(left, leftOffset) !== decodeUint8At(right, rightOffset)) return false;
  const leftCount = decodeUint8At(left, leftOffset + 1);
  const rightCount = decodeUint8At(right, rightOffset + 1);
  if (leftCount !== rightCount || leftCount > abi.SID_MAX_SUB_AUTHORITIES) return false;
  for (let index = 0; index < 6; index += 1) {
    if (
      decodeUint8At(left, leftOffset + 2 + index) !== decodeUint8At(right, rightOffset + 2 + index)
    ) {
      return false;
    }
  }
  for (let index = 0; index < leftCount; index += 1) {
    if (
      decodeUint32At(left, leftOffset + 8 + index * 4) !==
      decodeUint32At(right, rightOffset + 8 + index * 4)
    ) {
      return false;
    }
  }
  return true;
}

// ── 错误报告 ──

/** FormatMessageW 格式化 Win32 错误码（失败返回空串）。 */
export function errorText(api: Win32Ffi, win32Code: number): string {
  const buffer = Buffer.alloc(1024);
  const length = api.formatMessageW(
    abi.FORMAT_MESSAGE_FROM_SYSTEM | abi.FORMAT_MESSAGE_IGNORE_INSERTS,
    null,
    win32Code,
    0,
    buffer,
    buffer.length / 2,
    null,
  );
  return length === 0
    ? ""
    : buffer
        .subarray(0, length * 2)
        .toString("utf16le")
        .trim();
}

/** 抛出当前 GetLastError。 */
export function throwLastError(api: Win32Ffi, name: string, detail?: string): never {
  const win32Code = api.getLastError();
  throw new Win32Error(name, win32Code, detail ?? errorText(api, win32Code));
}

/** 抛出已捕获的 Win32 错误码。 */
export function throwWin32(api: Win32Ffi, name: string, win32Code: number, detail?: string): never {
  throw new Win32Error(name, win32Code, detail ?? errorText(api, win32Code));
}

/** 当前 Windows 临时目录（GetTempPathW，UTF-16 读出）。 */
export function getTempPath(api: Win32Ffi): string {
  const buffer = Buffer.alloc((abi.MAX_PATH + 1) * 2);
  const length = api.getTempPathW(buffer.length / 2, buffer);
  if (length === 0) throwLastError(api, "GetTempPathW");
  if (length > buffer.length / 2) {
    throw new Win32Error(
      "GetTempPathW",
      abi.ERROR_INSUFFICIENT_BUFFER,
      `required ${length} chars exceed the ${buffer.length / 2}-char buffer; nothing was written`,
    );
  }
  return buffer.subarray(0, length * 2).toString("utf16le");
}
