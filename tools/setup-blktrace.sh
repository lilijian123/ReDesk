#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
if [[ $EUID != 0 || ! ${SUDO_UID:-} =~ ^[1-9][0-9]*$ ]]; then
    echo "请使用普通用户执行 sudo bash $0" >&2
    exit 1
fi

helper="/usr/local/sbin/redesk-blktrace-$SUDO_UID"
rule="/etc/sudoers.d/redesk-capture-$SUDO_UID"
if [[ ${1:-} == --remove ]]; then
    rm -f -- "$rule" "$helper"
    visudo -c
    exit
fi
if [[ ! -x /usr/sbin/blktrace ]]; then
    echo "请先安装 blktrace" >&2
    exit 1
fi

source_dir=$(cd "$(dirname "$0")/.." && pwd)
visudo -c
tmp=$(mktemp /etc/sudoers.d/.redesk-XXXXXX)
trap 'rm -f -- "$tmp"' EXIT
printf '#%s ALL=(root) NOPASSWD: NOSETENV: %s\n' "$SUDO_UID" "$helper" > "$tmp"
chmod 0440 "$tmp"
visudo -cf "$tmp"
install -D -o root -g root -m 0755 "$source_dir/src/platforms/linux/collector.py" "$helper"
mv -f -- "$tmp" "$rule"
visudo -c
echo "当前用户已启用 ReDesk 块设备免密采集"
