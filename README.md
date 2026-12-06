# 破晓工作台（Daybreak Deck）

> 面向 Windows 的桌面工作台：菜单栏、导航栏、工具与工作流，全都可以按自己的方式组织。

破晓工作台把本机工具、网页入口、脚本、工作流和 AI Agent 收进同一张台面。菜单与导航完全由 `config.json` 驱动，改配置即可重排；也可以直接在工作台里增删工具、拖拽排序。

[English](README.en.md)

[![版本](https://img.shields.io/badge/version-v3.1.18-orange)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-blue)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Python](https://img.shields.io/badge/Python-3.10+-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Frontend](https://img.shields.io/badge/Frontend-React%20%2B%20Vite-61DAFB?logo=react&logoColor=black)](web/)
[![许可证](https://img.shields.io/badge/license-MIT-green)](https://github.com/Lusensec/Daybreak-Deck/blob/main/LICENSE)

![破晓工作台首页](docs/screenshots/home.png)

## 为什么选择它

- **一个台面，收拢所有入口**：本机 exe、脚本、文件夹、网页链接、内置浏览器标签，统一放在可按菜单分类的工具画布上。
- **配置即界面**：菜单、导航、工具都来自 `config.json`，改文件、重启或直接在界面里编辑都能立即生效，无需改代码。
- **工具能串起来**：可视化工作流把多个工具与 AI 节点编排成可重复执行的流程，支持变量、条件、循环、并发与定时。
- **AI 不只是一个聊天框**：Agent 节点可绑定模型、工具、MCP、Skill、知识库与工作区，真正动手操作本机与浏览器。
- **本地优先**：菜单、日志、运行数据都留在本机；AI 请求按节点配置直连服务商。

## 可自由编排的工作台

![工具画布](docs/screenshots/tools.png)

- **三层菜单**：菜单 → 导航 → 工具，层级、配色、显示状态都在配置里定义。
- **五种启动方式**：直接打开、命令行打开、文件夹打开、链接打开、下载链接。
- **工具卡**：支持备注、图标、右键改名/改路径/改运行方式、拖拽排序、加入首页固定。
- **内置浏览器**：链接类工具直接在应用内的 WebView2 标签中打开，多标签、地址栏导航、可拖出为独立子窗口。
- **搜索与拖出**：左侧菜单支持搜索；菜单与导航可以拖出成浮动小窗，随手悬浮在桌面。

## 可视化工作流

![工作流画布](docs/screenshots/workflow-editor.png)

- **丰富节点**：开始 / 结束、代码运行（Python / Node）、IF 选择器、循环、批处理、变量聚合、异步任务。
- **工具与 AI 节点**：工具、命令、HTTP 请求、延时、AI 对话、图片 / 视频 / 音频模型，以及完整的一套浏览器操作节点（打开、等待、点击、输入、提取、执行 JS、截图）。
- **画布交互**：无限画布、缩放平移、框选多选、右键批量取消链接与删除、缩略图、网格吸附、1 秒防抖自动保存。
- **编排能力**：全局变量与画布局部变量、`${global.x}` / `${local.x}` 引用、调用其它工作流并映射输入输出、定时执行与运行日志。

## 节点级 AI Agent

![Agent 节点配置](docs/screenshots/workflow-agent.png)

- **模型自由选**：任意 OpenAI 兼容服务，节点可单独覆盖模型、接口地址、密钥、温度与输出上限。
- **能力可组合**：按节点勾选本机文件读写、命令执行、浏览器自动化、插件、MCP 服务、Skill 与知识库。
- **Skill 社区**：内置 SkillHub 榜单与搜索，一键安装与更新社区 Skill。
- **子 Agent**：全局配置子智能体后，主 Agent 可把它当作工具按需调用，支持递归深度、循环调用与超时保护。
- **可观测**：每个节点记录运行日志与耗时，可展开查看、定位到日志目录；失败信息统一在右上角提示完整详情。

## 全局变量与复用

- **全局变量**：跨工作流共享固定配置（接口地址、令牌、常用参数），保存前校验命名与类型。
- **局部变量**：每个工作流独立维护，循环、批处理等子画布自动继承父级变量。
- **变量选择器**：节点参数、条件比较、输入映射处一键插入全局、局部或上游节点变量。

## 工作台设置

![工作台设置](docs/screenshots/settings.png)

菜单栏、导航栏、工具、AI 模型、快捷键、更新与通用选项集中管理；支持浅色 / 深色 / 跟随系统主题，关闭时最小化到托盘。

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
