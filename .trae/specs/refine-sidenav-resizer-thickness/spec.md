# 侧栏拖拽边条不再变粗 Spec

## Why
左侧导航栏右边缘的拖拽热区宽 12px，悬停/拖动时会整块填充浅蓝（`--accent-lo`），视觉上像一条细边框突然变粗成色块，影响观感。

## What Changes
- 拖拽热区仍保持 12px 宽、`col-resize` 光标与拖拽调宽能力不变；
- 取消热区整块背景高亮：静止、悬停、拖动三种状态下视觉宽度完全一致，只保留侧栏原有的 1px 右边框作为分隔线；
- 不改变侧栏宽度拖拽逻辑（`startResize` 的 window 级监听）与折叠态隐藏行为。

## Impact
- Affected specs: 左侧导航栏外观 / 侧栏宽度拖拽
- Affected code: `web/src/components/SideNav.css`（`.side-nav__resizer` 及其 `:hover` 规则）

## MODIFIED Requirements
### Requirement: 侧栏拖拽边条视觉
系统 SHALL 在左侧导航栏右边缘提供不可见的拖拽热区，且该热区在悬停与拖动过程中不得改变可见粗细。

#### Scenario: 悬停边条
- **WHEN** 鼠标移入侧栏右边缘 12px 热区
- **THEN** 光标变为 `col-resize`，界面不出现额外的宽色块，边条视觉宽度与静止时一致

#### Scenario: 拖动调整宽度
- **WHEN** 按住右边缘向左/向右拖动
- **THEN** 侧栏宽度随鼠标变化，边条本身始终不显示 12px 宽的浅蓝色块

#### Scenario: 折叠态
- **WHEN** 侧栏处于折叠（52px 图标条）状态
- **THEN** 热区不渲染，行为与现状一致
