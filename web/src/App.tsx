import { lazy, Suspense, useEffect, useState } from "react";
import { Routes, Route } from "react-router";
import AppShell from "./components/AppShell";
import FloatShell from "./features/floating/FloatShell";
import { LanLogin } from "./components/LanLogin";
import { AUTH_REQUIRED_EVENT, hasStoredToken, isLoopbackHost } from "./services/ws";
import { PlaceholderPage } from "./pages/PlaceholderPage";
import { HomePage } from "./pages/HomePage";

/** 路由级懒加载：工具画布拆成独立 chunk，首包只含 首页 + 壳。
 *  v2.1.3：系统固定功能面板（AI 对话 / 终端管理 / 编解码 / 汉英翻译 / 临时笔记）已移除，
 *  仅保留 首页 与 数据驱动的工具画布（/tools/:menu/:nav）。 */
const ToolCanvas = lazy(() => import("./pages/ToolCanvas").then((m) => ({ default: m.ToolCanvas })));
/** 内置浏览器页同样懒加载：仅在打开「链接打开」类工具时才需要 */
const BrowserPage = lazy(() => import("./pages/BrowserPage").then((m) => ({ default: m.BrowserPage })));
/** 工作流：列表与画布编辑共用同一个懒加载 chunk（列表/节点面板/编辑器一并按需加载） */
const WorkflowListPage = lazy(() => import("./pages/WorkflowPage").then((m) => ({ default: m.WorkflowListPage })));
const WorkflowEditorPage = lazy(() => import("./pages/WorkflowPage").then((m) => ({ default: m.WorkflowEditorPage })));
/** 全局 Agent：列表与详情共用一个懒加载 chunk；详情页经「迁移模型」排他门控
 *  （该 Agent 已拖出为子窗口时，主窗口渲染「已脱离」占位而非完整页，避免双实例双写） */
const AgentListPage = lazy(() => import("./pages/AgentsPage").then((m) => ({ default: m.AgentListPage })));
const AgentDetailGate = lazy(() => import("./features/agent/AgentDetailGate").then((m) => ({ default: m.default })));
/** 知识库独立页：与 工作台设置 → 知识库 共用同一套管理面板 */
const KnowledgePage = lazy(() => import("./pages/KnowledgePage").then((m) => ({ default: m.KnowledgePage })));
/** 知识库详情页（/knowledge/:id）：内容浏览 + 导入/重命名 */
const KnowledgeDetailPage = lazy(() => import("./pages/KnowledgeDetailPage").then((m) => ({ default: m.KnowledgeDetailPage })));
/** 仅开发态：UI 原语预览页（生产构建不注册该路由） */
const UiPreviewPage = lazy(() => import("./pages/UiPreviewPage").then((m) => ({ default: m.UiPreviewPage })));

/** 懒块加载中的占位（本地 127.0.0.1 毫秒级；用已有样式类，不引入额外 CSS） */
function PageLoader() {
  return <div className="tool-canvas__empty" style={{ padding: 24 }}>加载页面中…</div>;
}

/** 按 Agent id 给详情页加 key：切换 Agent 时重建组件，
 *  避免 sending / 停止态 / 审批卡片 / 输入草稿等页面级状态串到另一个 Agent */
function AgentDetailRoute() {
  return <AgentDetailGate />;
}

/** 原生浮动子窗口（bridge/float_service.py 创建）加载同一 SPA，用 ?float=1 区分渲染分支 */
const IS_FLOAT_WINDOW =
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get("float") === "1";

/** 非回环来源（局域网经 http://<IP>:端口 访问）才需要局域网访问口令登录 */
const NEEDS_LAN_LOGIN = typeof window !== "undefined" && !isLoopbackHost();

export default function App() {
  // 局域网登录态：无已存 token → 先渲染登录页，登录成功后才挂载应用
  const [lanAuthed, setLanAuthed] = useState(() => !NEEDS_LAN_LOGIN || hasStoredToken());
  useEffect(() => {
    if (!NEEDS_LAN_LOGIN) return;
    // 桥接回 401（口令被重置/token 失效）→ 退回登录页
    const onAuthRequired = () => setLanAuthed(false);
    window.addEventListener(AUTH_REQUIRED_EVENT, onAuthRequired);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onAuthRequired);
  }, []);

  if (IS_FLOAT_WINDOW) {
    return (
      <Suspense fallback={<PageLoader />}>
        <FloatShell />
      </Suspense>
    );
  }
  if (NEEDS_LAN_LOGIN && !lanAuthed) {
    return <LanLogin onSuccess={() => setLanAuthed(true)} />;
  }
  return (
    <Suspense fallback={<PageLoader />}>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<HomePage />} />
          {/* 数据驱动工具画布：/tools/:menu/:nav（nav 可缺省=首页） */}
          <Route path="tools/:menu" element={<ToolCanvas />} />
          <Route path="tools/:menu/:nav" element={<ToolCanvas />} />
          {/* 内置浏览器：/browser/:menu/:name（多标签常驻，iframe 按标签挂载） */}
          <Route path="browser/:menu/:name" element={<BrowserPage />} />
          {/* 全局 Agent：定义库 + 详情对话（数据在 data/agents） */}
          <Route path="agents" element={<AgentListPage />} />
          <Route path="agents/:id" element={<AgentDetailRoute />} />
          {/* 知识库：独立页面（与 工作台设置 → 知识库 共用同一套管理面板） */}
          <Route path="knowledge" element={<KnowledgePage />} />
          <Route path="knowledge/:id" element={<KnowledgeDetailPage />} />
          {/* 工作流：列表 + 节点画布编辑（数据在 data/workflows，不进 config.json） */}
          <Route path="workflows" element={<WorkflowListPage />} />
          <Route path="workflows/:id" element={<WorkflowEditorPage />} />
          {/* 开发态原语预览：/__ui（生产不注册） */}
          {import.meta.env.DEV ? <Route path="__ui" element={<UiPreviewPage />} /> : null}
          <Route path="*" element={<PlaceholderPage title="404" hint="路由不存在" />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
