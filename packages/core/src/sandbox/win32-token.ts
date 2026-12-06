/**
 * 受限 Token 构造（DDD16 T3）：deepseek-harness sandbox-windows-acl/token.ts 复刻。
 * 打开当前进程 Token → 提取登录 SID → 造 well-known SID → 以
 * DISABLE_MAX_PRIVILEGE|LUA_TOKEN|WRITE_RESTRICTED 三旗连用调
 * CreateRestrictedToken → 把限制 SID 的全访问 ACE 合并进默认 DACL。
 * 每个 API 调用都检查：任何失败抛出 API 名与精确 Win32 错误码——
 * 绝不静默地以完整权限 Token 运行子进程（fail-closed 红线）。
 */
import * as abi from "./win32-abi.js";
import {
  allocBytes,
  allocPtrSlot,
  allocUint32,
  decodePtr,
  decodePtrAt,
  decodeUint32,
  encodeUint32,
  isNullPtr,
  ptrAddress,
  throwLastError,
  throwWin32,
} from "./win32-ffi.js";
import type { NativePtr, Win32Ffi } from "./win32-ffi.js";
import { buildExplicitAccess } from "./win32-acl.js";

/**
 * 打开当前进程的访问 Token（CreateRestrictedToken 所需权限集）。
 * 经真实 OpenProcess 句柄获取（GetCurrentProcess 伪句柄对 koffi 不可寻址）。
 */
export function openCurrentProcessToken(api: Win32Ffi): NativePtr {
  const processHandle = api.openProcess(abi.PROCESS_QUERY_INFORMATION, 0, process.pid);
  if (isNullPtr(processHandle)) throwLastError(api, "OpenProcess", `pid ${process.pid}`);

  const tokenSlot = allocPtrSlot();
  const opened = api.openProcessToken(
    processHandle,
    abi.TOKEN_QUERY | abi.TOKEN_DUPLICATE | abi.TOKEN_ADJUST_DEFAULT | abi.TOKEN_ASSIGN_PRIMARY,
    tokenSlot,
  );
  if (opened === 0) {
    const win32Code = api.getLastError();
    api.closeHandle(processHandle); // 错误路径尽力关闭
    throwWin32(api, "OpenProcessToken", win32Code, `pid ${process.pid}`);
  }
  if (api.closeHandle(processHandle) === 0)
    throwLastError(api, "CloseHandle", "OpenProcess process handle");
  const token = decodePtr(tokenSlot);
  if (token === null) throwWin32(api, "OpenProcessToken", api.getLastError(), "null token handle");
  return token;
}

/**
 * 找到并复制 Token 的登录会话 SID（S-1-5-5-x-y，属性 SE_GROUP_LOGON_ID）。
 * 受限 Token 需要它访问 WinSta0/桌面等每登录对象。
 */
export function findLogonSid(api: Win32Ffi, token: NativePtr): NativePtr {
  const neededSlot = allocUint32();
  api.getTokenInformation(token, abi.TokenGroups, null, 0, neededSlot); // 预期以 ERROR_INSUFFICIENT_BUFFER 失败
  const needed = decodeUint32(neededSlot);
  if (needed === 0) throwLastError(api, "GetTokenInformation", "TokenGroups size query");
  if (needed < abi.TOKEN_GROUPS_OFFSET) {
    throwWin32(
      api,
      "GetTokenInformation",
      api.getLastError(),
      `implausible TokenGroups size ${needed}`,
    );
  }

  const groups = Buffer.alloc(needed);
  if (api.getTokenInformation(token, abi.TokenGroups, groups, groups.length, neededSlot) === 0) {
    throwLastError(api, "GetTokenInformation", "TokenGroups");
  }
  const groupCount = groups.readUInt32LE(0);
  for (let index = 0; index < groupCount; index += 1) {
    const sidPtr = decodePtrAt(
      groups,
      abi.TOKEN_GROUPS_OFFSET + index * abi.SID_AND_ATTRIBUTES_SIZE,
    );
    const attributes = groups.readUInt32LE(
      abi.TOKEN_GROUPS_OFFSET + index * abi.SID_AND_ATTRIBUTES_SIZE + 8,
    );
    // >>>0：JS 位与是有符号 32 位，SE_GROUP_LOGON_ID 的 bit31 置位。
    const isLogonId = (attributes & abi.SE_GROUP_LOGON_ID) >>> 0 === abi.SE_GROUP_LOGON_ID >>> 0;
    if (sidPtr === null || !isLogonId) continue;
    const sidLength = api.getLengthSid(sidPtr);
    if (sidLength === 0) throwLastError(api, "GetLengthSid", `logon SID group ${index}`);
    const copy = allocBytes(sidLength);
    if (api.copySid(sidLength, copy, sidPtr) === 0)
      throwLastError(api, "CopySid", `logon SID group ${index}`);
    return copy;
  }
  throw new Error(
    `CreateRestrictedToken prerequisite failed: no logon SID found among ${groupCount} token groups`,
  );
}

/** 造一个 well-known SID（68 字节缓冲）并断言其有效性。 */
export function makeWellKnownSid(api: Win32Ffi, type: number): NativePtr {
  const sid = allocBytes(abi.SECURITY_MAX_SID_SIZE);
  const sizeSlot = allocUint32();
  encodeUint32(sizeSlot, abi.SECURITY_MAX_SID_SIZE);
  if (api.createWellKnownSid(type, null, sid, sizeSlot) === 0) {
    throwLastError(api, "CreateWellKnownSid", `type ${type}`);
  }
  if (api.isValidSid(sid) === 0)
    throwLastError(api, "IsValidSid", `CreateWellKnownSid type ${type}`);
  return sid;
}

/**
 * 把 sidPtr 的全访问 allow ACE 合并进 Token 的默认 DACL——Token 持有者
 * 新建的每个对象（不带显式安全描述符时）都取这个 DACL。受限 Token 原样
 * 继承用户默认 DACL，其中不点名任何限制 SID：新建匿名管道（子进程
 * stdio）会在写 pass-2 检查时被拒（ERROR_ACCESS_DENIED；Node 表现为
 * spawn EPERM），打断所有管道 stdio 孙进程。合并的 ACE 点名一个限制
 * SID，让新对象自身的 DACL 通过 pass-2，同时对象创建仍受父容器 DACL
 * 把关（授予树之外依然不可创建）。
 */
export function setTokenDefaultDaclGrant(api: Win32Ffi, token: NativePtr, sidPtr: NativePtr): void {
  const neededSlot = allocUint32();
  api.getTokenInformation(token, abi.TokenDefaultDacl, null, 0, neededSlot); // 预期失败以取尺寸
  const needed = decodeUint32(neededSlot);
  if (needed === 0) throwLastError(api, "GetTokenInformation", "TokenDefaultDacl size query");
  const buffer = Buffer.alloc(needed);
  if (
    api.getTokenInformation(token, abi.TokenDefaultDacl, buffer, buffer.length, neededSlot) === 0
  ) {
    throwLastError(api, "GetTokenInformation", "TokenDefaultDacl");
  }
  const currentDacl = decodePtrAt(buffer, 0);
  if (currentDacl === null) {
    throw new Error("setTokenDefaultDaclGrant: the token carries no default DACL to extend");
  }
  const newDaclSlot = allocPtrSlot();
  const result = api.setEntriesInAclW(
    1,
    buildExplicitAccess(sidPtr, abi.GRANT_ACCESS, abi.FILE_ALL_ACCESS),
    currentDacl,
    newDaclSlot,
  );
  if (result !== abi.ERROR_SUCCESS)
    throwWin32(api, "SetEntriesInAclW", result, "default DACL merge");
  const newDacl = decodePtr(newDaclSlot);
  if (newDacl === null) throwWin32(api, "SetEntriesInAclW", result, "null merged default DACL");
  // TOKEN_DEFAULT_DACL { PACL DefaultDacl; } —— 结构体就是指针本身；
  // SetTokenInformation 返回前复制 ACL。
  const info = Buffer.alloc(8);
  info.writeBigUInt64LE(newDacl, 0);
  if (api.setTokenInformation(token, abi.TokenDefaultDacl, info, info.length) === 0) {
    const win32Code = api.getLastError();
    api.localFree(newDacl);
    throwWin32(api, "SetTokenInformation", win32Code, "TokenDefaultDacl");
  }
  api.localFree(newDacl);
}

/** 打包 SID_AND_ATTRIBUTES[count]（16 字节步长；Attributes 恒 0）。 */
export function buildRestrictingSids(sids: readonly NativePtr[]): Buffer {
  const buffer = Buffer.alloc(abi.SID_AND_ATTRIBUTES_SIZE * sids.length);
  sids.forEach((sid, index) => {
    buffer.writeBigUInt64LE(ptrAddress(sid), abi.SID_AND_ATTRIBUTES_SIZE * index);
  });
  return buffer;
}

/** 进入每个受限 Token 限制列表的 well-known SID 集。 */
export interface RestrictingSidSet {
  world: NativePtr;
}

/**
 * 以模式选定的限制列表造写受限 Token（Win11 实证可用）：
 *  - read-only：       [登录 SID, EVERYONE]
 *  - workspace-write： [登录 SID, EVERYONE, workspace SID, 可选 temp SID]
 *
 * 登录 SID + EVERYONE 保命组两模式共享：缺了它们早期 DLL 初始化以
 * 0xC0000142 死亡、CNG（\Device\CNG 写受托方）崩溃。写 SID 只进
 * workspace-write——read-only 不带写 SID，早前 workspace-write 时期
 * 留下的常驻授予 ACE（/permission 模式降级或崩溃恢复会话）在
 * read-only 下保持惰性：WRITE_RESTRICTED 的 pass-2 只授予限制列表
 * 所载。Everyone 自身的环境授予仍是文档化的部分边界。
 * Authenticated Users 不进任何列表：CIM/WMI 不可用（0x80041003），
 * 且 C:\ 根树创建逃逸（常驻 AU:(AD) 等继承 ACE）被双向关闭。
 * INTERACTIVE/LOCAL 同样缺席：宿主 Public 树授予 INTERACTIVE 写。
 * FAIL-CLOSED：任何失败抛出——绝不无限制生成。
 */
export function createRestrictedToken(
  api: Win32Ffi,
  currentToken: NativePtr,
  logonSid: NativePtr,
  writeSids: readonly NativePtr[],
  known: RestrictingSidSet,
  mode: "read-only" | "workspace-write",
): NativePtr {
  const restricting =
    mode === "read-only"
      ? [logonSid, known.world]
      : writeSids.length === 0
        ? (() => {
            throw new Error(
              "createRestrictedToken: workspace-write restricting list requires at least one write SID",
            );
          })()
        : [logonSid, known.world, ...writeSids];
  const restrictingSids = buildRestrictingSids(restricting);
  const tokenSlot = allocPtrSlot();
  const created = api.createRestrictedToken(
    currentToken,
    abi.DISABLE_MAX_PRIVILEGE | abi.LUA_TOKEN | abi.WRITE_RESTRICTED,
    0,
    null, // 不禁用任何 SID
    0,
    null, // 不删除任何特权（DISABLE_MAX_PRIVILEGE 已全禁）
    restricting.length,
    restrictingSids,
    tokenSlot,
  );
  if (created === 0) {
    throwLastError(api, "CreateRestrictedToken", `restricting SIDs: ${restricting.length}`);
  }
  const token = decodePtr(tokenSlot);
  if (token === null)
    throwWin32(api, "CreateRestrictedToken", api.getLastError(), "null token handle");
  return token;
}
