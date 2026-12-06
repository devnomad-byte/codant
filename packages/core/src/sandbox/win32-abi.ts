/**
 * Win32 ABI 常量（DDD16 T1）：deepseek-harness sandbox-windows-acl/win32-abi.ts
 * + win32-process/abi.ts 逐行对照复刻（x64 已验证值）。
 * 语义红线：GRANT_MASK 排除 WRITE_DAC/WRITE_OWNER 防子进程改 DACL 逃逸。
 */

// ── 进程/Token 访问权 ──
export const PROCESS_QUERY_INFORMATION = 0x0400;
/** CreateProcessAsUserW 需要。 */
export const TOKEN_ASSIGN_PRIMARY = 0x0001;
/** DuplicateTokenEx/CreateRestrictedToken 需要。 */
export const TOKEN_DUPLICATE = 0x0002;
/** 读取 Token 信息需要。 */
export const TOKEN_QUERY = 0x0008;
/** 替换 Token 默认 DACL 需要。 */
export const TOKEN_ADJUST_DEFAULT = 0x0080;

// ── 文件访问掩码 ──
/** 精确的 FILE_GENERIC_WRITE（0x00120116，非 GENERIC_WRITE 的 0x40000000）。 */
export const FILE_GENERIC_WRITE = 0x00120116;
export const DELETE = 0x00010000;
export const FILE_DELETE_CHILD = 0x0040;
export const STANDARD_RIGHTS_WRITE = 0x00020000;
export const WRITE_DAC = 0x00040000;
export const WRITE_OWNER = 0x00080000;

/**
 * GRANT_MASK：授予沙箱进程的写权限掩码（Windows 显示为 "Modify"）。
 * = (FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD) & ~STANDARD_RIGHTS_WRITE
 * = 0x110156。排除 WRITE_DAC/WRITE_OWNER：受限子进程不能改写 DACL
 * 或夺取所有权来放大自己的允许清单。
 */
export const GRANT_MASK =
  (FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD) & ~STANDARD_RIGHTS_WRITE;
/** 受限 Token 默认 DACL 合并用的全访问掩码。 */
export const FILE_ALL_ACCESS = 0x1f01ff;
export const GENERIC_READ = 0x80000000;
export const GENERIC_WRITE = 0x40000000;

// ── CreateRestrictedToken flags（语义红线：三旗连用） ──
export const DISABLE_MAX_PRIVILEGE = 0x1;
export const LUA_TOKEN = 0x4;
export const WRITE_RESTRICTED = 0x8;

// ── Token 信息类 ──
export const TokenGroups = 2;
export const TokenDefaultDacl = 6;

/** 组属性：登录会话 SID 标记（bit31，JS 位运算需 >>>0）。 */
export const SE_GROUP_LOGON_ID = 0xc0000000;

// ── Well-known SID ──
export const WinWorldSid = 1;

// ── ACL 编辑 ──
export const DACL_SECURITY_INFORMATION = 0x00000004;
export const SE_FILE_OBJECT = 1;
export const TRUSTEE_IS_UNKNOWN = 0;
export const TRUSTEE_IS_SID = 0;
export const NO_MULTIPLE_TRUSTEE = 0;
export const GRANT_ACCESS = 1;
export const SET_ACCESS = 2;
export const REVOKE_ACCESS = 4;
export const SUB_CONTAINERS_AND_OBJECTS_INHERIT = 0x3; // OI|CI
export const ACCESS_ALLOWED_ACE_TYPE = 0;
export const INHERITED_ACE = 0x10;

// ── 结构体布局（x64） ──
export const SECURITY_MAX_SID_SIZE = 68;
export const SID_MAX_SUB_AUTHORITIES = 15;
export const SID_AND_ATTRIBUTES_SIZE = 16;
export const TOKEN_GROUPS_OFFSET = 8;
export const EXPLICIT_ACCESS_W_SIZE = 48;
export const TRUSTEE_W_OFFSET = 16;
export const TRUSTEE_W_PTSTRNAME_OFFSET = 24;
export const STARTUPINFOW_SIZE = 104;
export const PROCESS_INFORMATION_SIZE = 24;

// ── 进程/等待/管道 ──
export const STARTF_USESTDHANDLES = 0x00000100;
export const STARTF_USESHOWWINDOW = 0x00000001;
export const SW_HIDE = 0;
export const HANDLE_FLAG_INHERIT = 0x1;
export const INFINITE = 0xffffffff;
export const WAIT_TIMEOUT = 258;
export const CREATE_SUSPENDED = 0x4;
export const CREATE_UNICODE_ENVIRONMENT = 0x400;
export const STD_INPUT_HANDLE = -10;
export const STD_OUTPUT_HANDLE = -11;
export const STD_ERROR_HANDLE = -12;
export const FORMAT_MESSAGE_FROM_SYSTEM = 0x00001000;
export const FORMAT_MESSAGE_IGNORE_INSERTS = 0x00000200;
export const ERROR_SUCCESS = 0;
export const ERROR_INSUFFICIENT_BUFFER = 122;
export const ERROR_BROKEN_PIPE = 109;
export const ERROR_NO_DATA = 232;

// ── Job 对象（kill-on-close 生命周期） ──
export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
export const JobObjectBasicAccountingInformation = 1;
export const JobObjectExtendedLimitInformation = 9;
export const JOBOBJECT_BASIC_ACCOUNTING_SIZE = 48;
export const JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET = 40;
export const JOBOBJECT_EXTENDED_LIMIT_SIZE = 144;
export const JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET = 16;

// ── 文件/锁（ACL 并发互斥） ──
export const FILE_SHARE_READ = 0x00000001;
export const FILE_SHARE_WRITE = 0x00000002;
export const FILE_SHARE_DELETE = 0x00000004;
export const OPEN_ALWAYS = 4;
export const LOCKFILE_EXCLUSIVE_LOCK = 0x2;
export const LOCKFILE_FAIL_IMMEDIATELY = 0x1;
export const MAX_PATH = 260;
/** LocalAlloc：可移动 + 清零（等价 LPTR）。 */
export const LPTR = 0x0040;
