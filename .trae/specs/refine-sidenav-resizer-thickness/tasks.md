# Tasks

- [ ] Task 1: 调整侧栏拖拽热区视觉：取消 `.side-nav__resizer:hover` 的整块浅蓝背景，使热区在静止 / 悬停 / 拖动时视觉宽度一致（保留 12px 透明热区与 `col-resize` 光标）
  - [ ] SubTask 1.1: 修改 `web/src/components/SideNav.css` 中 `.side-nav__resizer` 的悬停规则（去除 12px 背景填充，必要时仅保留原有 1px 分隔线）
  - [ ] SubTask 1.2: 确认 `.side-nav` 原有 `border-right: 1px solid var(--border)` 仍作为唯一可见分隔线，折叠态不渲染热区
- [ ] Task 2: 验证：`pnpm build` 与 `pnpm lint` 通过；手动确认悬停/拖动时边条无变粗、拖拽调宽仍生效

# Task Dependencies
- 无（单文件样式调整，Task 2 依赖 Task 1）
