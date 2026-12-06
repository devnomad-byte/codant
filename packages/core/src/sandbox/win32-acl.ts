/**
 * ACL 编辑（DDD16 T5）：deepseek-harness sandbox-windows-acl/acl.ts 复刻。
 * SetEntriesInAclW + SetNamedSecurityInfoW 在目录 DACL 上授予/回收
 * capability SID；每次 API 调用都检查并以 API 名+精确 Win32 码+路径报告。
 *
 * 并发：授予是针对目录当前 DACL 的读-合并-写，整个序列跑在按路径的
 * LockFileEx 排他锁下（withPathLock），并发沙箱实例不会互相覆盖 ACE。
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import * as abi from "./win32-abi.js";
import {
  allocOverlapped,
  allocPtrSlot,
  decodePtr,
  decodeUint16At,
  decodeUint32At,
  decodeUint8At,
  getTempPath,
  isInvalidHandle,
  isNullPtr,
  ptrAddress,
  sameSidAt,
  throwLastError,
  throwWin32,
} from "./win32-ffi.js";
import type { NativePtr, Win32Ffi } from "./win32-ffi.js";

/**
 * 打包一个 EXPLICIT_ACCESS_W（48 字节，x64 布局）：
 * perms@0, mode@4, inheritance@8, Trustee@16{ pMultipleTrustee@16,
 * MultipleTrusteeOperation@24, TrusteeForm@28, TrusteeType@32, ptstrName@40 }。
 * REVOKE_ACCESS 时 permissions 传 0（移除受托方的一切 ACE）。
 */
export function buildExplicitAccess(sidPtr: NativePtr, mode: number, permissions: number): Buffer {
  const entry = Buffer.alloc(abi.EXPLICIT_ACCESS_W_SIZE);
  entry.writeUInt32LE(permissions, 0);
  entry.writeUInt32LE(mode, 4);
  entry.writeUInt32LE(abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT, 8); // OI|CI
  entry.writeUInt32LE(abi.NO_MULTIPLE_TRUSTEE, 24);
  entry.writeUInt32LE(abi.TRUSTEE_IS_SID, 28);
  entry.writeUInt32LE(abi.TRUSTEE_IS_UNKNOWN, 32);
  entry.writeBigUInt64LE(ptrAddress(sidPtr), 40); // ptstrName = capability SID
  return entry;
}

/**
 * 每个受保护路径一把锁文件：`<GetTempPathW()>\codant-acl-locks\
 * <sha256(小写路径) 前 16 hex>.lock`。锁根从 GetTempPathW 派生（绝不
 * 从 runner argv 派生），小写化把 Windows 大小写不敏感的路径拼写收敛
 * 到同一把锁。
 */
export function lockFilePath(api: Win32Ffi, path: string): string {
  const digest = createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 16);
  return join(getTempPath(api), "codant-acl-locks", `${digest}.lock`);
}

/**
 * 持按路径排他锁执行 action：CreateFileW（OPEN_ALWAYS，共享读写但
 * 不共享删除——可删除的锁文件会在持有者下被删掉重建，让两个进程
 * 持有"同一把"锁）→ 单字节 LockFileEx 排他 → UnlockFileEx + CloseHandle。
 * fail-closed：开锁/解锁/关闭失败照抛；action 失败仍解锁（尽力）并
 * 重抛原错误。
 */
export function withPathLock<T>(api: Win32Ffi, path: string, action: () => T): T {
  const lockPath = lockFilePath(api, path);
  mkdirSync(dirname(lockPath), { recursive: true });
  const handle = api.createFileW(
    lockPath,
    abi.GENERIC_READ | abi.GENERIC_WRITE,
    abi.FILE_SHARE_READ | abi.FILE_SHARE_WRITE,
    null,
    abi.OPEN_ALWAYS,
    0,
    null,
  );
  if (isInvalidHandle(handle)) throwLastError(api, "CreateFileW", lockPath);
  const overlapped = allocOverlapped(); // 保持清零：offset 0, hEvent NULL
  if (api.lockFileEx(handle, abi.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, overlapped) === 0) {
    const win32Code = api.getLastError();
    api.closeHandle(handle); // 锁失败路径尽力关闭
    throwWin32(api, "LockFileEx", win32Code, lockPath);
  }

  let result: T;
  try {
    result = action();
  } catch (error) {
    // action 失败路径的尽力释放：清理失败不得掩盖 action 的错误。
    api.unlockFileEx(handle, 0, 1, 0, overlapped);
    api.closeHandle(handle);
    throw error;
  }
  if (api.unlockFileEx(handle, 0, 1, 0, overlapped) === 0) {
    const win32Code = api.getLastError();
    api.closeHandle(handle); // 解锁失败路径尽力关闭
    throwWin32(api, "UnlockFileEx", win32Code, lockPath);
  }
  if (api.closeHandle(handle) === 0) throwLastError(api, "CloseHandle", `lock file ${lockPath}`);
  return result;
}

/**
 * 经 GetNamedSecurityInfoW 读目录当前显式 DACL。
 * 分配契约：返回的 ACL 指针位于安全描述符分配内部——只能
 * LocalFree 描述符，且必须在 SetEntriesInAclW 消费完 ACL 之后；
 * 直接释放 ACL 指针本身会损坏堆（实证教训）。
 */
function readCurrentDacl(
  api: Win32Ffi,
  path: string,
): { oldAcl: NativePtr | null; descriptor: NativePtr | null } {
  const ownerSlot = allocPtrSlot();
  const groupSlot = allocPtrSlot();
  const daclSlot = allocPtrSlot();
  const saclSlot = allocPtrSlot();
  const descriptorSlot = allocPtrSlot();
  const readResult = api.getNamedSecurityInfoW(
    path,
    abi.SE_FILE_OBJECT,
    abi.DACL_SECURITY_INFORMATION,
    ownerSlot,
    groupSlot,
    daclSlot,
    saclSlot,
    descriptorSlot,
  );
  if (readResult !== abi.ERROR_SUCCESS) throwWin32(api, "GetNamedSecurityInfoW", readResult, path);
  return { oldAcl: decodePtr(daclSlot), descriptor: decodePtr(descriptorSlot) };
}

/**
 * grantWrite/revokeWrite 的共享尾部：把 entry 合并进 oldAcl
 * （null = 尚无显式 DACL，SetEntriesInAclW 从零构建），应用前释放
 * 描述符，应用后释放合并 ACL——逐调用检查并以调用方标签报告。
 */
function mergeAndApply(
  api: Win32Ffi,
  path: string,
  entry: Buffer,
  oldAcl: NativePtr | null,
  descriptor: NativePtr | null,
  label: string,
): void {
  const newAclSlot = allocPtrSlot();
  const mergeResult = api.setEntriesInAclW(1, entry, oldAcl, newAclSlot);
  if (mergeResult !== abi.ERROR_SUCCESS) {
    if (descriptor !== null) api.localFree(descriptor); // 连 ACL 块一起释放
    throwWin32(api, "SetEntriesInAclW", mergeResult, `${label}(${path})`);
  }
  const newAcl = decodePtr(newAclSlot);
  if (newAcl === null) {
    if (descriptor !== null) api.localFree(descriptor);
    throwWin32(api, "SetEntriesInAclW", api.getLastError(), `${label}(${path}): null new ACL`);
  }

  // 描述符块（含 oldAcl）在合并后死亡——应用前释放。
  const freedDescriptor = descriptor !== null ? api.localFree(descriptor) : null;
  const applyResult = api.setNamedSecurityInfoW(
    path,
    abi.SE_FILE_OBJECT,
    abi.DACL_SECURITY_INFORMATION,
    null,
    null,
    newAcl,
    null,
  );
  const freedNew = api.localFree(newAcl);
  if (applyResult !== abi.ERROR_SUCCESS)
    throwWin32(api, "SetNamedSecurityInfoW", applyResult, `${label}(${path})`);
  if (freedDescriptor !== null && !isNullPtr(freedDescriptor))
    throwLastError(api, "LocalFree", `${label}(${path}) descriptor`);
  if (!isNullPtr(freedNew)) throwLastError(api, "LocalFree", `${label}(${path}) new ACL`);
}

/**
 * 显式 DACL 是否已带本模块会添加的精确写授予（Allow ACE、OI|CI 继承、
 * GRANT_MASK、capability SID）。全部字段经偏移读取——ACE 的 SID 是
 * 内联的（4 字节掩码之后嵌入 ACE 结构，没有指针可读；读指针得到垃圾
 * 地址并会让 EqualSid 崩溃，gdb 实证），经有界偏移读与 capability SID
 * 逐字段比较（sameSidAt）。畸形头部读作"无精确授予"，调用方回落到
 * 合并-应用路径（那里才有健壮的失败处理）。
 */
export function hasExactGrant(oldAcl: NativePtr, sidPtr: NativePtr): boolean {
  const aclSize = decodeUint16At(oldAcl, 2);
  const aceCount = decodeUint16At(oldAcl, 4);
  if (aclSize < 8 || aclSize > 1_048_576) return false; // 不可信：回落合并路径
  let offset = 8; // 首个 ACE 跟在 8 字节 ACL 头之后
  for (let index = 0; index < aceCount; index += 1) {
    // ACE_HEADER: AceType@0, AceFlags@1, AceSize@2(WORD)；
    // ACCESS_ALLOWED_ACE: Mask@4, 内联 SID@8。
    const aceSize = decodeUint16At(oldAcl, offset + 2);
    if (aceSize < 8 || offset + aceSize > aclSize) return false; // 不可信：回落合并路径
    const exact =
      decodeUint8At(oldAcl, offset) === abi.ACCESS_ALLOWED_ACE_TYPE &&
      decodeUint8At(oldAcl, offset + 1) === abi.SUB_CONTAINERS_AND_OBJECTS_INHERIT &&
      decodeUint32At(oldAcl, offset + 4) === abi.GRANT_MASK;
    if (exact && sameSidAt(oldAcl, offset + 8, sidPtr, 0)) return true;
    offset += aceSize;
  }
  return false;
}

/**
 * 在 path 上向 capability SID 授予 GRANT_MASK（Write+Delete，Windows
 * 显示 "Modify"），继承到子容器与子对象。幂等：当前显式 DACL 已带
 * 精确 ACE（上一会话存活的常驻授予）时跳过 SetNamedSecurityInfoW
 * ——否则会把相同 ACE 向整棵树重传播（积极继承；大 workspace 分钟级）。
 * 否则读-合并-写：新 ACE 合并进当前显式 DACL（既有显式 ACE 存活）。
 * 跑在按路径锁下。目录须为调用方所有（所有者隐式 WRITE_DAC）。
 */
export function grantWrite(api: Win32Ffi, path: string, sidPtr: NativePtr): void {
  withPathLock(api, path, () => {
    const { oldAcl, descriptor } = readCurrentDacl(api, path);
    if (oldAcl !== null && hasExactGrant(oldAcl, sidPtr)) {
      // 精确 ACE 已在：释放描述符即全部操作。
      if (descriptor !== null) {
        const freed = api.localFree(descriptor);
        if (!isNullPtr(freed)) throwLastError(api, "LocalFree", `grantWrite(${path}) descriptor`);
      }
      return;
    }
    mergeAndApply(
      api,
      path,
      buildExplicitAccess(sidPtr, abi.GRANT_ACCESS, abi.GRANT_MASK),
      oldAcl,
      descriptor,
      "grantWrite",
    );
  });
}

/**
 * 从目录 DACL 移除 capability SID 的一切 ACE（REVOKE_ACCESS 合并——
 * 其他条目保留）。返回是否尝试了 ACE 移除（目录根本没有 DACL 时 false）。
 * 跑在按路径锁下；描述符/ACL 分配契约见 readCurrentDacl。
 */
export function revokeWrite(api: Win32Ffi, path: string, sidPtr: NativePtr): boolean {
  return withPathLock(api, path, () => {
    const { oldAcl, descriptor } = readCurrentDacl(api, path);
    if (oldAcl === null) {
      if (descriptor !== null) {
        const freed = api.localFree(descriptor);
        if (!isNullPtr(freed)) throwLastError(api, "LocalFree", `revokeWrite(${path}) descriptor`);
      }
      return false;
    }
    mergeAndApply(
      api,
      path,
      buildExplicitAccess(sidPtr, abi.REVOKE_ACCESS, 0),
      oldAcl,
      descriptor,
      "revokeWrite",
    );
    return true;
  });
}
