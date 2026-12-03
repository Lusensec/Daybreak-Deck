# 破晓·工具箱（Daybreak Toolbox）

<div align="center">

<img src="images/daybreak_logo.png" width="72" alt="logo">

### 一套配置，多端可用 —— 打造属于自己的「趁手」工具库

[![版本](https://img.shields.io/badge/version-v2.3.22-orange)](https://github.com/Lusensec/Daybreak-Toolbox/releases)
[![Python](https://img.shields.io/badge/python-3.10%2B-blue)](requirements.txt)
[![平台](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-green)]()
[![许可](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-Lusensec%2FDaybreak-Toolbox-black)](https://github.com/Lusensec/Daybreak-Toolbox)
[![Gitee](https://img.shields.io/badge/Gitee-lusensec%2FDaybreak-Toolbox-red)](https://gitee.com/lusensec/Daybreak-Toolbox)

</div>

## 它是什么

学习与实践途中会不断收集各种工具，把她们**分类汇总、一键启动**是繁琐但有必要的。破晓·工具箱做的就是这件事：
把散落各处的 exe / 脚本 / 文件夹 / 链接，组织成「菜单栏 → 导航栏 → 工具」三层结构，放进一个轻量 Web 界面里点一下就跑。

- **Web 形态**：Python 单进程桥接服务（127.0.0.1）+ 前端界面，一套配置多端可用；Windows 上默认弹出原生应用窗口（WebView2 渲染），亦可服务模式开浏览器
- **多场景**：红队、蓝队、渗透、日常办公……按菜单自由分类，色点区分
- **健壮**：绝对 / 相对路径、未安装、链接等多种情况分别处理，路径不存在的工具自动置灰，修好路径即恢复

## 界面预览

**首页**：常用工具固定卡 + 快捷入口，一眼看全当前工具箱。

![首页](images/home.png)

**工具画布**：工具卡支持自定义 14px 图标（未设置时显示默认箱子图标），右上角标注启动方式，下方显示备注。

![工具画布](images/tools_canvas.png)

**工具箱设置**：菜单栏 / 导航栏 / 工具 三段化联动管理，添加工具时可直接为其选择图标。

![工具箱设置](images/settings_tools.png)

## 核心功能

| 功能 | 说明 |
| --- | --- |
| 自定义菜单 | 菜单栏（色点区分、显隐、重命名）→ 导航栏 → 工具，三层结构即数据 |
| 5 种启动方式 | 直接打开 / 命令行打开（`*` 占位）/ 文件夹打开 / 链接打开 / 下载链接（自动下载并回写路径） |
| 工具级自定义图标 | 工具管理或右键「修改图标」选择本地图片（png/jpg/webp/gif/bmp/ico，≤2MB），卡片左上角 14px 展示；图片落盘 `data/tool-icons`，源文件移动/删除不影响显示 |
| 菜单子窗口 | 顶栏菜单按钮直接拖出成独立子窗口（可拖动/拉伸/双击全屏），子窗口内导航行与主视图同款 |
| 首页置顶 | 工具右键「加入首页」，固定卡一键启动；已删工具自动剪枝 |
| 拖拽排序 | 菜单、导航、工具卡均支持拖拽调整顺序，即时持久化 |
| 内置浏览器 | 链接类工具可开内置标签（原生 WebView2 嵌入），规避 X-Frame-Options 限制，支持标签管理 |
| 全局快捷键 | 任意键或组合键直达菜单/导航/工具（设置 → 快捷键设置） |
| 程序内更新 | 对比 GitHub / Gitee 仓库 latest Release，一键下载安装 Windows 安装包（实时进度，装完自动重启） |
| 外观主题 | 浅色 / 深色 / 跟随系统；关闭行为可选「退出」或「最小化到托盘」 |

## 安装与启动

### 可执行程序（推荐）

各平台安装包见 [GitHub Releases](https://github.com/Lusensec/Daybreak-Toolbox/releases)（国内可用 [Gitee 镜像](https://gitee.com/lusensec/Daybreak-Toolbox)）：

| 平台 | 附件 | 说明 |
| --- | --- | --- |
| Windows | `Daybreak-Toolbox-<版本>-win-setup.exe`（安装版，默认 `%LOCALAPPDATA%\DaybreakToolbox` 免管理员）或 `-win-x64.zip`（绿色版） | 双击即开原生窗口；`--service` 参数可改为「常驻服务 + 浏览器」形态 |
| macOS | `-mac-arm64.zip` / `-mac-x64.zip` | 双击 `DaybreakToolbox.app`；首次 右键→打开 绕过 Gatekeeper |
| Linux | `-linux-x64.zip` | 解压后运行 `./DaybreakToolbox`（需系统含 WebKit 运行库） |

### 从源码运行

```
# 环境：Python 3.10+；Node 18+（仅首次构建前端需要）
pip install -r requirements.txt

cd web && pnpm install && pnpm build   # 已含 web/dist 可跳过
python -m bridge.main                  # 打开 http://127.0.0.1:8765/
python -m bridge.smoke                 # 全链路自检（另开终端，输出 SMOKE_OK 即正常）
```

## 目录与配置

| 路径 | 说明 |
| --- | --- |
| `bridge/` | Python 桥接服务（命令注册、工具执行、窗口/浮窗、托盘、更新） |
| `web/` | 前端（React + TS + Vite，构建产物在 `web/dist`） |
| `config/config.json` | **核心数据**：菜单栏 / 导航栏 / 工具定义（随仓库，含你的工具） |
| `config/update.json` | 更新仓库配置（可选） |
| `data/` | 运行时数据：WebView2 缓存、工具图标（gitignore） |
| `packaging/` | 打包与 Inno Setup 安装脚本 |

旧版配置文件首次启动自动迁移，无需手工处理。

## 安全说明

- 桥接服务**仅监听 127.0.0.1**；`/api/rpc` 与 `/api/events` 均需随机 token（启动自动生成并持久化在 gitignored 文件）
- 工具图标路由仅可读 `data/tool-icons` 目录内的白名单文件名
- 本工具箱是学习与研究工具，请仅对你有权限的系统使用

## 许可证

[MIT](LICENSE) © Lusensec
