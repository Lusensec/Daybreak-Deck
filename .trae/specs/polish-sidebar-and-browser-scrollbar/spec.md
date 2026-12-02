# 侧栏版本号、收缩品牌字与浏览器白条修复 Spec

## Why
1）侧栏头部标题右侧有较宽空白，缺少版本号展示，确认当前版本需进设置页；2）收缩态品牌字「破」与完整品牌「破晓·工具箱」首字重复、语义不完整；3）深色主题下内置浏览器页右侧出现一条纯白窄条（滚动条轨道/原生宿主白底），在深色界面中非常刺眼，收缩侧栏后更明显。

## What Changes
- 侧栏展开态：在「破晓·工具箱」标题右侧展示当前版本号（形如 `v2.3.19`，小号、次要色），数据来自 `app.env` 的 `version`；折叠态不显示。
- 收缩态品牌字由「破」改为「晓」，点击行为（展开侧栏）与 tooltip 保持不变。
- 内置浏览器右侧白条修复：
  - 原生 WebView2 宿主容器背景色由白色改为深色面板色，避免任何尺寸差导致露白；
  - 原生 WebView2 注入页面级滚动条样式（滚动条轨道/滑块深色；深色主题下隐藏轨道宽度），保留滚轮/键盘滚动能力；
  - iframe 回退模式：iframe 背景由 `#fff` 改为面板色，避免加载/尺寸变化时露白（深色主题）。
- 版本号升级到 v2.3.19，并在更新记录中补充本次三项说明。

## Impact
- Affected specs: 左侧导航栏头部 / 收缩态品牌标识 / 内置浏览器页面外观
- Affected code:
  - `web/src/components/SideNav.tsx`、`web/src/components/SideNav.css`
  - `bridge/native_browser.py`
  - `web/src/pages/BrowserPage.css`
  - 版本单一来源：`bridge/update_service.py`、`web/package.json`、`packaging/windows/_defines.inc`、`tests/test_window_env.py`

## ADDED Requirements
### Requirement: 侧栏版本号展示
系统 SHALL 在左侧导航栏展开态的标题右侧展示当前应用版本号，版本值必须来自后端单一来源，不得在前端硬编码。

#### Scenario: 正常展示
- **WHEN** 应用启动且 `app.env` 返回 `version`
- **THEN** 侧栏标题「破晓·工具箱」右侧显示 `v{version}`，小号、次要色，不与展开/折叠按钮重叠

#### Scenario: 版本获取失败
- **WHEN** `app.env` 请求失败或未返回 version
- **THEN** 版本号区域不渲染任何占位文本，布局不塌陷

#### Scenario: 折叠态
- **WHEN** 侧栏折叠为 52px 图标条
- **THEN** 不展示版本号，仅展示品牌字

## MODIFIED Requirements
### Requirement: 收缩态品牌标识
收缩态品牌字 SHALL 为「晓」（原为「破」），点击仍等同于「展开导航栏」。

#### Scenario: 折叠后点击
- **WHEN** 用户点击折叠态的品牌字「晓」
- **THEN** 侧栏展开，头部恢复标题与版本号展示

### Requirement: 内置浏览器右侧无白色窄条
系统 SHALL 保证内置浏览器页在深色主题下右侧不出现纯白窄条；滚动能力不受影响。

#### Scenario: 收缩侧栏
- **WHEN** 在浏览器页点击折叠左侧导航栏
- **THEN** 浏览器内容区宽度平滑变化，右侧不出现白色窄条

#### Scenario: 页面内容超出一屏
- **WHEN** 内嵌页面可纵向滚动
- **THEN** 滚动条轨道不呈刺眼白色（隐藏或深色），滚轮与键盘滚动仍可用

#### Scenario: iframe 回退模式
- **WHEN** 原生 WebView2 不可用而使用 iframe
- **THEN** iframe 区域不出现白底窄条，内容区铺满
