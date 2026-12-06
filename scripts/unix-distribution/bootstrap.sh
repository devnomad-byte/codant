#!/bin/sh
# Stable Codant user-install bootstrap v1. Keep byte-compatible across launcher updates.
set -eu

fail() { printf 'Codant 启动失败：%s\n' "$1" >&2; exit 1; }
[ -n "${HOME:-}" ] || fail 'HOME 未设置。'
home=$(CDPATH= cd -P "$HOME" && pwd -P) || fail '无法访问 HOME。'
root=$(CDPATH= cd -P "$home/.local/share/codant" && pwd -P) || fail '找不到用户安装目录。'
[ ! -L "$root/current" ] && [ -f "$root/current" ] || fail '安装版本记录不可用，请重新运行安装器。'
IFS= read -r version < "$root/current" || fail '无法读取安装版本记录。'
case "$version" in ''|*[!0-9a-f]*) fail '安装版本记录无效。' ;; esac
[ "${#version}" -eq 32 ] || fail '安装版本记录无效。'
versions=$(CDPATH= cd -P "$root/versions" && pwd -P) || fail '找不到版本目录。'
[ ! -L "$versions/$version" ] && [ -d "$versions/$version" ] || fail '所选程序版本不存在。'
installation=$(CDPATH= cd -P "$versions/$version" && pwd -P) || fail '无法访问所选版本。'
[ "$installation" = "$versions/$version" ] || fail '所选版本目录已被重定向。'
[ ! -L "$installation/launcher.sh" ] && [ -f "$installation/launcher.sh" ] || fail '所选版本的启动脚本不可用。'
exec /bin/sh "$installation/launcher.sh" "$@"
