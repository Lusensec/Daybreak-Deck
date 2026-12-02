# Tasks

- [x] Task 1: 侧栏头部新增版本号展示
  - [x] SubTask 1.1: `SideNav.tsx` 启动时调用 `app.env` 获取 `version`，失败静默忽略
  - [x] SubTask 1.2: 展开态在「破晓·工具箱」右侧渲染 `v{version}`（小号、次要色，折叠态不渲染），并在 `SideNav.css` 补样式，确保不与头部按钮重叠
- [x] Task 2: 收缩态品牌字由「破」改为「晓」（仅改显示文本，点击/tooltip 行为不变）
- [x] Task 3: 修复内置浏览器右侧白色窄条
  - [x] SubTask 3.1: `bridge/native_browser.py` 中 WebView2 宿主容器 `BackColor` 由白色改为深色面板色
  - [x] SubTask 3.2: 原生 WebView2 初始化时注入页面级滚动条样式（深色轨道/滑块，深色主题下不显示白色轨道），保留滚轮/键盘滚动；注入失败仅记录日志
  - [x] SubTask 3.3: `BrowserPage.css` 中 iframe 回退背景由 `#fff` 改为面板色，避免加载/尺寸变化时露白
- [x] Task 4: 版本升级至 v2.3.19 并补充更新说明（`update_service._VERSIONS`），同步 `web/package.json`、`packaging/windows/_defines.inc`、`tests/test_window_env.py`
- [x] Task 5: 验证并发布：`python -m pytest`、`cd web; pnpm build`、`pnpm lint` 通过；PyInstaller + Inno Setup 打包，推送 GitHub/Gitee 并创建 Release

# Task Dependencies
- Task 4 依赖 Task 1-3 完成
- Task 5 依赖 Task 1-4 完成
- Task 1 与 Task 2、Task 3 互相独立，可并行
