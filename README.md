# ReDesk

ReDesk 是面向 Linux 的桌面资源治理与块 I/O 分析工具。它用 PSI 与 cgroup v2 观察和缓解内存压力，帮助定位磁盘占用，并将块设备轨迹导出为分析或回放输入。

## 界面一览

<p align="center">
  <a href="docs/images/memory-overview.webp"><img src="docs/images/memory-overview.webp" width="50%" alt="内存监测：内存压力、进程树和 RSS 趋势"></a>
  <a href="docs/images/io-capture.webp"><img src="docs/images/io-capture.webp" width="45%" alt="进程 I/O 采集：块设备、读写吞吐和导出操作"></a>
</p>

左：内存监测。右：进程 I/O 采集。截图均使用示例数据，点击查看大图。

## 安装与启动方式

支持 **Ubuntu 22.04 LTS 及更新版本**，桌面可用 X11、Wayland 或 WSL2 + WSLg。请以普通用户运行 ReDesk。

### 安装 .deb

使用与系统架构匹配的安装包。安装后运行 `redesk`，也可从应用菜单打开。

```bash
read -r -p 'ReDesk .deb 的绝对路径：' deb
sudo apt update
sudo apt install "$deb"
redesk
```

### 从源码运行

需要稳定版 Rust/Cargo、Node.js 22（至少 22.22.0）、npm、Python 3 与 WebKit2GTK 4.1 开发库。

```bash
sudo apt update
sudo apt install -y ca-certificates curl git file build-essential pkg-config \
  libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libdbus-1-dev libayatana-appindicator3-dev \
  librsvg2-dev python3 python3-venv fonts-noto-cjk
```

<details>
<summary>安装 Rust 与 Node.js</summary>

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs \
  | sh -s -- -y --profile minimal --default-toolchain stable
source "$HOME/.cargo/env"

export NVM_DIR="$HOME/.nvm"
if [ ! -s "$NVM_DIR/nvm.sh" ]; then
  git clone --depth 1 --branch v0.40.3 https://github.com/nvm-sh/nvm.git "$NVM_DIR"
fi
source "$NVM_DIR/nvm.sh"
nvm install 22
nvm use 22
```

</details>

已有工作副本时无需重新克隆，直接在仓库根目录执行最后四条命令。

```bash
git clone https://github.com/lilijian123/ReDesk.git
cd ReDesk
python3 -m venv .venv-linux
.venv-linux/bin/python -m pip install -r requirements.txt pyinstaller
npm ci --prefix frontend
./run.sh
```

<details>
<summary>打包 .deb 或排查 WSLg 白屏</summary>

打包产物位于 `src-tauri/target/release/bundle/deb/`，若设置了 `CARGO_TARGET_DIR`，则在该目录下的 `release/bundle/deb/`。

```bash
REDESK_PYTHON="$PWD/.venv-linux/bin/python" \
  ./frontend/node_modules/.bin/tauri build --bundles deb
```

WSLg 白屏时，在 Ubuntu 终端按安装方式选一条。源码方式在仓库根目录执行。

```bash
# 安装版
GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 redesk
# 源码版
GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 ./run.sh
```

</details>

### 可选系统工具

在「设置 → 系统能力自检」查看工具状态和安装提示。工具就绪不代表已授权采集。

| 软件包 | 用途 |
| --- | --- |
| `blktrace` | 短时块设备／文件和长时块 I/O 采集、`blkparse` 查看原始事件 |
| `e2fsprogs` | 通过 `filefrag` 定位 ext4 文件占用的磁盘块 |
| `linux-tools-generic` | 提供 `perf`；进程树短时采集还需要与内核匹配的可用版本 |
| `python3-apt` | 查询 APT 依赖和孤儿候选 |
| `fio` | 校验或手动运行导出的压测配置；不影响配置生成 |
| `snapd` / `flatpak` | 浏览和卸载对应来源的应用 |
| `xdg-utils` | 在 Linux 桌面打开轨迹或已核验文件的所在目录 |

## 核心功能与工程边界

| 功能 | 操作与限制 |
| --- | --- |
| 内存与进程 | 查看 PSI、Swap/ZRAM 和资源趋势；切换进程树，按需查看线程、文件与 I/O。SIGTERM 会核对 PID 和启动时间，Linux 使用 pidfd；结束进程可能丢失未保存数据。 |
| 限额与护栏 | `REDESK_CGROUP_ROOT` 必须指向已委派的 cgroup v2 子树，目标进程需在该子树下运行。护栏按内存 PSI `some avg10` 触发，只临时收紧符合条件的低优先级进程的 `memory.high`。内存硬限额可能触发 OOM。 |
| 目录配额与异常回放 | 标记 60 秒内净增长达到 500 MiB 的目录，并结合 PSI 与写入采样回放。只能用写入计数缩小排查范围，命中增长文件路径的跟踪才标记为「追踪命中」。 |
| 文件与环境清理 | 分类查看大文件、重复文件、AI 资产、Python 环境和缓存。回收前复核文件身份；同分区回收通常不立即释放空间，清空后的估算不是释放承诺。 |
| 已删除仍占用 | 只读检查可见 FD，按设备号和 inode 去重，再按 `st_blocks × 512` 估算占用。权限与扫描预算会限制覆盖，不含仅由内存映射持有、没有可见 FD 的文件。 |
| 应用清理 | 查看 APT 依赖和卸载残留，按来源使用 APT、Snap 或 Flatpak 卸载。卸载会影响所列应用及依赖，确认前先核对预览；残留项另行核验并回收。 |
| 可选 AI 诊断 | 配置 DeepSeek 后，点击进程或文件旁的 ✧ 生成报告。资源图表来自本地采样，预测仅作文字说明。报告可复制，建议不会自动执行。 |

<details>
<summary>AI 诊断、护栏与清理边界</summary>

- **进程诊断**：发送进程身份和采样摘要（各项趋势最多 30 点）。列表入口还会发送程序名、选项名、cgroup 路径和系统压力等上下文，不发送命令行参数值。可在报告底部核对请求；调整限额和低优先级前需重新核验进程并手动确认。
- **文件解读**：只发送扫描元数据，最多附 3 个路径样本，主目录缩写为 `~`，不发送文件内容。完成扫描后可核验并打开单文件所在目录，或将该路径从后续分类、大文件、AI 资产和重复文件结果中排除；可在扫描配置中恢复，不影响磁盘空间统计。

- **内存护栏演练**：在「压力护栏」选择演练模式，配置阈值和低优先级进程后启用。演练只记下符合条件的候选、拟议限额和恢复时机，不写入 cgroup。打开「护栏效果诊断」可在最近的 PSI 曲线上区分演练与实控事件，查看目标、阈值和持续时间。演练不等于实控收益，开启真实限额应另行确认。
- **护栏诊断**：先关闭护栏记录 30 秒对照，再开启后以相同负载记录 30 秒实验。可同时记录选中前台进程的 cgroup。对比分别显示 PSI 停顿时长、avg10 和组级内存事件；整机结果仍会受后台任务影响。切换策略或前台进程离开原 cgroup 将取消当前记录。
- **资源策略**：护栏跳过关键进程与白名单，压力缓解后恢复。持久化限额按可执行文件路径、进程名、命令行关键词选择规则，同类以最近保存者为准；临时限额优先。
- **目录和回放**：通知覆盖不全时每 30 秒补查目录。内存 `some avg10` 连续三次达到 10% 时也可触发回放，降至 7% 以下后重新允许触发。每次最多收录事件前后各 60 秒，本次运行最多保留 20 条，不自动启动整盘追踪。
- **回收**：分类清理、大文件和重复文件使用系统回收站，目录相关操作和卸载残留使用应用回收站。估算考虑硬链接、稀疏文件和不可核验的条目；打开的文件或共享块可能延后实际释放。

</details>

<details>
<summary>用临时文件验证 inode 生命周期</summary>

在 Linux 本地文件系统运行约 32 MiB 的示例，按提示在「已删除仍占用」中检查 PID，回车关闭最后一个 FD 后再检查。程序会清理临时目录。

```bash
python3 -c 'import os, tempfile
with tempfile.TemporaryDirectory(prefix="redesk-demo-") as directory:
    path = os.path.join(directory, "held.log")
    with open(path, "wb") as handle:
        for _ in range(32):
            handle.write(b"x" * (1024 * 1024))
        handle.flush()
        os.fsync(handle.fileno())
        os.unlink(path)
        input(f"PID {os.getpid()}：文件名已删除。检查占盘后，按回车关闭 FD。")'
```

</details>

## 块 I/O 采集与导出

短时模式支持 perf 进程树、blktrace 的进程设备、ext4 文件和整设备采集。长时采集按所选设备保留原始事件；指定 PID 时的统计和导出只计入可核验的主线程请求。

### 首次授权块设备采集

**原始块轨迹可能包含同设备其他进程的 I/O，即使选定了 PID。** 以下配置只适用于可信 Linux 账号。授权后该账号下的任意程序均可调用受限助手读取设备 I/O 元数据，不获得任意命令免密权限。WSL2 只能追踪内核支持且可见的虚拟块设备。

安装 `sudo`、`python3`、`procps`、`blktrace` 后，根据安装方式选一条。仅临时授权可在启动终端运行 `sudo -v`；不使用块设备采集可完全跳过。

```bash
# 安装 .deb 后
sudo bash /usr/share/redesk/tools/setup-blktrace.sh
# 运行源码时（从仓库根目录执行）
sudo bash tools/setup-blktrace.sh
```

不再使用时给同一命令加 `--remove` 撤销。规则和助手分别位于 `/etc/sudoers.d/redesk-capture-<UID>` 和 `/usr/local/sbin/redesk-blktrace-<UID>`。

### 保存位置与格式

默认在用户主目录新建 `redesk-trace-…` 会话目录，在「高级设置」中可指定关窗或进程退出时是否停止。默认预留 2048 MiB，可用空间降至阈值时停止。建议选另一块磁盘保存，减少对被测设备的干扰。

| 文件 | 用途 |
| --- | --- |
| `capture.blktrace`、`collector.log` | 原始二进制记录和采集日志。进入会话目录，用 `blkparse -i - < capture.blktrace \| less` 查看事件。 |
| TXT | 已停止且无已知丢失的会话可流式导出 `D` 派发事件。列为 `time_ns`、`device`、`pid`、`rw`、`lba`（512 字节扇区）、`bytes`。保存到支持硬链接的目录，不覆盖已有文件。 |
| MQSim `.trace` | 每设备一个文件，共用时间原点。五列为相对时间（ns）、设备号 `0`、LBA、扇区数、读 `1`／写 `0`；回放时填 `File_Path`、`Time_Unit=NANOSECOND`，地址范围应覆盖轨迹。 |
| fio `.fio` | 用已停止且无已知丢失的会话估算随机比例、块大小分布与队列深度。可先用 `fio --parse-only ./workload.fio` 校验。手动运行配置才产生真实磁盘负载。 |

有原始事件不代表能匹配到目标请求。队列深度优先按每设备的 `D → C` 计算；缺少派发事件时标注 `I → C`／`Q → C` 回退口径（含排队时间）。无法匹配完成事件时不显示该设备的队列深度。

在「进程 I/O 采集 → fio 实验对比」中，可导入两份已完成实验的 fio JSON 或 JSON+ 结果，比较 IOPS、吞吐、读写比及分方向的 p95/p99 完成延迟。指标缺失或无法可靠汇总时显示不可用，不平均各任务的百分位。对比卡可另存为摘要，不包含输入文件路径，也不会启动 fio 或发送结果。比较时应使用相同负载、设备及配置，只有被对照的参数不同。

## 系统架构与模块调用

```mermaid
flowchart LR
  UI["React + TypeScript"] --> Host["Tauri 2 · Rust 宿主"]
  Host --> Native["Rust · 进程快照 / 文件索引 / 轨迹导出"]
  Host <-->|JSON Lines| Sidecar["Python Sidecar · 设置 / 核验 / AI"]
  Sidecar --> Workers["独立采集与扫描进程"]
  Host -->|增量事件| UI
```

进程与文件分页直接在 Rust 查询；文件索引按工作区隔离，超限或交接失败时回退 Python。Sidecar 先发完整状态，之后只发变化项；宿主按版本合并，漏帧可通过 `state_sync` 补齐。Rust 索引不授予文件清理权限。

| 目录 | 职责 |
| --- | --- |
| [`frontend/`](frontend/) | React 界面、类型与交互测试 |
| [`src-tauri/`](src-tauri/) | 桌面宿主、Rust 原生查询和 Sidecar 入口 |
| [`src/`](src/) | Python 业务核验、配置、平台适配 |
| [`tools/`](tools/) | 授权脚本与功能回归检查 |

## 开发检查与验证矩阵

在 Linux 仓库根目录运行，先按源码方式准备依赖。安装了 fio 时，长时轨迹检查也会校验导出配置语法。

| 检查 | 覆盖 |
| --- | --- |
| 前端与桌面构建 | TypeScript、单测、静态资源和 Sidecar 打包 |
| Rust | 锁定依赖、原生模块与工作进程 |
| Python | 扫描与环境、限额、原生查询和回退、状态同步、长时采集与导出 |
| 打包后通信 | 完整状态与增量两种模式的请求、事件和生命周期 |

<details>
<summary>展开完整验证命令</summary>

```bash
(
  set -e
  npm --prefix frontend run react:check
  npm --prefix frontend run test:unit
  REDESK_PYTHON="$PWD/.venv-linux/bin/python" npm --prefix frontend run build:desktop

  cargo check --locked --manifest-path src-tauri/Cargo.toml
  cargo test --locked --manifest-path src-tauri/Cargo.toml
  cargo build --locked --manifest-path src-tauri/Cargo.toml

  target_dir="$(cargo metadata --locked --no-deps --format-version 1 --manifest-path src-tauri/Cargo.toml \
    | .venv-linux/bin/python -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
  native_worker="$target_dir/debug/redesk"
  host_target="$(rustc -vV | sed -n 's/^host: //p')"
  export REDESK_NATIVE_SCANNER="$native_worker"
  export REDESK_NATIVE_MONITOR="$native_worker"
  export REDESK_NATIVE_TRACE="$native_worker"

  .venv-linux/bin/python -m unittest \
    tools.check_linux_workspace tools.check_python_environments tools.check_process_limit_rules
  .venv-linux/bin/python -m unittest tools.check_process_query tools.check_file_index tools.check_desktop_stream tools.check_trace_recovery
  .venv-linux/bin/python -m unittest tools.check_ai_diagnosis tools.check_ai_workspace tools.check_file_actions
  .venv-linux/bin/python -m tools.check_long_trace
  node --experimental-strip-types frontend/tests/sidecar.smoke.ts \
    "src-tauri/binaries/redesk-python-$host_target"
  REDESK_STATE_STREAM=1 node --experimental-strip-types frontend/tests/sidecar.smoke.ts \
    "src-tauri/binaries/redesk-python-$host_target"
)
```

</details>

## 许可证与文档声明

源代码使用 [Apache License 2.0](LICENSE)；参赛文档（含本 README）使用 [CC BY-SA 4.0](LICENSE-CC-BY-SA-4.0)，署名为 ReDesk 项目与贡献者。第三方依赖遵循各自许可证。
