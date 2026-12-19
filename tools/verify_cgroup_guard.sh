#!/usr/bin/env bash
# 在专用 cgroup v2 委派子树中验证 ReDesk 的 PSI 护栏。
set -euo pipefail

if [[ ${1:-} == --help ]]; then
    printf '%s\n' '用法：REDESK_CGROUP_ROOT=已委派子树 tools/verify_cgroup_guard.sh' \
        '以普通用户在专用委派子树上运行。另开终端，以相同 REDESK_CGROUP_ROOT 执行 ./run.sh。' \
        '测试内存限制为 384 MiB，界面须选择「实控」，阈值设为 0.1%。测试时保持 ReDesk 打开，等待自动恢复。'
    exit 0
fi

mount=/sys/fs/cgroup
mib=$((1024 * 1024))
threshold=0.1
phase=前置检查
work='' test_group='' target_group='' load_pid='' pressure_pid='' guard_group=''
passed=no

fail() { printf '证据不足 · %s\n' "$*" >&2; exit 1; }
cleanup() {
    local status=$? i path
    trap - EXIT
    set +e
    if [[ -n $pressure_pid ]]; then kill "$pressure_pid" 2>/dev/null; wait "$pressure_pid" 2>/dev/null; fi
    if [[ -n $load_pid ]]; then kill "$load_pid" 2>/dev/null; wait "$load_pid" 2>/dev/null; fi
    if [[ -n $test_group ]]; then
        # 护栏组由 ReDesk 恢复并删除，脚本只删除自己创建的目录。
        for ((i=0; i<12; i++)); do
            [[ -n $guard_group && -d $guard_group ]] || break
            sleep .25
        done
        for path in "$target_group" "$test_group/pressure" "$test_group"; do
            if [[ -n $path && -d $path ]] && ! rmdir -- "$path"; then
                printf '清理未完成 · %s\n' "$path" >&2
                status=1
            fi
        done
    fi
    if [[ -n $work ]]; then rm -f -- "$work"/{ready,load,release,released}; rmdir -- "$work" || status=1; fi
    if [[ $status == 0 && $passed == yes ]]; then
        printf 'PASS · 已观测到限额收紧、内核 high 计数增长和 PSI 回落后的自动恢复。\n'
    else
        printf 'FAIL · %s\n' "$phase" >&2
        status=1
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

psi() { awk '$1=="some" && $2 ~ /^avg10=/ {sub(/^avg10=/,"",$2); if ($2 ~ /^[0-9]+([.][0-9]+)?$/) {print $2; found=1}; exit} END {if (!found) exit 1}' /proc/pressure/memory; }
membership() { awk -F: -v mount="$mount" '$1=="0" && $2=="" {print mount substr($0,4); found=1; exit} END {if (!found) exit 1}' "/proc/$load_pid/cgroup"; }

(( EUID != 0 )) || fail '请以普通用户运行。'
command -v python3 >/dev/null || fail '需要 python3。'
[[ -n ${REDESK_CGROUP_ROOT:-} ]] || fail '请先设置 REDESK_CGROUP_ROOT。'
root=$(realpath -e -- "$REDESK_CGROUP_ROOT") || fail '委派目录不存在。'
[[ $root == "$mount/"* && $(stat -fc %T -- "$root") == cgroup2fs &&
    -w $root && -w $root/cgroup.procs ]] || fail '需要当前用户可写的专用 cgroup v2 委派子树。'
grep -qw memory "$root/cgroup.subtree_control" || fail '请先在委派子树启用 memory 控制器。'
[[ -r /proc/pressure/memory && -t 0 ]] || fail '需要可读的内存 PSI 和交互终端。'
psi >/dev/null || fail '无法读取 memory PSI 的 some avg10。'
awk '$1=="MemAvailable:" {exit !($2>=786432)}' /proc/meminfo || fail '可用内存少于 768 MiB，本次跳过压测。'

phase=触发前
work=$(mktemp -d)
test_group="$root/redesk-check-${work##*.}"
mkdir -- "$test_group" || { test_group=''; fail '无法在委派根创建测试子树。'; }
target_group="$test_group/target"
printf '%s\n' "$((384 * mib))" > "$test_group/memory.max"
printf '+memory\n' > "$test_group/cgroup.subtree_control"
mkdir -- "$target_group" "$test_group/pressure"
printf '%s\n' "$((8 * mib))" > "$test_group/pressure/memory.high"
printf '%s\n' "$((96 * mib))" > "$test_group/pressure/memory.max"

name="rdg$$"
(
    printf '%s\n' "$BASHPID" > "$target_group/cgroup.procs"
    exec python3 - "$work" "$name" <<'PY'
import mmap
import os
from pathlib import Path
import sys
import time

signals = Path(sys.argv[1])
Path('/proc/self/comm').write_text(sys.argv[2])
page = os.sysconf('SC_PAGE_SIZE')
mib = 1024 * 1024

def allocate(size):
    region = mmap.mmap(-1, size, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS)
    for offset in range(0, size, page):
        region[offset] = 1
    return region

warm = allocate(96 * mib)
(signals / 'ready').touch()
while not (signals / 'load').exists():
    time.sleep(.1)
extra = []
while not (signals / 'release').exists():
    if len(extra) < 40:
        extra.append(allocate(4 * mib))
    time.sleep(.35)
for region in extra:
    region.close()
warm.close()
(signals / 'released').touch()
while True:
    time.sleep(1)
PY
) &
load_pid=$!

for ((i=0; i<15; i++)); do
    [[ ! -f $work/ready ]] || break
    kill -0 "$load_pid" 2>/dev/null || fail '测试负载提前退出。'
    sleep 1
done
[[ -f $work/ready && $(membership) == "$target_group" ]] || fail '测试负载未能进入目标组。'

sample() {
    group=$(membership) || fail '目标 PID 已退出，无法证明原位恢复。'
    [[ $group == "$target_group" || $group == "$test_group/redesk-guard-$load_pid-"* ]] ||
        fail "目标被移到了非测试组 $group。"
    [[ $group == "$target_group" ]] || guard_group=$group
    some=$(psi) || fail '无法读取系统 PSI。'
    if ! { read -r high < "$group/memory.high" && read -r current < "$group/memory.current" &&
        count=$(awk '$1=="high" {print $2; found=1; exit} END {if (!found) exit 1}' "$group/memory.events"); } 2>/dev/null; then
        # 读取期间可能正好迁组，下一秒重新读取目标 PID 的组。
        [[ $(membership) != "$group" ]] && return 1
        fail '无法读取当前 cgroup 的内存计数。'
    fi
    printf '%(%FT%T%z)T some.avg10=%s memory.high=%s memory.current=%s events.high=%s group=%s\n' \
        -1 "$some" "$high" "$current" "$count" "${group##*/}"
}

sample || fail '记录初始值时目标组已变化。'
initial_high=$high initial_count=$count
[[ $initial_high == max ]] || fail '目标组已有独立限额。'
printf 'PASS · (a) 触发前 memory.high=%s，events.high=%s\n' "$initial_high" "$initial_count"
printf '目标 PID=%s，进程名=%s，初始组=%s\n' "$load_pid" "$name" "$target_group"
printf '在另一个终端执行 REDESK_CGROUP_ROOT=%q ./run.sh\n' "$root"
printf '在「内存监测 → 护栏策略」将 %s 设为首个低优先级进程，阈值设为 %s%%，选择「实控」并确认，保存后开启护栏。\n' "$name" "$threshold"
printf '确认目标不在白名单，也未命中持久化限额规则。准备就绪后按 Enter（最多等待 180 秒）。\n'
for ((i=0; i<180; i++)); do
    if read -r -t 1; then break; fi
    sample || continue
done
(( i < 180 )) || fail '等待界面配置超时。'

phase=护栏触发与压测
(
    printf '%s\n' "$BASHPID" > "$test_group/pressure/cgroup.procs"
    exec python3 - <<'PY'
import mmap
import os

page = os.sysconf('SC_PAGE_SIZE')
while True:
    with mmap.mmap(-1, 48 * 1024**2, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS) as region:
        for offset in range(0, len(region), page):
            region[offset] = 1
PY
) &
pressure_pid=$!

for ((i=0; i<90; i++)); do
    if sample && [[ $group != "$target_group" && $high =~ ^[0-9]+$ ]]; then break; fi
    kill -0 "$pressure_pid" 2>/dev/null || fail '独立压力负载提前退出。'
    sleep 1
done
(( i < 90 )) || fail '未捕捉到 ReDesk 临时接管和 memory.high 下调，请核对 PSI、阈值及护栏状态。'
printf '已观测到护栏下调 memory.high：%s → %s，临时组=%s\n' "$initial_high" "$high" "$group"
applied_group=$group limit=$high prior=$count increases=0 exceeded=no
touch "$work/load"
for ((i=0; i<60; i++)); do
    sleep 1
    sample || continue
    [[ $group == "$applied_group" && $high == "$limit" ]] || fail '压测期间护栏已提前解除或限额被更改。'
    if (( count > prior )); then (( increases += 1 )); fi
    if (( current > limit )); then exceeded=yes; fi
    prior=$count
    if (( increases >= 2 )) && [[ $exceeded == yes ]]; then break; fi
done
(( i < 60 )) || fail '未同时观测到 memory.current 越过限额和 high 计数在至少两次采样中增长。'
printf 'PASS · (b) 内核 high 计数在 %s 次采样中增长，且 memory.current 曾超过新限额。\n' "$increases"

phase=压力回落与恢复
kill "$pressure_pid"
wait "$pressure_pid" 2>/dev/null || true
pressure_pid=''
touch "$work/release"
for ((i=0; i<120; i++)); do
    sleep 1
    sample || continue
    if [[ $group == "$target_group" ]]; then
        awk -v psi="$some" -v threshold="$threshold" 'BEGIN {exit !(psi <= threshold / 2)}' ||
            fail '目标在 PSI 达到恢复条件之前回到原组，请核对是否手动恢复或修改过策略。'
    fi
    if [[ -f $work/released && $group == "$target_group" && $high == "$initial_high" && ! -d $applied_group ]]; then
        passed=yes
        printf 'PASS · (c) 同一 PID 已返回原组，原限额为 %s，临时组已删除。\n' "$high"
        printf '可在 ReDesk「护栏事件」核对恢复原因，并移除测试进程名、还原阈值和原先模式。\n'
        exit 0
    fi
done
fail '等待系统 PSI 回落或临时接管组恢复超时。'
