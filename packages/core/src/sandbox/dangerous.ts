import { classifyGitCommand } from "./git-command.js";

/**
 * 危险命令启发式（DDD16 S3）：BANNED_PREFIXES + isDangerousCommand。
 * codex shell-command/command_safety（is_dangerous_command.rs +
 * windows_dangerous_commands.rs）同构复刻：rm 强制旗标 + sudo/env/trap
 * 递归解包 + Windows 结构化检测（cmd 分段 del/rd 强制旗标、PowerShell
 * 删除 cmdlet+-Force、URL+GUI 启动）。
 * 语义红线：破坏形态（force/recursive+quiet）必封；无害形态
 * （del file.txt / Remove-Item x）放行给 L3 沙箱约束。
 */

/**
 * 危险前缀建议清单（codex 照抄+Windows 补充）。
 * 这些是"用户不应该把它们写成 allow 规则"的参考，也是启发式判断的基底。
 */
export const BANNED_PREFIXES: readonly string[] = [
  // Shell 包装（脚本执行=不可静态分析）
  "bash -c",
  "bash -lc",
  "sh -c",
  "sh -lc",
  "zsh -c",
  "zsh -lc",
  "dash -c",
  "fish -c",
  "ksh -c",
  "pwsh -Command",
  "pwsh -EncodedCommand",
  "pwsh -File",
  "pwsh -c",
  "pwsh -e",
  "pwsh -ec",
  "pwsh -f",
  "powershell -Command",
  "powershell -EncodedCommand",
  "powershell -File",
  "powershell -c",
  "cmd /c",
  "cmd /k",
  "cmd.exe /c",
  "cmd.exe /k",
  // 解释器 -e/-c（一行代码=不可静态分析；codex BANNED_PREFIX_SUGGESTIONS 对齐补充）
  "python -c",
  "python -",
  "python3 -c",
  "python3 -",
  "python -m",
  "python3 -m",
  "node -e",
  "node --eval",
  "node -p",
  "node --print",
  "nodejs -e",
  "ruby -e",
  "perl -e",
  "perl -M",
  "deno eval",
  "deno run",
  "bun -e",
  "bun run",
  "lua -e",
  "julia -e",
  "php -r",
  "Rscript",
  // 包管理器脚本执行（scripts=任意代码）
  "npm run",
  "pnpm run",
  "yarn run",
  // 系统命令执行
  "osascript",
  "sudo",
  "su",
  "doas",
  "pkexec",
  // 文件销毁
  "rm -f",
  "rm -rf",
  "rm -fr",
  "rm -r",
  "rmdir",
  "unlink",
  "shred",
  "srm",
  // Git 危险子命令
  "git push --force",
  "git push -f",
  "git reset --hard",
  "git clean -f",
  "git clean -fd",
  "git checkout -- .",
  "git filter-branch",
  "git reflog expire",
  // 网络工具（外传数据风险）
  "curl",
  "wget",
  "nc",
  "ncat",
  "socat",
  "telnet",
  "ftp",
  // 磁盘/分区（Windows）
  "format",
  "reg",
  "regedit",
  "bcdedit",
  "diskpart",
  "cipher /w",
  // 进程管理
  "kill",
  "killall",
  "pkill",
  "taskkill",
  "kill -9",
  "kill -KILL",
  // 特权提升（macOS）
  "open",
  "open -a",
  "launchctl",
  "defaults write",
  // Docker/容器逃逸
  "docker exec",
  "docker run --privileged",
  "docker run -v /:",
  // macOS AppleScript
  "osascript -e",
  "osascript -l",
  // sed/awk 原地写入（可能损坏文件）
  "sed -i",
  "awk -i inplace",
  // chmod/chown 提权
  "chmod 777",
  "chmod +s",
  "chown",
  "chgrp",
];

/**
 * 检查命令是否危险（启发式）。
 * codex is_dangerous_command 同构：检测 rm -f/rf 标志 + sudo/env 递归解包。
 */
/**
 * git 子命令结构化拦截（DDD28 B）：前缀法分不清 `git push`（放行走审批）与
 * `git push --force --quiet origin main`（危险）——按参数位置精确判定。
 */
export function isDangerousGitCommand(argv: readonly string[]): boolean {
  return classifyGitCommand(argv) === "dangerous";
}

export function isDangerousCommand(argv: readonly string[], depth = 0): boolean {
  const git = classifyGitCommand(argv);
  // Unknown Git wrappers must still satisfy the existing general prohibitions.
  if (git !== undefined && git !== "unknown") return git === "dangerous";
  if (depth > 8) return false; // 递归解包深度上限（codex wrapper_depth 同款）
  const stripped = stripEnv(argv);
  const first = stripped[0];
  if (first === undefined) return false;
  const base = basename(first);

  // sudo/env/nohup/nice 包装→递归解包
  if (base === "sudo" || base === "env" || base === "nohup" || base === "nice") {
    return isDangerousCommand(stripped.slice(1), depth + 1);
  }

  // rm 检测：--force 或短旗标含 f（-f/-rf/-fr/-ef…）；-- 之后的参数是文件名
  // 不再是旗标（codex rm_args_include_force_option 同款：take_while != "--"）。
  if (base === "rm") {
    for (const arg of stripped.slice(1)) {
      if (arg === "--") break;
      if (arg === "--force") return true;
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("f")) {
        return true;
      }
    }
    return false;
  }

  // trap 'action' SIGNAL：action 是 shell 源码——按危险模式检查
  // （codex dangerous_command_match_for_trap 同款；防 trap 延迟触发 rm -rf）
  if (base === "trap") {
    const action = stripped.slice(1).find((arg) => !arg.startsWith("-"));
    if (action !== undefined && /rm\s+(-[a-z]*f|--force)|mkfs|shred|dd\s+if=/u.test(action)) {
      return true;
    }
  }

  // shell 包装：bash -c "..." → 脚本=不可静态分析
  if (base === "bash" || base === "sh" || base === "zsh") {
    if (stripped.includes("-c") || stripped.includes("-lc")) return true;
  }

  // Windows 结构化检测（codex windows_dangerous_commands.rs 同构）：
  // cmd 分段 del/rd 强制旗标、PowerShell 删除 cmdlet+-Force、URL+GUI 启动。
  if (isDangerousCommandWindows(stripped)) return true;

  // 直接在 BANNED_PREFIX 里查前缀
  const joined = stripped.join(" ");
  for (const banned of BANNED_PREFIXES) {
    if (joined.startsWith(banned)) return true;
  }

  // PowerShell 危险 cmdlet
  if (base === "powershell" || base === "pwsh") {
    return stripped.some((arg) => arg.includes("Invoke-Expression") || arg.includes("IEX"));
  }

  return false;
}

// ── Windows 结构化危险检测（codex windows_dangerous_commands.rs 复刻） ──

/** PowerShell 删除类 cmdlet（含别名）。 */
const POWERSHELL_DELETE_CMDLETS: readonly string[] = [
  "remove-item",
  "ri",
  "rm",
  "del",
  "erase",
  "rd",
  "rmdir",
];

/** 浏览器可执行名（URL+浏览器=钓鱼/外逃向量）。 */
const BROWSER_EXECUTABLES: readonly string[] = [
  "chrome",
  "chrome.exe",
  "msedge",
  "msedge.exe",
  "firefox",
  "firefox.exe",
  "iexplore",
  "iexplore.exe",
];

function eqIgnoreCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** token 是否形如 URL（剥 PowerShell 标点后 http(s):// 或 www. 开头）。 */
function looksLikeUrl(token: string): string | undefined {
  const stripped = token.replace(/^[\s"'(]+/u, "").replace(/[\s;)]+$/u, "");
  const index = stripped.search(/https?:\/\//iu);
  if (index >= 0) return stripped.slice(index);
  if (/^www\.[^\s]+/iu.test(stripped)) return stripped;
  return undefined;
}

function argsHaveUrl(args: readonly string[]): boolean {
  return args.some((arg) => looksLikeUrl(arg) !== undefined);
}

/** 拆 cmd 内嵌操作符：`echo hi&del` → ["echo hi", "&", "del"]。 */
function splitEmbeddedCmdOperators(token: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charAt(i);
    if (ch === "&" || ch === "|") {
      if (i > start) parts.push(token.slice(start, i));
      const doubled = token.charAt(i + 1) === ch;
      parts.push(doubled ? ch + ch : ch);
      if (doubled) i += 1;
      start = i + 1;
    }
  }
  if (start < token.length) parts.push(token.slice(start));
  return parts.filter((part) => part.trim().length > 0);
}

/** PowerShell 删除 cmdlet + -Force 同段检测（codex has_force_delete_cmdlet 同构）。 */
function hasForceDeleteCmdlet(tokens: readonly string[]): boolean {
  const segSeps = /[;|&\n\r\t]/u;
  const softSeps = /[{}()[\],;]/u;
  const segments: string[][] = [[]];
  const current = (): string[] => segments[segments.length - 1] ?? [];
  for (const token of tokens) {
    for (const ch of token) {
      if (segSeps.test(ch) && current().length > 0) {
        segments.push([]);
      }
    }
    for (const atom of token.split(softSeps)) {
      const trimmed = atom.trim();
      if (trimmed.length > 0) current().push(trimmed);
    }
  }
  return segments.some((segment) => {
    let hasDelete = false;
    let hasForce = false;
    for (const atom of segment) {
      if (POWERSHELL_DELETE_CMDLETS.some((cmd) => eqIgnoreCase(atom, cmd))) hasDelete = true;
      if (eqIgnoreCase(atom, "-force") || atom.toLowerCase().startsWith("-force:")) hasForce = true;
    }
    return hasDelete && hasForce;
  });
}

/** Windows 三入口结构化检测：PowerShell / cmd / 直接 GUI 启动。 */
export function isDangerousCommandWindows(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const exe = argv[0] ?? "";
  const base = basename(exe);
  const rest = argv.slice(1);

  if (isPowerShellExecutable(base)) {
    // -Command/-c 体做尽力分词（非完整 PS 解析；codex shlex 同款定位）。
    const body = rest.join(" ");
    const words = body
      .split(/\s+/u)
      .map((word) => word.replace(/^['"]+/u, "").replace(/['"]+$/u, ""))
      .filter((word) => word.length > 0);
    if (isDangerousPowerShellWords(words)) return true;
  }

  if (base === "cmd" || base === "cmd.exe") {
    if (isDangerousCmd(rest)) return true;
  }

  return isDirectGuiLaunch(base, rest);
}

function isPowerShellExecutable(base: string): boolean {
  return ["powershell", "powershell.exe", "pwsh", "pwsh.exe"].includes(base.toLowerCase());
}

function isDangerousPowerShellWords(words: readonly string[]): boolean {
  const lowered = words.map((word) => word.toLowerCase());
  const hasUrl = argsHaveUrl(words);

  if (
    hasUrl &&
    lowered.some(
      (word) =>
        ["start-process", "start", "saps", "invoke-item", "ii"].includes(word) ||
        word.includes("start-process") ||
        word.includes("invoke-item"),
    )
  ) {
    return true;
  }
  if (
    hasUrl &&
    lowered.some((word) => word.includes("shellexecute") || word.includes("shell.application"))
  ) {
    return true;
  }
  const first = lowered[0] ?? "";
  if (
    first === "rundll32" &&
    hasUrl &&
    lowered.some((word) => word.includes("url.dll,fileprotocolhandler"))
  ) {
    return true;
  }
  if (first === "mshta" && hasUrl) return true;
  if (BROWSER_EXECUTABLES.includes(first) && hasUrl) return true;
  if ((first === "explorer" || first === "explorer.exe") && hasUrl) return true;

  return hasForceDeleteCmdlet(lowered);
}

/** cmd /c 体：找 /c 后的命令段（内嵌操作符拆分），逐段查危险形态。 */
function isDangerousCmd(rest: readonly string[]): boolean {
  let index = 0;
  let body: string[] | undefined;
  for (; index < rest.length; index += 1) {
    const lower = (rest[index] ?? "").toLowerCase();
    if (lower === "/c" || lower === "/r" || lower === "-c") {
      body = rest.slice(index + 1);
      break;
    }
    if (lower.startsWith("/")) continue;
    return false; // /c 前的未知 token → 放弃结构化判定
  }
  if (body === undefined || body.length === 0) return false;

  const cmdTokens = body.length === 1 ? splitEmbeddedCmdOperators(body[0] ?? "") : body;
  const tokens = cmdTokens.flatMap((token) => splitEmbeddedCmdOperators(token));
  const separators = ["&", "&&", "|", "||"];
  let segment: string[] = [];
  const checkSegment = (): boolean => {
    if (segment.length === 0) return false;
    const cmd = segment[0] ?? "";
    // `cmd /c start https://…` 的 ShellExecute 路径。
    if (eqIgnoreCase(cmd, "start") && argsHaveUrl(segment)) return true;
    // 强制删除：del /f、erase /f。
    if (
      (eqIgnoreCase(cmd, "del") || eqIgnoreCase(cmd, "erase")) &&
      segment.some((arg) => eqIgnoreCase(arg, "/f"))
    ) {
      return true;
    }
    // 递归删目录：rd /s /q、rmdir /s /q（两者都要）。
    if (
      (eqIgnoreCase(cmd, "rd") || eqIgnoreCase(cmd, "rmdir")) &&
      segment.some((arg) => eqIgnoreCase(arg, "/s")) &&
      segment.some((arg) => eqIgnoreCase(arg, "/q"))
    ) {
      return true;
    }
    return false;
  };
  for (const token of tokens) {
    if (separators.includes(token)) {
      if (checkSegment()) return true;
      segment = [];
    } else {
      segment.push(token);
    }
  }
  return checkSegment();
}

/** 直接 GUI 启动（explorer/mshta/rundll32/浏览器 + URL）。 */
function isDirectGuiLaunch(base: string, rest: readonly string[]): boolean {
  const lowered = base.toLowerCase();
  if ((lowered === "explorer" || lowered === "explorer.exe") && argsHaveUrl(rest)) return true;
  if ((lowered === "mshta" || lowered === "mshta.exe") && argsHaveUrl(rest)) return true;
  if (
    (lowered === "rundll32" || lowered === "rundll32.exe") &&
    rest.some((arg) => arg.toLowerCase().includes("url.dll,fileprotocolhandler")) &&
    argsHaveUrl(rest)
  ) {
    return true;
  }
  if (BROWSER_EXECUTABLES.includes(lowered) && argsHaveUrl(rest)) return true;
  return false;
}

function stripEnv(argv: readonly string[], depth = 0): string[] {
  if (depth >= 8) return [...argv];
  const first = argv[0];
  if (first !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
    return stripEnv(argv.slice(1), depth + 1);
  }
  return [...argv];
}

function basename(path: string): string {
  return path.split(/[/\\]/).at(-1) ?? path;
}
