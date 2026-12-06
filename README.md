# 破晓工作台（Daybreak Deck）

> 面向 Windows 的桌面工作台：菜单栏、导航栏、工具与工作流，全都可以按自己的方式组织。

破晓工作台把本机工具、网页入口、脚本、工作流和 AI Agent 收进同一张台面。菜单和导航完全由 `config.json` 驱动，改配置即可重排；也可以直接在工作台里增删工具、拖拽调整顺序。

[English](README.en.md)

[![版本](https://img.shields.io/badge/version-v3.1.15-orange)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-blue)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Python](https://img.shields.io/badge/Python-3.10+-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Frontend](https://img.shields.io/badge/Frontend-React%20%2B%20Vite-61DAFB?logo=react&logoColor=black)](web/)
[![许可证](https://img.shields.io/badge/license-MIT-green)](https://github.com/Lusensec/Daybreak-Deck/blob/main/LICENSE)

## 功能

- **三层菜单**：菜单 → 导航 → 工具，全部由 `config.json` 驱动；改配置或重启即可重排，无需改代码。
- **工具入口**：支持本机 exe / 脚本 / 文件夹 / URL，以及内置 WebView2 浏览器；工作台里可直接增删、拖拽排序。
- **工作流画布**：在无限画布上编排工具节点与 AI 节点，把多个工具串成可重复执行的流程。
- **AI Agent**：节点级模型配置，支持多家 OpenAI 兼容服务；可结合 MCP 与 Skill 扩展能力。
- **Skill 社区**：内置 SkillHub 榜单、搜索、一键安装与更新。
- **全局快捷键**：可配置组合键，直接唤起常用工具。
- **系统托盘**：最小化到托盘常驻，右键快速打开或退出。
- **本地优先**：菜单、日志与运行数据都在本机；AI 请求按节点配置直连服务商。

## 安装

从 [GitHub Releases](https://github.com/Lusensec/Daybreak-Deck/releases) 或 [Gitee Releases](https://gitee.com/lusensec/Daybreak-Deck/releases) 下载：

| 产物 | 说明 |
| --- | --- |
| `Daybreak-Deck-<版本>-win-setup.exe` | 安装版，默认装到 `%LOCALAPPDATA%\DaybreakToolbox`，无需管理员权限 |
| `Daybreak-Deck-<版本>-win-x64.zip` | 绿色版，解压后运行 `DaybreakDeck.exe` |

安装目录与旧版保持一致，升级时自动清理旧的 `DaybreakToolbox.exe` 和旧快捷方式，原有 `config/` 配置不会丢失。

## 从源码运行

### 方式一：一键运行（推荐）

```bash
pip install -r requirements.txt
python run_bridge.py
```

默认在 `127.0.0.1:8765` 启动服务并弹出原生窗口。首次运行自动在 exe / 脚本同目录创建 `config/`，写入一份默认菜单配置。

### 方式二：开发模式（热更新）

```bash
pip install -r requirements.txt

# 终端 1：后端
python -m bridge.main

# 终端 2：前端（Vite，默认 5173）
cd web
pnpm install
pnpm dev
```

### 仅 Web 模式

```bash
python run_bridge.py --service
```

启动后默认打开 `http://127.0.0.1:8765/`，可手动复制到局域网其他设备访问（默认无鉴权）。

## 目录结构

| 目录 / 文件 | 作用 |
| --- | --- |
| `bridge/` | Python 后端：桥接逻辑、菜单/配置、工作流、AI、更新、Skill 社区 |
| `web/` | React + Vite 前端，`pnpm build` 产物为 `web/dist/` |
| `packaging/` | 打包与安装程序配置（PyInstaller / Inno Setup / macOS / Linux） |
| `config/` | 菜单配置 `config.json`、更新仓库 `update.json`（运行时生成，勿提交本机配置） |
| `tests/` | pytest 测试套件 |
| `run_bridge.py` | 启动入口 |

## 打包

参见 [`packaging/README.md`](packaging/README.md)。

- Windows：PyInstaller `--onedir` + Inno Setup，产物 `DaybreakDeck.exe`。
- macOS / Linux：分别在本机运行 `packaging/build_mac.sh`、`packaging/build_linux.sh`；PyInstaller 不能交叉编译。
- 安装包排除运行时生成的 `data/`、`config/` 与日志；首次启动自动重建。

## 已知限制

- 仅 Windows 10/11 为官方发行平台；macOS / Linux 需自行构建。
- 原生窗口依赖 WebView2 Runtime；缺失时自动降级为「服务 + 默认浏览器」。
- 安装包未做代码签名，Windows SmartScreen 可能提示「未知发布者」。
- `config/` 下可能包含 `llm.json`、`ssh_hosts.json`、`bridge_secrets.json` 等敏感配置，请勿提交或分享。

## 许可证

[MIT](LICENSE)
