#!/bin/sh
# Version-specific Codant launcher. It never selects code from the workspace.
set -eu

fail() { printf 'Codant 启动失败：%s\n' "$1" >&2; exit 1; }
[ -n "${HOME:-}" ] || fail 'HOME 未设置。'
home=$(CDPATH= cd -P "$HOME" && pwd -P) || fail '无法访问 HOME。'
installation=$(CDPATH= cd -P "$(dirname "$0")" && pwd -P) || fail '无法访问所选版本。'
program="$installation/codant"
[ ! -L "$program" ] && [ -f "$program" ] && [ -x "$program" ] || fail '所选程序不存在或不可执行。'

# Preserve exec and its signals even when the kernel does not report the flag.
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

interactive() {
  named=false
  [ "$#" -gt 0 ] || return 0
  case "$1" in
    chat|resume) named=true; shift ;;
    -*) ;;
    *) return 1 ;;
  esac
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --mode)
        shift
        [ "$#" -gt 0 ] || return 1
        case "$1" in plan|confirm|auto|full) ;; *) return 1 ;; esac ;;
      --mode=*)
        case "${1#--mode=}" in plan|confirm|auto|full) ;; *) return 1 ;; esac ;;
      --no-animation|--ascii) ;;
      -c|--continue) [ "$named" = false ] || return 1 ;;
      *) return 1 ;;
    esac
    shift
  done
  return 0
}

restore_requested() {
  [ "${1:-}" != resume ] || return 0
  for argument do
    case "$argument" in -c|--continue) return 0 ;; esac
  done
  return 1
}

# Only select the default workspace when the terminal size is known and usable.
# Exit 1 is a confirmed zero dimension; 2 is TERM=dumb; 3 is unknown.
terminal_geometry() (
  [ "${TERM:-}" != dumb ] || exit 2
  if [ -x /bin/stty ]; then
    stty_bin=/bin/stty
  elif [ -x /usr/bin/stty ]; then
    stty_bin=/usr/bin/stty
  else
    exit 3
  fi
  exec 3>&1
  size=$("$stty_bin" size <&3 2>/dev/null) || exit 3
  case "$size" in *[!0-9\ ]*|'') exit 3 ;; esac
  IFS=' '
  set -- $size
  [ "$#" -eq 2 ] || exit 3
  if [ "$1" -gt 0 ] 2>/dev/null && [ "$2" -gt 0 ] 2>/dev/null; then exit 0; fi
  if { [ "$1" -eq 0 ] 2>/dev/null && [ "$2" -ge 0 ] 2>/dev/null; } ||
     { [ "$2" -eq 0 ] 2>/dev/null && [ "$1" -ge 0 ] 2>/dev/null; }; then exit 1; fi
  exit 3
)

if [ -t 0 ] && [ -t 1 ]; then
  cwd=$(pwd -P) || fail '无法获取当前目录。'
  use_default=false
  eligible=false
  terminal=unknown
  if interactive "$@"; then
    eligible=true
    if terminal_geometry; then
      terminal=ready
    else
      case $? in 1) terminal=zero ;; 2) terminal=dumb ;; esac
    fi
  fi
  if [ "$cwd" = "$home" ] && [ "$eligible" = true ] &&
     [ "$terminal" = ready ] && ! restore_requested "$@"; then
    use_default=true
  fi
  if [ "$use_default" = true ]; then
    workspace="$home/CodantWorkspace"
    if [ ! -d "$workspace" ]; then
      mkdir "$workspace" || fail '无法创建默认工作区。'
    fi
    CDPATH= cd -P "$workspace" || fail '无法进入默认工作区。'
    cwd=$(pwd -P) || fail '无法获取默认工作区。'
    printf '默认工作区：%s\n如需处理已有项目，请进入项目目录后运行 codant。\n' "$cwd"
  fi
  overlap=false
  [ "$cwd" != / ] || overlap=true
  case "$installation/" in "$cwd/"*) overlap=true ;; esac
  case "$cwd/" in "$installation/"*) overlap=true ;; esac
  if [ "$overlap" = true ] && [ "${TERM:-}" != dumb ] && [ "$eligible" = true ]; then
    if [ "$terminal" = zero ]; then
      fail '终端报告的窗口尺寸为零，请打开支持交互的终端并进入具体项目目录后再运行 codant。'
    fi
    if restore_requested "$@"; then
      if [ "$cwd" = "$home" ] && [ -d "$home/CodantWorkspace" ]; then
        fail '当前目录与程序安装目录重叠。恢复会选择全局最近会话，请先进入该会话对应的项目目录后重试；若该会话使用默认工作区，可先执行 cd "$HOME/CodantWorkspace"。'
      fi
      fail '当前目录与程序安装目录重叠。恢复会选择全局最近会话，请先进入该会话对应的项目目录后重试。'
    fi
    fail '当前工作区与程序安装目录重叠，请进入具体项目目录再运行 codant。'
  fi
fi
exec "$program" "$@"
