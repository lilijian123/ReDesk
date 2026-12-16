# ReDesk

ReDesk 是一款基于 **Tauri 2 + React + TypeScript + Python Sidecar** 的 Linux 桌面资源治理与块 I/O 分析工具。

- **以普通用户启动原生桌面**。源码启动与安装版都由 Tauri 加载内置页面，并使用同一套桌面通信。
- **用 PSI 和 cgroup v2 缓解内存压力**。内存压力升高时，护栏在已委派的子树中临时收紧低优先级进程的 `memory.high`，压力回落后恢复。
- **追查 60 秒内的目录空间突增**，把净增长与进程写入记录关联，列出主要增长文件和可回查的嫌疑进程。
- **回放压力与目录突增事件**，并解释仍占盘的已删除文件和清理后空间为何没有立刻释放。
- **用真实块轨迹生成回放和压测输入**。从 `blktrace` 采集结果预览 I/O 特征，并导出 TXT 请求明细、MQSim 轨迹或 fio 测试配置。
- **在列表里用 DeepSeek 解读文件与进程**，依据文件元数据解释清理风险，结合进程资源样本预测趋势。可执行建议沿用桌面核对流程。

## 项目目录结构

```text
ReDesk/
├── run.sh                             原生桌面启动入口
├── requirements.txt                   Python 依赖
├── frontend/                          React 前端
│   ├── src/react.tsx                  界面入口、路由和全局任务条
│   ├── src/react.css                  主题与通用布局
│   ├── src/lib/                       桌面通信、类型和界面状态
│   ├── src/components/                共用列表、确认弹窗和 AI 面板
│   ├── src/pages/                     内存、文件、目录、应用和 I/O 采集页面
│   └── tests/                         前端单测与打包后通信检查
├── src-tauri/                         Tauri 宿主与 Rust 工作进程
│   ├── tauri.conf.json                静态页面、Sidecar 和 Debian 打包
│   ├── capabilities/                  主窗口权限
│   ├── src/main.rs                    宿主、原生保存框与事件转发
│   ├── src/state_stream.rs            状态基线、版本与增量更新
│   ├── src/native/                    Linux 原生实现
│   │   ├── mod.rs                     Linux 原生路由
│   │   ├── scanner.rs                 目录扫描、空间矩阵和查重入口
│   │   ├── scanner/                   驻留索引、工作区隔离和分页查询
│   │   ├── reclaim.rs                 清理条目身份核验与块占用估算
│   │   ├── unlinked.rs                已删除仍打开文件的只读诊断
│   │   ├── sys_monitor.rs             进程、压力和目录监听入口
│   │   ├── sys_monitor/               进程快照、树查询、资源历史和事件回放
│   │   └── trace.rs                   块轨迹分析与导出入口
│   └── sidecar/entry.py               Python 桌面服务与工作进程入口
├── src/                               Python 服务与核心逻辑
│   ├── core/                          文件身份、分类、保护路径和回收
│   ├── desktop/                       API、设置、清理管理和 AI 服务
│   └── platforms/linux/               Linux 平台适配
│       ├── native_monitor.py          Rust 监测进程通信
│       ├── block_trace.py             短时块轨迹采集
│       ├── long_trace.py              长时会话与独立工作进程
│       └── long_trace_records.py      Python 参考实现和旧任务续转
└── tools/                             Python 功能检查
```

## 系统架构与模块调用

```mermaid
flowchart LR
  UI["React 页面与任务栏"]
  State["React Query 状态缓存"]
  subgraph Host["Tauri 2 · Rust 宿主"]
    Gateway["桌面命令"]
    Process["进程快照与树查询"]
    Index["文件索引与分页"]
    Stream["状态基线与版本"]
    Export["轨迹导出与原生保存框"]
  end
  subgraph Service["Python Sidecar 与独立工作进程"]
    Api["桌面业务与操作核验"]
    Settings["配置、应用、环境与 AI"]
    Scan["Rust 扫描与查重"]
    Monitor["Rust 资源管控与目录监测"]
    Trace["长时采集与转换"]
  end
  UI --> Gateway
  Gateway -->|process_rows| Process
  Gateway -->|file_rows / file_groups| Index
  Gateway -->|JSON Lines| Api
  Gateway --> Export
  Api -->|会话来源| Export
  Api -->|按需读取采样| Process
  Api -->|只读交接| Index
  Api --> Settings
  Api --> Scan
  Api --> Monitor
  Api --> Trace
  Api -->|首帧与变化项| Stream
  Stream -->|desktop-update| State
  State --> UI
  Process --> Proc["/proc · PSI"]
  Monitor --> OS["cgroup v2 · inotify"]
  Scan --> FS["文件系统"]
  Trace --> Devices["blktrace · blkparse"]
```

- **进程**：Linux 宿主从同一份采样构建进程树、五种排序和约 60 秒的 RSS 历史。查询当前页不再经由 Python。启用限额规则、护栏等功能时，Sidecar 按需读取进程身份、名称和 RSS。选中进程的详细分析仍按原有权限采样。
- **文件**：分类清理、大文件、重复文件各自缓存扫描结果。首次查询通过匿名内存文件交接显示字段，后续筛选、排序和分页在 Rust 完成。重新扫描、查重或执行清理会使旧索引失效。单个工作区最多接收 120 万条、65,536 组，交接文件与索引文本分别限制为 128 MiB。超限或无法交接时回退到 Python 查询，不截断清单。索引不授权删除。
- **状态**：Sidecar 首次发布完整快照，之后把同一轮的变化打包发送。宿主按版本合并，页面只订阅所需字段。页面加载、漏帧或恢复连接时通过 `state_sync` 补齐状态；兼容未协商增量协议的 `python-state`。任务栏从当前状态计算，Zustand 保留主题、进程树等界面偏好。
- **后台任务**：长时采集默认关窗后继续，也可在高级设置中选择关窗即停。MQSim 转换独立执行，重开后可查看进度。设置服务在锁内原子替换配置，再将规则和阈值传给 Rust 工作进程。

## 前置依赖与环境要求

### 基础系统与编译依赖

面向 Ubuntu 22.04 LTS 或更新版本，需使用 X11、Wayland 或 WSL2 + WSLg。源码构建需要稳定版 Rust/Cargo、Node.js 22（至少 22.22.0）、npm、Python 3 与 WebKit2GTK 4.1 开发库。使用 `.deb` 安装时，APT 会安装包声明的运行依赖。

```bash
sudo apt update
sudo apt install -y ca-certificates curl git file build-essential pkg-config \
  libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libdbus-1-dev libayatana-appindicator3-dev \
  librsvg2-dev python3 python3-venv fonts-noto-cjk
```

<details>
<summary>展开查看工具链安装命令</summary>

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

rustc --version
cargo --version
node --version
npm --version
python3 --version
```

</details>

### 按需增强工具

| 工具包名 | 对应功能模块 | 缺失时的降级表现 |
| --- | --- | --- |
| `blktrace` | 短时块设备和文件采集、长时采集，软件包同时提供 `blkparse` | 无法使用相应的 blktrace 采集模式。可用的 perf 模式独立工作。 |
| `e2fsprogs` | 用 `filefrag` 将 ext4 文件映射到块地址 | 无法使用 ext4 文件范围采集。 |
| `linux-tools-generic` | 通过 `perf` 采集进程树的块 I/O | 缺少可用的 `perf` 时，进程树采集模式不可用。 |
| `python3-apt` | 通过系统 Python 查询 APT 软件、依赖和孤儿候选 | APT 依赖查询不可用。桌面应用清单仍可浏览。 |
| `fio` | 在本机校验或运行已导出的 `.fio` | 仍可生成配置。本机无法用 fio 校验语法或运行压测。 |
| `snapd` / `flatpak` | 列出并卸载对应来源的包 | 缺哪个工具，就无法使用对应来源的包管理操作。 |
| `xdg-utils` | 使用 `xdg-open` 打开长时采集与导出目录 | 无法从采集界面直接打开目录。 |

在 **设置 → 系统能力自检** 可查看 blktrace、filefrag、perf、fio 和 python3-apt 的就绪状态，安装后可重新检测。就绪不等于已经授权采集；WSL2 还需要核对内核和可见的虚拟块设备。排查命令可以复制，不会自动执行。

### 首次授权块设备采集

下面两种安装方式都提供免密采集。需要此功能时，先安装 `sudo`、`python3`、`procps` 和 `blktrace`，再用自己的账号执行对应的授权命令。管理员确认一次后，短时和长时 blktrace 采集均无需再次输入密码，桌面仍以普通用户运行。只用其他功能时可跳过授权命令。未安装助手时仍可在启动终端执行 `sudo -v` 临时授权。

授权按 Linux 用户生效。该账号下的任意程序均可调用助手读取本机整盘 I/O 元数据，即使界面选择了 PID，原始记录也可能包含其他进程的活动。只给可信账号授权。助手固定事件类型和标准输出，校验设备与缓冲参数，不授予 perf、卸载或任意命令免密权限。内核需支持块追踪，WSL2 只能追踪可见的虚拟块设备。

助手和规则分别保存在 `/usr/local/sbin/redesk-blktrace-<UID>` 和 `/etc/sudoers.d/redesk-capture-<UID>`。更新助手时重新执行授权命令。卸载前或不再使用时，在同一命令末尾添加 `--remove` 撤销。

## 安装与启动方式

### 方式 A · 安装 .deb 发行版（普通用户）

准备与系统架构匹配的 ReDesk `.deb`。在终端按提示输入安装包的绝对路径，安装后用 `redesk` 启动，也可在系统应用菜单搜索 **ReDesk**。

```bash
read -r -p 'ReDesk .deb 的绝对路径：' deb
sudo apt update
sudo apt install "$deb"
# 使用块设备采集时执行一次
sudo bash /usr/share/redesk/tools/setup-blktrace.sh
redesk
```

### 方式 B · 源码构建与 ./run.sh 原生启动（开发者）

已有 Git 工作副本时，直接进入仓库根目录执行依赖安装和启动命令。

```bash
git clone https://github.com/lilijian123/ReDesk.git
cd ReDesk

python3 -m venv .venv-linux
.venv-linux/bin/python -m pip install -r requirements.txt pyinstaller
npm ci --prefix frontend
# 使用块设备采集时执行一次
sudo bash tools/setup-blktrace.sh
./run.sh
```

`./run.sh` 构建 React 静态资源、打包 Python Sidecar 并启动 Tauri 原生窗口。修改源码后，关闭窗口再运行该脚本。需要打包 `.deb` 时，在同一目录执行以下命令。默认输出在 `src-tauri/target/release/bundle/deb/`，设置了 `CARGO_TARGET_DIR` 时则在该目录下的 `release/bundle/deb/`。

```bash
REDESK_PYTHON="$PWD/.venv-linux/bin/python" \
  ./frontend/node_modules/.bin/tauri build --bundles deb
```

<details>
<summary>WSLg 窗口白屏时的兼容启动</summary>

在 Ubuntu WSL 终端按前面的安装方式选择对应命令。源码方式需要在仓库根目录执行。

```bash
# 已安装 .deb
GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 redesk

# 从源码启动
GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 ./run.sh
```

</details>

## 核心功能与工程边界

| 功能模块 | 可用操作 |
| --- | --- |
| 内存监测 | 顶部展示内存、PSI、Swap/ZRAM 和 OOM 护栏。每秒刷新，按 PID 与启动时间保持分支状态。选择进程后切换概览、内存、线程、文件和 I/O；展开进程信息时再读取命令行。 |
| 行内 AI | 在文件列表解读用途与清理或迁移风险，可核对建议的清理目录。在进程列表解读行为与资源趋势，可核对预填的限额或低优先级设置。未配置密钥时可从抽屉进入设置。 |
| 文件清理与空间矩阵 | 分类清理、大文件、重复文件及 AI 资产查看。空间矩阵支持下钻、面包屑返回、预览移入应用回收站和添加扫描排除项。 |
| 目录配额 | 占用条显示阈值和预警。打开目录详情后查看文件、最近 60 秒活跃写入进程 Top 3 和突增时间线，定位进程或预览可回收的大文件。 |
| 环境清理 | 识别 venv、Conda、Poetry、Pipenv、Python 字节码和 pip/uv 缓存，显示空间占用和清理优先级。符合条件的项目可预览回收。 |
| 应用清理 | 按名称搜索应用或软件包，查看 APT 依赖及卸载残留。卸载前核对软件、影响范围和风险，支持 APT、Snap 和 Flatpak。高、中、低置信度分开展示，默认只勾选高置信度的可回收项。 |
| 块 I/O 追踪 | 短时支持 perf 进程树、blktrace 指定 PID、ext4 文件和整设备模式。长时采集用设备卡显示系统盘、交换区和只读标志，按需展开缓冲、磁盘预留与退出策略。可查看吞吐量、IOPS 和 I/O 特征。 |

### 进程身份、限额与压力护栏

发送 SIGTERM 前复核 PID 和启动时间，Linux 使用 pidfd 操作进程。持久化限额按可执行文件路径、进程名、命令行关键词的顺序选取一条，同类规则以最近保存的为准。临时手动限额在该进程生命周期内优先。使用限额前需将 `REDESK_CGROUP_ROOT` 指向已委派给当前用户的 cgroup v2 子树，并在该子树内启动目标进程。

界面显示内存和 I/O PSI 的 `some`、`full` avg10，以及 Swap 和 ZRAM。启用护栏后，按内存 `some` 阈值触发，只对明确列为低优先级且符合条件的进程收紧 `memory.high`。系统关键进程和白名单跳过，临时接管与现有受管组收紧均可恢复。

### 护栏效果诊断与开关对照

在「内存监测 → 护栏诊断」查看当前接管和最近 12 次已恢复记录。时间线显示目标 PID、cgroup、触发时的系统 PSI、前后的 `memory.high`，以及组级 `memory.events` 中 `high`、`max`、`oom` 的计数增量。缺少可读的 `memory.pressure` 时，仍可查看系统 PSI 和可读的内存事件计数。

先关闭护栏并记录 30 秒对照组，再开启护栏并记录 30 秒实验组。两次运行相同负载。记录对照组前可选中前台进程并勾选记录其 cgroup，实验组沿用该进程与 cgroup。对照结果包含内存 PSI `some`、`full` 的 `total` 增量、avg10 样本均值和护栏接管组的 `high` 增量。减少量为关闭值减开启值。前台组数据包括同组任务，整机数据包括后台任务。切换策略或前台进程离开原组会取消正在记录的窗口。记录保留在本次应用运行期间。

### 目录增长归因、文件核验与 AI 隐私

递归 inotify 通知用于触发目录检查。通知覆盖不完整时每 30 秒补查。目录在 60 秒窗口内净增长达到 500 MiB 时记录时间、主要新增或膨胀文件和嫌疑进程。路径追踪命中优先作为关联依据，`/proc/<pid>/io` 的 `write_bytes` 增量只说明进程在窗口内有写入，无法单独证明写入了该目录。

文件在生成回收预览和执行回收时都核验身份，Linux 核对设备号、inode、大小和时间戳。分类清理、大文件和重复文件使用系统回收站，目录相关回收及卸载残留由应用回收站管理。同分区回收通常不会立即释放空间。

DeepSeek 文件解读只发送名称、路径、大小、修改时间和分类风险依据。用户主目录在路径示例中缩写为 `~`，文件内容留在本机。进程预测使用 RSS、CPU、I/O、可用趋势样本、cgroup 和 PSI，命令行仅包含可执行文件名和选项名。预测依赖采样范围，可执行建议需要用户核对并确认。API Key 加密保存在应用配置目录。

### 异常回放、占盘诊断与清理收益

- **监控 → 异常回放**：使用 Rust 进程监测器维护约 120 秒的滚动窗口，以约 1 秒间隔记录系统内存与 I/O PSI，约每 5 秒采样可读进程的写入计数。内存 `some avg10` 连续 3 次达到 10%，或已监测目录检测到空间突增时，生成事件并记录事件前后最多各 60 秒。压力低于 7% 后重新允许生成内存事件。窗口未填满、采样不可读或事件正在记录时，只展示已采到的片段。
- 回放按可读样本显示近期写入 Top 3；进程写入量是计数差值，不代表写到了该目录。只有命中增长文件路径的跟踪记录标作「追踪命中」。本次运行最多保留 20 条回放；关闭后不保存回放样本。已有的目录增长账本独立保留。不会自动开启整盘块追踪。
- **清理 → 已删除仍占用**：手动扫描可读取的 `/proc/<pid>/fd`，以设备号和 inode 合并仍打开的无链接普通文件，按 `st_blocks × 512` 估计已分配空间。点击可核对持有进程。达到扫描预算或遇到权限限制时标记覆盖不全；不试图探测仅由内存映射持有、没有可见 FD 的文件；不读文件内容、不结束进程。
- **文件清理 → 预览回收**：区分所选逻辑大小、同分区移入回收站后释放量、清空后的条件估算。原生估算核对文件身份，避免重复计算硬链接和把稀疏文件空洞当作已分配空间。未选中所有硬链接、无法核验的文件系统、状态变化或超出预算的项目单独标记。估算不是可用空间承诺，仍被打开的文件或共享块可能延后实际回收。原有确认和复核流程不变。

**用普通用户验证 inode 生命周期**：在 Linux 本地文件系统上执行以下临时示例。在程序等待期间，用「已删除仍占用」检查该 PID；按回车关闭最后一个 FD 后再检查。示例只占用约 32 MiB，并会清理临时目录。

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

### 长时采集文件保存在哪里

每次点击「开始采集」，ReDesk 都会在输出目录下新建一个独立的会话目录。默认输出位置是当前用户的主目录。下面以同时采集 `/dev/sdd` 和 `/dev/sdc` 为例，实际目录名和设备名因会话而异。

```text
/home/用户名/
└── redesk-trace-4596206f.../
    ├── capture.blktrace    原始二进制轨迹，包含所选设备的事件
    ├── collector.log       采集器运行日志
    ├── sdd.trace           /dev/sdd 的 MQSim 五列文本
    └── sdc.trace           /dev/sdc 的 MQSim 五列文本
```

「打开原始目录」和「打开 MQSim 目录」都指向该会话目录。WSL 优先使用 Windows 文件资源管理器，Linux 桌面依次尝试 `xdg-open` 和 `gio open`。Ubuntu 可安装 `xdg-utils` 并配置默认文件管理器。

`capture.blktrace` 用文本编辑器打开会显示乱码。进入会话目录后，可用 `blkparse -i - < capture.blktrace | less` 查看事件。点击「导出 MQSim」后，只有匹配到可导出读写请求的设备才会生成对应的 `.trace` 文件。指定 PID 时，原始文件有数据也可能没有匹配该主线程的请求。

### 采集护栏、队列深度与导出格式

长时采集默认预留 2048 MiB，可在设置中调整。采集进程检查输出分区，当可用空间降至预留阈值时自动停止，并在会话中显示原因。建议将追踪文件写到另一块磁盘，以减少采集对目标设备的影响。指定 PID 的长时分析只归集能复核身份的主线程请求，原始文件仍保留所选设备的请求。

I/O 特征预览包括读写比例、块大小分布、LBA 抽样、队列深度均值和峰值。队列深度按设备匹配派发与完成事件（`D → C`）。缺少派发事件时优先尝试 `I → C`，再尝试 `Q → C`，页面会标注包含排队时间的回退口径。存在派发事件但无法匹配完成时，该设备没有可用的队列深度结果。

- **TXT** 适用于已停止且无已知事件丢失的长时会话。按原始顺序流式写出下发的读写请求（`D` 事件），不是时间排序后的回放文件。制表符分隔的六列为 `time_ns`（内核时间戳）、`device`、`pid`、`rw`（R/W）、`lba`（512 字节扇区）和 `bytes`。指定进程时仅保留会话生存边界内的主线程请求。请在支持硬链接的本地目录选择新文件名，不覆盖已有文件。
- **MQSim** 的无表头五列依次是相对时间（纳秒）、设备号（固定为 `0`）、起始 LBA、512 字节扇区数、读写标记（读 `1`、写 `0`）。长时多设备转换按设备分别导出，共用时间原点。回放时在工作负载配置中填写 `File_Path`，将 `Time_Unit` 设为 `NANOSECOND`，同时确保仿真设备的地址范围覆盖轨迹。
- **fio** 可从已停止且无已知事件丢失的长时会话导出。选定设备和可写测试目录后，原生保存框生成 `.fio` 文件。配置根据轨迹估算随机比例（`percentage_random`）、块大小分布（`bssplit`）和队列深度（`iodepth`）。混合读写配置还会写入读请求百分比（`rwmixread`）。保存为 `workload.fio` 后可在该文件所在目录运行 `fio --parse-only ./workload.fio` 校验配置语法，手动运行配置才会产生实际读写负载。

## 开发检查与验证矩阵

在 Linux 仓库根目录执行。先按源码方式准备依赖。Python 功能检查和打包后通信检查使用命令块中生成的 Rust 工作进程路径。安装了 `fio` 时，相关测试也会调用它校验配置语法。

| 检查项 | 执行命令 | 验证目标 |
| --- | --- | --- |
| TypeScript | `npm --prefix frontend run react:check` | 页面与桌面通信类型 |
| 前端单测 | `npm --prefix frontend run test:unit` | 状态订阅、键盘交互、风险确认、筛选与导出 |
| 桌面构建 | `REDESK_PYTHON="$PWD/.venv-linux/bin/python" npm --prefix frontend run build:desktop` | 静态资源构建与目标平台 Sidecar 打包 |
| Rust 检查 | `cargo check --locked --manifest-path src-tauri/Cargo.toml` | 锁定依赖下的宿主与原生模块编译检查 |
| Rust 单测 | `cargo test --locked --manifest-path src-tauri/Cargo.toml` | 原生路由、扫描、系统监测与轨迹导出 |
| Rust 可执行文件 | `cargo build --locked --manifest-path src-tauri/Cargo.toml` | 生成后续检查使用的 `redesk` 工作进程 |
| Python 功能检查 | `.venv-linux/bin/python -m unittest tools.check_linux_workspace tools.check_python_environments tools.check_process_limit_rules` | 扫描对照、文件身份、目录监测、环境清理和限额规则 |
| 原生查询与事件 | `.venv-linux/bin/python -m unittest tools.check_process_query tools.check_file_index tools.check_desktop_stream` | 身份校验、工作区隔离、只读回退、状态更新与缓存失效 |
| 长时轨迹检查 | `.venv-linux/bin/python -m tools.check_long_trace` | 长时轨迹解码、采集护栏与导出 |
| 打包后通信 | `node --experimental-strip-types frontend/tests/sidecar.smoke.ts "src-tauri/binaries/redesk-python-$host_target"` | 打包后二进制的 JSON Lines 请求、事件与任务生命周期 |
| 增量通信 | `REDESK_STATE_STREAM=1 node --experimental-strip-types frontend/tests/sidecar.smoke.ts "src-tauri/binaries/redesk-python-$host_target"` | 验证增量推送、补帧与异常恢复 |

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
  .venv-linux/bin/python -m unittest tools.check_process_query tools.check_file_index tools.check_desktop_stream
  .venv-linux/bin/python -m tools.check_long_trace
  node --experimental-strip-types frontend/tests/sidecar.smoke.ts \
    "src-tauri/binaries/redesk-python-$host_target"
  REDESK_STATE_STREAM=1 node --experimental-strip-types frontend/tests/sidecar.smoke.ts \
    "src-tauri/binaries/redesk-python-$host_target"
)
```

## 许可证与文档声明

- 项目源代码使用 [Apache License 2.0](LICENSE)。
- 参赛文档（包括本 README）使用 [CC BY-SA 4.0](LICENSE-CC-BY-SA-4.0)。署名为 ReDesk 项目与贡献者。
- 第三方依赖遵循各自的许可证。
