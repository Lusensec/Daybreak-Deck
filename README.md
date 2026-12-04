# 破晓·工具箱（Daybreak Toolbox）

<div align="center">

<img src="images/daybreak_logo.png" width="72" alt="logo">

### 把常用工具、脚本与网页入口，收进一个桌面应用

[![版本](https://img.shields.io/badge/version-v3.1.1-orange)](https://github.com/Lusensec/Daybreak-Toolbox/releases)
[![Python](https://img.shields.io/badge/python-3.10%2B-blue)](requirements.txt)
[![平台](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-green)]()
[![许可](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-Lusensec%2FDaybreak-Toolbox-black)](https://github.com/Lusensec/Daybreak-Toolbox)
[![Gitee](https://img.shields.io/badge/Gitee-lusensec%2FDaybreak-Toolbox-red)](https://gitee.com/lusensec/Daybreak-Toolbox)

</div>

## 它是什么

日常学习和工作里，工具总是越攒越多：exe、脚本、绿色软件、常用文件夹、收藏的网址……散落在磁盘、收藏夹和桌面，用完就忘。

破晓·工具箱是一个 **Windows 桌面应用**，把这些内容组织成「菜单栏 → 导航栏 → 工具」三层结构，点一下就能启动。安装后常驻托盘，随用随开。

- **桌面应用优先**：双击安装包即用，原生窗口（WebView2 渲染），支持托盘常驻、全局快捷键、开机即用；无需部署服务、无需打开浏览器
- **不止攻防**：办公效率、资料归档、运维巡检、开发调试、学习笔记、安全测试……只要是「常用的一堆东西」，都能收进来
- **双工作台**：保留原有「菜单 → 导航 → 工具」工具画布，新增独立的「工作流」画布，用节点把多个工具与浏览器操作串成跨步骤流程
- **分类自由**：菜单与导航自己定义，色点区分，支持拖拽排序、拖出成独立子窗口
- **健壮**：绝对 / 相对路径、未安装、链接等多种情况分别处理，路径不存在的工具自动置灰，修好路径即恢复

## 界面预览

**首页**：左侧是菜单总览，右侧是各菜单的卡片入口（导航数 / 工具数与快捷入口一目了然）。

![首页](images/home.png)

**工具画布**：进入某个导航后，常用工具以卡片展示。支持自定义图标（未设置时显示默认箱子图标），右上角标注启动方式，下方显示备注。

![工具画布](images/tools_canvas.png)

**工具箱设置**：菜单栏 / 导航栏 / 工具 三段化联动管理，添加工具时可直接为其选择图标。

![工具箱设置](images/settings_tools.png)

## 核心功能

| 功能 | 说明 |
| --- | --- |
| 桌面应用 | Windows 安装包一键安装，原生窗口 + 托盘常驻；关闭行为可选「退出」或「最小化到托盘」 |
| 自定义菜单 | 菜单栏（色点区分、显隐、重命名）→ 导航栏 → 工具，三层结构即数据 |
| 5 种启动方式 | 直接打开 / 命令行打开（`*` 占位）/ 文件夹打开 / 链接打开 / 下载链接（自动下载并回写路径） |
| 工具级自定义图标 | 工具管理或右键「修改图标」选择本地图片（png/jpg/webp/gif/bmp/ico，≤2MB），卡片左上角 14px 展示；图片落盘 `data/tool-icons`，源文件移动/删除不影响显示 |
| 菜单子窗口 | 顶栏菜单按钮直接拖出成独立子窗口（可拖动/拉伸/双击全屏），子窗口内导航行与主视图同款 |
| 首页置顶 | 工具右键「加入首页」，固定卡一键启动；已删工具自动剪枝 |
| 拖拽排序 | 菜单、导航、工具卡均支持拖拽调整顺序，即时持久化 |
| 内置浏览器 | 链接类工具可在应用内打开（原生 WebView2 嵌入），规避 X-Frame-Options 限制，支持标签管理；可选开启网页调试；同一浏览器可作为工作流节点被自动操作 |
| 工作流画布 | 独立「工作流」入口，节点式编排工具、命令、HTTP、延时与浏览器操作；支持连线、变量传递、实时日志、停止运行与浏览器预览 |
| 全局快捷键 | 任意键或组合键直达菜单/导航/工具（设置 → 快捷键设置） |
| 程序内更新 | 对比 GitHub / Gitee 仓库 latest Release，一键下载安装 Windows 安装包（实时进度，装完自动重启） |
| 外观主题 | 浅色 / 深色 / 跟随系统 |

## 适用场景

- **办公效率**：把 Word/Excel 模板、常用文件夹、内部系统网址、截图工具放在一起，一个入口全搞定
- **多应用汇总**：一个项目一套导航，开发、测试、打包、部署各阶段的命令与工具集中管理
- **运维与巡检**：服务器链接、远程工具、日志与监控入口按环境分组，避免翻收藏夹
- **安全测试**：红队 / 蓝队 / CTF 工具分菜单归档，命令行参数可预置，点开即用
- **学习与资料**：教程、题库、在线工具、本地笔记分类存放，找起来不费劲

## 安装与启动

### 安装包（推荐）

Windows 安装包见 [GitHub Releases](https://github.com/Lusensec/Daybreak-Toolbox/releases)（国内可用 [Gitee 镜像](https://gitee.com/lusensec/Daybreak-Toolbox)）：

| 附件 | 说明 |
| --- | --- |
| `Daybreak-Toolbox-<版本>-win-setup.exe` | 安装版，默认装到 `%LOCALAPPDATA%\DaybreakToolbox`，无需管理员权限 |
| `Daybreak-Toolbox-<版本>-win-x64.zip` | 绿色版，解压后运行 `DaybreakToolbox.exe` |

macOS / Linux 可从源码运行（见下）。

### 从源码运行

```
# 环境：Python 3.10+；Node 18+（仅首次构建前端需要）
pip install -r requirements.txt

cd web && pnpm install && pnpm build   # 已含 web/dist 可跳过
python -m bridge.main                  # 启动桌面应用；加 --service 则以本地服务形态运行
python -m bridge.smoke                 # 全链路自检（另开终端，输出 SMOKE_OK 即正常）
```

## 目录与配置

| 路径 | 说明 |
| --- | --- |
| `bridge/` | Python 桌面端（命令注册、工具执行、窗口/浮窗、托盘、更新） |
| `web/` | 界面层（React + TS + Vite，构建产物在 `web/dist`，已随包分发） |
| `config/config.json` | **核心数据**：菜单栏 / 导航栏 / 工具定义（随仓库，含你的工具） |
| `config/update.json` | 更新仓库配置（可选） |
| `data/` | 运行时数据：WebView2 缓存、工具图标（gitignore） |
| `packaging/` | 打包与 Inno Setup 安装脚本 |

旧版配置文件首次启动自动迁移，无需手工处理。

## 安全说明

- 桌面模式下所有通信仅在本机（127.0.0.1），`/api/rpc` 与 `/api/events` 均需随机 token（启动自动生成并持久化在 gitignored 文件）
- 工具图标路由仅可读 `data/tool-icons` 目录内的白名单文件名
- 本工具箱是学习与研究工具，请仅对你有权限的系统使用

## 许可证

[MIT](LICENSE) © Lusensec
