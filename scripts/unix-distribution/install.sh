#!/bin/sh
set -eu

[ "$#" -eq 0 ] || { printf '%s\n' '用法：sh install.sh' >&2; exit 1; }
# A missing kernel flag is not proof of missing hardware support, so warn only.
warn_linux_x64_cpu() {
  case "$(uname -s 2>/dev/null || :):$(uname -m 2>/dev/null || :)" in
    Linux:x86_64) ;;
    *) return 0 ;;
  esac
  [ -r /proc/cpuinfo ] && command -v awk >/dev/null 2>&1 || return 0
  if LC_ALL=C awk -F: '
    /^flags[[:space:]]*:/ && $2 ~ /[^[:space:]]/ {
      found = 1
      if ($2 !~ /(^|[[:space:]])sse4_2([[:space:]]|$)/) missing = 1
    }
    END { if (found && missing) exit 0; exit 1 }
  ' /proc/cpuinfo 2>/dev/null; then
    printf '%s\n' 'Codant 提示：至少一个处理器未报告 SSE4.2，Linux x64 安装包可能无法启动；虚拟机用户请检查虚拟 CPU 配置。' >&2 || :
  fi
  return 0
}
warn_linux_x64_cpu
# This entry uses the runtime bundled with this archive, not a system Node.
bundle=$(CDPATH= cd -P "$(dirname "$0")" && pwd -P) || exit 1
node="$bundle/checker-runtime/runtime/node"
if [ ! -f "$node" ] || [ -L "$node" ] || [ ! -x "$node" ]; then
  printf '%s\n' 'Codant 安装失败：归档缺少可执行的配套 Node 运行时。' >&2
  exit 1
fi
unset NODE_OPTIONS NODE_PATH
if "$node" "$bundle/install.mjs" "$bundle"; then
  exit 0
else
  status=$?
  if [ "$status" -eq 126 ] || [ "$status" -eq 127 ]; then
    printf '%s\n' '无法启动归档内的 Node，请检查系统、CPU 架构和文件执行权限。' >&2
  fi
  exit "$status"
fi
