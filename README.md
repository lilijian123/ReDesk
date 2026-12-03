# ReDesk

ReDesk 面向 Linux，使用 Tauri 与 React 构建桌面界面，Python Sidecar 提供本地服务。

## 开发启动

在 Linux 中安装 Rust、Node.js 22 和 Tauri 构建依赖后，执行：

~~~bash
python3 -m venv .venv-linux
.venv-linux/bin/python -m pip install -r requirements.txt pyinstaller
npm ci --prefix frontend
bash run.sh
~~~

[Linux 构建依赖](https://v2.tauri.app/start/prerequisites/#linux)

## 许可证

- 项目源代码使用 [Apache License 2.0](LICENSE)。
- 参赛文档（包括本 README）使用 [CC BY-SA 4.0](LICENSE-CC-BY-SA-4.0)。署名信息为 ReDesk 项目与贡献者。
- 第三方依赖遵循各自的许可证。
