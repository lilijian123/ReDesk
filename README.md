# ReDesk

ReDesk 是一款桌面资源观察与清理工具，用于查看进程的内存、CPU 和 I/O，分析文件占用，预览回收，并追踪 Linux 块 I/O。

Linux 桌面使用 **Tauri 2 + React + TypeScript**。Rust 负责桌面宿主、块轨迹分析、文件扫描和 Linux 内核监测。独立运行的 Python Sidecar 管理设置、任务状态、回收确认、应用与环境清理，以及 DeepSeek 请求。请以普通用户运行桌面应用。

## 项目结构

```text
ReDesk/
├── frontend/
│   ├── src/react.tsx                  全局布局、嵌套路由和任务状态条
│   ├── src/react.css                  浅蓝工作台、深色主题与自适应布局
│   ├── src/lib/                       IPC 契约、Tauri 调用与界面状态
│   ├── src/components/                窗口标题栏、确认、分页和表格
│   ├── src/pages/Memory.tsx            进程列表、资源趋势与高级工具
│   ├── src/pages/Settings.tsx          外观、模型、密钥与演示设置
│   ├── src/pages/Capture.tsx           长时块 I/O、会话与两类导出
│   ├── src/pages/Directories.tsx       目录配额、活跃写入与突增时间线
│   ├── src/pages/Files.tsx             分类、大文件、查重、AI 资产和目录视图
│   ├── src/pages/PythonEnvironments.tsx 环境残留扫描
│   ├── src/pages/Apps.tsx              应用清单、卸载预演与残留
│   └── tests/                         桌面通信和 Sidecar 测试
├── src-tauri/
│   ├── src/main.rs                    Tauri 窗口、IPC 请求和事件转发
│   ├── src/native/mod.rs              Linux 原生操作入口
│   ├── src/native/trace.rs            块轨迹解码、特征预览、MQSim 和 fio
│   ├── src/native/scanner.rs          并行目录遍历、空间矩阵和查重
│   ├── src/native/sys_monitor.rs      进程采样、cgroup v2、PSI 和目录监听
│   ├── sidecar/entry.py               Python JSON Lines 入口与工作进程入口
│   ├── capabilities/                 主窗口 IPC 与窗口控制权限
│   └── tauri.conf.json                静态资源、Sidecar 与 .deb 打包
├── tools/                            Python 功能测试
└── src/
    ├── desktop/                      API 分发、设置、任务、应用与清理服务
    ├── core/                         文件身份、分类、保护路径和回收站
    └── platforms/linux/
        ├── native_*.py                调用 Rust 工作进程，整理返回数据
        ├── block_trace.py             短时采集与设备识别
        ├── long_trace.py              独立采集会话、进度和任务恢复
        └── long_trace_records.py      旧 MQSim 任务续转和 Python 参考实现
```

## 模块间调用关系

```mermaid
flowchart LR
  UI["React 页面"] -->|桌面请求| Host["Tauri 宿主"]
  Host -->|JSON Lines| Python["Python Sidecar"]
  Python --> Trace["Rust 块轨迹处理"]
  Python --> Scan["Rust 文件扫描与查重"]
  Python --> Monitor["Rust 进程与目录监测"]
  Python --> Services["应用清理、环境清理与 DeepSeek"]
  Host -->|生成 fio 画像和配置| Trace
  Python -->|服务状态和任务进度| Host
  Host -->|python-state| UI
```

Tauri、Python Sidecar 和 Rust 工作进程均以普通用户运行。Python 保留扫描时记录的文件身份，负责分类与分页，也在执行回收前再次核验文件身份。Sidecar 汇总扫描、采集和监控状态，由 Tauri 推送到界面。React Query 接收服务状态，Zustand 管理全局任务栏的状态。

长采集和转换使用独立工作进程。应用关闭后任务可继续，重开后能查看会话和进度。采集设置也可选择关窗时停止。新的 MQSim 转换由 Rust 按设备输出，已有 SQLite 检查点的任务仍可通过 Python 续转。指定 PID 时，长时导出仅归集进程存活期间可核验的主线程事件，原始文件保留所选设备的请求。将原始文件保存到另一块磁盘可以避免采集到追踪文件自身的写入。

仓库保留源码、依赖锁文件、前端和 Python 测试。虚拟环境、依赖安装目录、编译产物、用户配置与密钥存放在本地。提交消息使用 `类型 : 摘要`，例如 `docs : 更新安装说明`。

## Ubuntu 安装与启动

以下步骤适用于 Ubuntu 22.04 LTS 或更新的 Ubuntu LTS。需要 X11、Wayland 或 WSL2 + WSLg。使用 WSL 时，请在 Ubuntu 终端执行下面的命令。若已经拿到与系统架构匹配的 ReDesk `.deb`，可直接跳到第 4 步。 [Tauri Linux 构建依赖](https://v2.tauri.app/start/prerequisites/#linux)

### 1. 安装系统依赖

```bash
sudo apt update
sudo apt install -y ca-certificates curl git file build-essential pkg-config \
  libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev \
  librsvg2-dev python3-venv python3-apt fonts-noto-cjk
```

### 2. 安装 Rust 和 Node.js

若已安装 Rust 稳定版和 Node.js 22.22.0 或更新的 22.x，可直接运行末尾的版本检查。新装环境可以使用 rustup 和 nvm。 [Rust 安装](https://rust-lang.org/learn/get-started/) · [nvm 安装](https://github.com/nvm-sh/nvm#installing-and-updating)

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

node --version
npm --version
cargo --version
rustc --version
```

### 3. 下载源码并准备运行环境

已有仓库时直接进入仓库根目录。其他命令均在根目录执行。

```bash
git clone https://github.com/lilijian123/ReDesk.git
cd ReDesk

python3 -m venv .venv-linux
.venv-linux/bin/python -m pip install -r requirements.txt pyinstaller
npm ci --prefix frontend
```

从源码运行时，在仓库根目录执行 `./run.sh`。需要生成安装包时执行以下命令。

```bash
REDESK_PYTHON="$PWD/.venv-linux/bin/python" \
  ./frontend/node_modules/.bin/tauri build --bundles deb
ls -1 src-tauri/target/release/bundle/deb/*.deb
```

构建会打包 Python Sidecar 和 React 静态资源。首次构建需要下载 Rust 和前端依赖。若设置了 `CARGO_TARGET_DIR`，安装包会位于该目录下的 `release/bundle/deb/`。 [Tauri Debian 打包](https://v2.tauri.app/distribute/debian/)

### 4. 安装、启动并验证

将下方 `.deb` 路径替换为构建日志显示的文件名，或换成下载的安装包路径。使用 `apt install` 可同时安装包声明的运行依赖。

```bash
sudo apt update
sudo apt install ./src-tauri/target/release/bundle/deb/ReDesk_0.1.0_amd64.deb
redesk
```

应用也可从系统菜单搜索 **ReDesk** 打开。看到「内存监测」页面和真实进程列表后，可进入「文件清理」，选择一个自己创建的测试目录并执行扫描。请用普通用户启动。

若 WSLg 环境中窗口白屏，可从 Ubuntu 终端用 X11 兼容方式启动。

```bash
GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 redesk
```

### 5. 按需启用块 I/O 和卸载功能

```bash
sudo apt install -y blktrace e2fsprogs python3-apt xdg-utils
# 需要 perf 模式时安装 Ubuntu 的 perf
sudo apt install -y linux-tools-generic
# 需要对应的包管理功能时，再安装 Snap 或 Flatpak
# sudo apt install -y snapd
# sudo apt install -y flatpak
```

`blktrace` 软件包同时提供 `blkparse`，`e2fsprogs` 提供 `filefrag`。块设备采集需要内核与设备支持。在启动应用的同一个 Ubuntu 终端执行 `sudo -v`，再运行 `redesk` 以便采集工具获得授权。APT、Snap 及系统级 Flatpak 的卸载授权由系统处理。WSL2 的块追踪范围取决于虚拟块设备和当前内核。

### 原生桌面开发模式

安装依赖后，在仓库根目录以普通用户运行 `./run.sh`。脚本先构建前端静态资源，再打包 Python Sidecar，最后打开 Tauri 桌面窗口。源码启动和安装版都从 Tauri 内置资源加载页面，并通过本地 IPC 访问 Sidecar。修改源码后关闭窗口，再运行 `./run.sh`。若提示找不到 `cargo`，在同一终端执行 `source "$HOME/.cargo/env"` 后重试。

## 功能模块

以下模块对应新版 Linux 桌面的导航和操作入口。

| 模块 | 功能 |
| --- | --- |
| **内存监测** | 每秒刷新进程资源，支持进程树、RSS、CPU 和读写速率。资源明细提供内存构成、线程排行、打开文件、内存映射、趋势和文件调用跟踪。结束进程前会复核 PID 和创建时间，通过 pidfd 向所选进程发送 SIGTERM。已委派的 cgroup v2 子树可用于设置 CPU、内存和块 I/O 限额。 |
| **文件清理** | 默认选择用户主目录，可调整扫描范围。提供分类清理、大文件、重复文件和空间分布。空间矩阵支持下钻、面包屑返回，以及通过右键预览回收或加入扫描排除。查重支持保留修改时间最早、最晚或路径最浅的副本。AI 模型文件与数据集缓存单独标为迁移候选。核对预览后可将文件移入系统回收站，并查看最近 20 次回收报告。预览和执行都会核验文件身份。 |
| **目录配额** | 通过递归 inotify 监测目录，通知覆盖不完整时每 30 秒检查。显示最近 60 秒的活跃写入进程 Top 3，可跳转到内存监测定位进程。「空间突增时间线」记录目录增长、疑似进程和主要增长文件，支持预览回收符合条件的临时文件。 |
| **环境清理** | 在文件清理中识别 venv、Conda、Poetry、Pipenv、字节码和 pip/uv 缓存，按空间占用、更新时间和项目活动给出优先级。符合安全条件的失效虚拟环境和字节码目录可预览回收，包管理器缓存可查看路径和占用。 |
| **应用清理** | 发现 XDG、Snap、Flatpak 注册的桌面应用，也可查看指定目录中的 `.desktop` 登记。支持查询 APT 依赖和孤儿候选、预演 `remove` 或 `purge`，以及确认后卸载 APT、Snap、Flatpak 应用。卸载残留按高、中、低置信度标记，可回收项默认只勾选高置信度项。APT 查询依赖系统的 `python3-apt`，实际卸载可能请求系统授权。 |
| **设置** | 切换主题、设置长时采集的最低磁盘预留空间并配置 DeepSeek。AI 功能可分析进程、预测趋势和解读清理项，文件解读仅发送元数据与风险依据。可操作的建议会打开现有确认流程，由用户核对参数后执行。密钥加密保存在应用配置目录。 |
| **块 I/O 追踪** | 在进程资源明细中选择 perf 进程树、blktrace ext4 文件、指定 PID 或整块设备模式，最长采集 30 秒。「进程 I/O 采集」提供长时会话、原始文件和后台转换。短时与长时结果均可预览 I/O 特征或导出 MQSim，长时会话还可导出 fio 配置。 |

同分区回收通常不会立即释放磁盘空间。分类清理、大文件和重复文件使用系统回收站，目录配额与卸载残留通过应用回收站管理。

### 持久化限额与压力护栏

在「内存监测」设置进程限额时，可勾选「保存为持久化规则」。ReDesk 依次按可执行文件路径、进程名、命令行关键词匹配，只应用一条规则。同类规则以最近保存的为准，界面会显示命中的规则及匹配方式。临时手动限额在当前进程生命周期内优先，进程重启后重新匹配。

「系统压力与 ZRAM」显示内存和 I/O 的 PSI `some`、`full` avg10，以及 Swap、ZRAM 使用情况。启用 OOM 预防护栏后，内存 `some` 达到阈值时，可在已委派的 cgroup v2 子树中对明确列为低优先级的进程收紧 `memory.high`。护栏跳过关键系统进程和白名单，区分临时接管与收紧现有受管组，支持自动恢复和从全局任务条手动恢复。

使用资源限额前，将启动环境的 `REDESK_CGROUP_ROOT` 指向已委派给当前用户的专用 cgroup v2 子树，并在该子树内启动需要管理的进程。界面会显示当前可用的控制器。

限额规则、白名单与压力阈值由 Python 设置服务统一写入。服务在锁内通过临时文件原子替换配置，再将配置值传给 Rust 工作进程。

### 磁盘空间异常增长溯源

「空间突增时间线」在受监控目录 60 秒内净增长达到 500 MiB 时记录事件。写入路径匹配和进程 I/O 增量用于列出嫌疑进程，其中 I/O 增量只能说明进程在该窗口内有写入活动。

账本保存在 `${XDG_DATA_HOME:-$HOME/.local/share}/ReDesk/governance/growth.json`。升级后会继续读取同一文件，新增记录仍使用原有结构。

### 块 I/O 追踪、MQSim 与 fio

Ubuntu 的 perf 模式需要 `linux-tools-generic`，文件与整设备模式需要 `blktrace` 和 `blkparse`（由 Ubuntu 的 `blktrace` 软件包提供）。文件模式还需要 `filefrag`。需要授权时，在启动应用的同一终端执行 `sudo -v`，再以普通用户启动 ReDesk。指定 PID 模式可自动查找进程打开文件背后的块设备，也可手动选择。系统生成的回写请求和未能复核身份的短命线程不会归入指定 PID。可用 `btt` 另行检查原始设备采集。

MQSim 导出的五列依次是相对时间（纳秒）、设备号（固定为 `0`）、起始 LBA、512 字节扇区数、读写标记（读 `1`、写 `0`）。将文件路径填入工作负载配置的 `File_Path`，将 `Time_Unit` 设为 `NANOSECOND`。SSD 配置需要覆盖导出设备的最大请求地址。多设备采集时，每个设备导出一个文件，共用同一时间原点。可先用一个直接读写测试进程在单设备采集，再用 `MQSim -i ssdconfig.xml -w workload.xml` 验证回放。工作负载中的 `Percentage_To_Be_Executed` 设为 `100`。在 WSL2 中，这些请求来自虚拟块设备。

长时采集默认预留 2048 MiB，可在「设置」修改最低预留量，也可为单次采集设置更高的值。达到预留水位时会停止采集并在会话中显示原因。I/O 特征预览显示读写比例、块大小、LBA 抽样和分桶队列深度的均值与峰值。队列深度优先采用设备派发到完成（`D → C`），缺少派发事件时界面会注明采用的回退口径。

在已停止且无已知事件丢失的长时会话中，点击「导出 fio 配置」，选择设备和可写的测试文件目录，再通过原生保存框保存 `.fio`。参数摘要包括读写与顺序比例、块大小和估算的 `iodepth`。如安装了 fio，可运行 `fio --parse-only ./workload.fio` 校验语法。导出和语法校验都只产生或读取配置。手动执行配置时，fio 才会在所选目录创建测试文件并产生实际读写负载。

## 开发检查

安装依赖后，在 Linux 仓库根目录执行以下命令。Rust 测试会用同一份样本对比两种块轨迹实现，装了 fio 时也会检查配置语法。第二组命令在临时目录中检查大目录扫描、文件身份、目录监听、空间突增和打包后的 Sidecar。原生桌面启动时会自动连接 Rust 工作进程。

```bash
npm --prefix frontend run react:check
npm --prefix frontend run test:unit

REDESK_PYTHON="$PWD/.venv-linux/bin/python" \
  npm --prefix frontend run build:desktop
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo build --locked --manifest-path src-tauri/Cargo.toml
```

```bash
target_dir="$(cargo metadata --locked --no-deps --format-version 1 --manifest-path src-tauri/Cargo.toml \
  | .venv-linux/bin/python -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
native_worker="$target_dir/debug/redesk"
host_target="$(rustc -vV | sed -n 's/^host: //p')"
(
  export REDESK_NATIVE_SCANNER="$native_worker"
  export REDESK_NATIVE_TRACE="$native_worker"
  export REDESK_NATIVE_MONITOR="$native_worker"
  .venv-linux/bin/python -m unittest \
    tools.check_linux_workspace tools.check_python_environments tools.check_process_limit_rules
  .venv-linux/bin/python -m tools.check_long_trace
  node --experimental-strip-types frontend/tests/sidecar.smoke.ts \
    "src-tauri/binaries/redesk-python-$host_target"
)
```

最后运行 `./run.sh`，在「内存监测」查看进程和 PSI，在「目录配额」查看受监控目录和「空间突增时间线」，然后在「进程 I/O 采集」核对会话及导出入口。

## 许可证

- 项目源代码使用 [Apache License 2.0](LICENSE)。
- 参赛文档（包括本 README）使用 [CC BY-SA 4.0](LICENSE-CC-BY-SA-4.0)。署名信息为 ReDesk 项目与贡献者。
- 第三方依赖遵循各自的许可证。
