# ReDesk

ReDesk 是一款桌面资源观察与清理工具，用于查看进程的内存、CPU 和 I/O，分析文件占用，预览回收，并追踪 Linux 块 I/O。

新版 Linux 桌面使用 **Tauri 2 + React + TypeScript**。Tauri 启动独立的 Python Sidecar，各功能继续使用原有 Python 业务。Rust 通过标准输入和输出交换 JSON Lines 消息，并把扫描和采集进度推送到 React。请以普通用户运行桌面应用。

## 项目结构

```text
ReDesk/
├── frontend/
│   ├── src/react.tsx                  全局布局、嵌套路由和任务状态条
│   ├── src/react.css                  浅蓝工作台、深色主题与自适应布局
│   ├── src/lib/                       IPC 类型、Zustand、浏览器 Mock
│   ├── src/components/                窗口标题栏、确认、分页和表格
│   ├── src/pages/Memory.tsx            进程列表、资源趋势与高级工具
│   ├── src/pages/Settings.tsx          外观、模型、密钥与演示设置
│   ├── src/pages/Capture.tsx           长时块 I/O、会话与两类导出
│   ├── src/pages/Files.tsx             分类、大文件、查重、AI 资产和目录视图
│   ├── src/pages/PythonEnvironments.tsx 环境残留扫描
│   └── src/pages/Apps.tsx              应用清单、模拟卸载与残留
├── src-tauri/
│   ├── src/main.rs                    Tauri 窗口、IPC 请求和事件转发
│   ├── sidecar/entry.py               Python JSON Lines 入口与工作进程入口
│   ├── capabilities/                 主窗口 IPC 与窗口控制权限
│   └── tauri.conf.json                静态资源、Sidecar 与 .deb 打包
├── tools/                            Python 功能回归检查
└── src/
    ├── desktop/                      扫描、清理、卸载与资源服务
    ├── core/                         文件身份、查重、保护路径和回收站
    └── platforms/linux/
        ├── block_trace.py             原有短时采集与设备识别
        ├── long_trace.py              独立采集会话、进度和任务恢复
        └── long_trace_records.py      原生记录解码、检查点和 MQSim 导出
```

## 模块间调用关系

```mermaid
flowchart LR
  UI["React 页面"] -->|invoke| Rust["Tauri Rust 宿主"]
  Rust -->|JSON Lines 请求| Python["Python Sidecar"]
  Python --> Scan["扫描、卸载预览和回收服务"]
  Python -->|启动、停止或恢复| Worker["独立 Python 工作进程"]
  Worker -->|受限授权| Block["blktrace"]
  Block --> Raw["原生二进制流"]
  Worker -->|读取原始流| Raw
  Worker -->|流式转换| MQ["按设备导出的 MQSim trace"]
  Worker -->|更新快照与检查点| State["用户会话目录"]
  State -->|恢复与读取| Python
  Python -->|JSON Lines 快照| Rust
  Rust -->|python-state 事件| Store["React Query 与 Zustand"]
  Store --> UI
```

Tauri 和 Python Sidecar 以普通用户运行。Sidecar 汇总文件扫描、采集与转换状态，Rust 将事件送到主窗口。React Query 接收后端快照，Zustand 驱动全局任务清单。原始 trace 和大文件列表按各自的磁盘格式处理，窗口收到的是进度和分页结果。安装版从应用内加载 React 页面，桌面运行不需要监听开发端口。

长采集会话有独立工作进程和磁盘状态，应用重开后可以看到现有会话。需要授权的块设备操作仍由固定的系统采集工具执行。采集无固定大小上限，接近磁盘保留水位时停止。按设备生成的 MQSim 文件沿用五列纳秒格式。指定 PID 时，长采集导出仅归集存活期间可核验的主线程事件，原始文件保留所选设备的请求。长采集和转换可在关闭应用后继续，应用重开能读取会话状态。采集设置也可选择关窗时停止。推荐选择与采集设备不同的磁盘写入原始数据，以免 trace 文件自己的写入落在采集范围内。

仓库保留源码、依赖锁文件、前端测试与 Python 回归脚本。虚拟环境、依赖安装目录、编译产物、用户配置与密钥存放在本地。提交消息使用 `类型:摘要`，例如 `docs:更新安装说明`。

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

若已安装 Rust 稳定版和 Node.js 22.12 或更新的 22.x，可直接运行末尾的版本检查。新装环境可以使用 rustup 和 nvm。 [Rust 安装](https://rust-lang.org/learn/get-started/) · [nvm 安装](https://github.com/nvm-sh/nvm#installing-and-updating)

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

### 3. 下载源码并构建桌面安装包

已有仓库时直接进入仓库根目录。其他命令均在根目录执行。

```bash
git clone https://github.com/lilijian123/ReDesk.git
cd ReDesk

python3 -m venv .venv-linux
.venv-linux/bin/python -m pip install -r requirements.txt pyinstaller
npm ci --prefix frontend

REDESK_PYTHON="$PWD/.venv-linux/bin/python" \
TAURI_FRONTEND_PATH="$PWD/frontend" \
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

应用也可从系统菜单搜索 **ReDesk** 打开。看到「内存监测」页面和真实进程列表后，可进入「文件清理」，选择一个自己创建的测试目录并执行扫描。桌面安装版使用内置页面和本地 IPC，启动时不需要 Vite 或 `1420` 端口。请用普通用户启动。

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

### 开发模式与浏览器预览

装好前面的开发依赖后，在仓库根目录运行 `bash run.sh` 打开开发窗口。开发模式使用 Vite 的 `127.0.0.1:1420` 支持热更新。若提示找不到 `cargo`，在同一终端执行 `source "$HOME/.cargo/env"` 后重试。

仅验证界面时可运行 `npm --prefix frontend run react:dev`，再打开 [浏览器预览](http://127.0.0.1:1420/)。浏览器模式使用模拟数据。

## 功能模块

以下模块对应新版 Linux 桌面的导航和操作入口。

| 模块 | 功能 |
| --- | --- |
| **内存监测** | 每秒刷新进程资源，支持进程树、RSS、CPU 和读写速率。资源明细提供内存构成、线程排行、打开文件、内存映射、趋势和文件调用跟踪。结束进程前会复核 PID 和创建时间，通过 pidfd 向所选进程发送 SIGTERM。已委派的 cgroup v2 子树可用于设置 CPU、内存和块 I/O 限额。 |
| **文件清理** | 默认选择用户主目录，可调整扫描范围。提供分类清理、大文件、重复文件和空间矩阵。查重支持保留修改时间最早、最晚或路径最浅的副本。AI 模型文件与数据集缓存单独标为迁移候选。核对预览后可将文件移入系统回收站，并查看最近 20 次回收报告。预览和执行都会核验文件身份。目录配额使用递归 inotify 监测，通知覆盖不完整时每 30 秒检查。应用回收站支持恢复和单独确认后永久删除。 |
| **环境清理** | 在文件清理中识别 venv、Conda、Poetry、Pipenv、字节码和 pip/uv 缓存，按空间占用、更新时间和项目活动给出优先级。符合安全条件的失效虚拟环境和字节码目录可预览回收，包管理器缓存可查看路径和占用。 |
| **应用清理** | 发现 XDG、Snap、Flatpak 注册的桌面应用，也可查看指定目录中的 `.desktop` 登记。支持查询 APT 依赖和孤儿候选、预演 `remove` 或 `purge`，以及确认后卸载 APT、Snap、Flatpak 应用。包管理器决定卸载事务中的文件范围，可安全确认归属的用户残留可单独预览和勾选回收。APT 查询依赖系统的 `python3-apt`，实际卸载可能请求系统授权。 |
| **设置** | 切换主题并配置 DeepSeek。AI 功能可分析进程、预测趋势和解读清理项，文件解读仅发送元数据与风险依据。密钥由 Python 加密保存在应用配置目录。演示会在专用临时目录生成受限负载，运行约两分钟。停止演示只结束本应用启动的测试进程。 |
| **块 I/O 追踪** | 在进程的资源明细中选择 perf 进程树、blktrace ext4 文件、指定 PID 或整块设备模式，最长采集 30 秒。采集结束后可按设备导出 MQSim 五列无表头 `.trace`。左侧「进程 I/O 采集」提供独立的长采集会话、原始文件和后台转换。 |

同分区回收通常不会立即释放磁盘空间。分类清理、大文件和重复文件使用系统回收站，目录配额与卸载残留通过应用回收站管理。

### 块 I/O 追踪与 MQSim

Ubuntu 的 perf 模式需要 `linux-tools-generic`，文件与整设备模式需要 `blktrace` 和 `blkparse`（由 Ubuntu 的 `blktrace` 软件包提供）。文件模式还需要 `filefrag`。需要授权时，在启动应用的同一终端执行 `sudo -v`，再以普通用户启动 ReDesk。指定 PID 模式可自动查找进程打开文件背后的块设备，也可手动选择。系统生成的回写请求和未能复核身份的短命线程不会归入指定 PID。可用 `btt` 另行检查原始设备采集。

MQSim 导出的五列依次是相对时间（纳秒）、设备号（固定为 `0`）、起始 LBA、512 字节扇区数、读写标记（读 `1`、写 `0`）。将文件路径填入工作负载配置的 `File_Path`，将 `Time_Unit` 设为 `NANOSECOND`。SSD 配置需要覆盖导出设备的最大请求地址。多设备采集时，每个设备导出一个文件，共用同一时间原点。可先用一个直接读写测试进程在单设备采集，再用 `MQSim -i ssdconfig.xml -w workload.xml` 验证回放。工作负载中的 `Percentage_To_Be_Executed` 设为 `100`。在 WSL2 中，这些请求来自虚拟块设备。

## 许可证

- 项目源代码使用 [Apache License 2.0](LICENSE)。
- 参赛文档（包括本 README）使用 [CC BY-SA 4.0](LICENSE-CC-BY-SA-4.0)。署名信息为 ReDesk 项目与贡献者。
- 第三方依赖遵循各自的许可证。
