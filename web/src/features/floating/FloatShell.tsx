import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { Routes, Route, useLocation, useNavigate } from "react-router";
import { Minus, X } from "lucide-react";
import { connectBridge, fetchBridgeToken, sendCommand, sendCommandFast } from "../../services/ws";
import { useLiveRunBootstrap } from "../agent/liveRun";
import { bindMenuEvents, useMenuStore } from "../menu/store";
import { ToastHost } from "../../components/toast";
import { PromptDialogHost } from "../../components/PromptDialog";
import { ConfirmDialogHost } from "../../components/ConfirmDialog";
import { useSettingsModal } from "../../store/settingsModal";
import { FloatingMenuCanvas, renderMenuContent, isFixedMenu } from "./menuContent";
import { FLOAT_MIN, FLOAT_MAX } from "./detachStore";
import { syncBrowserTabs } from "./floatClient";
import { HANDLES, computeResizedRect, type Dir } from "../../components/WindowResizer";
import "./FloatingWindow.css";
import { ErrorBoundary, useRetryableLazy } from "../../components/ErrorBoundary";

const BRIDGE_HOSTED = !import.meta.env.DEV;
/** 工作流 / Agent 子窗口：复用主应用的编辑页与详情页（懒加载，避免首包变重） */
const WorkflowEditorLazy = lazy(() =>
  import("../../pages/WorkflowPage").then((m) => ({ default: m.WorkflowEditorPage })),
);
const WorkflowListLazy = lazy(() =>
  import("../../pages/WorkflowPage").then((m) => ({ default: m.WorkflowListPage })),
);
const AgentDetailLazy = lazy(() =>
  import("../../pages/AgentsPage").then((m) => ({ default: m.AgentDetailPage })),
);
const AgentListLazy = lazy(() =>
  import("../../pages/AgentsPage").then((m) => ({ default: m.AgentListPage })),
);
const KnowledgeDetailLazy = lazy(() =>
  import("../../pages/KnowledgeDetailPage").then((m) => ({ default: m.KnowledgeDetailPage })),
);

/**
 * 原生浮动子窗口页面（v2.3.2）。
 *
 * 由 bridge/float_service.py 创建独立 pywebview 窗口加载：
 *   /tools/:menu/:nav?float=1&kind=menu|nav&key=...&label=...
 * 该页面不渲染 AppShell（无侧栏/顶栏/路由），只由「自绘标题栏 + 菜单画布」组成：
 *  - 标题栏拖动走 float.drag（Win32 原生拖动，松手才返回）；
 *  - 关闭 → float.close（后端销毁窗口 → 广播 float.closed 让主窗口收回按钮态）；
 *  - 四边/四角透明热区流式 float.resize（位置与尺寸联动）；
 *  - 正文复用 FloatingMenuCanvas（kind=nav 时定位到该导航）或固定菜单页面。
 */
export default function FloatShell() {
  // 参数在挂载时冻结：浮窗内若发生路由跳转（如首页卡片），window.location.search 变化
  // 也不会把 kind/key/menu 冲掉导致窗口内容错乱。
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const key = params.get("key") ?? "";
  const rawKind = params.get("kind");
  const kind = (["nav", "browser", "workflow", "agent", "knowledge"].includes(rawKind ?? "")
    ? rawKind : "menu") as "menu" | "nav" | "browser" | "workflow" | "agent" | "knowledge";
  const menu = params.get("menu") ?? "首页";
  const nav = params.get("nav") ?? "首页";
  const url = params.get("url") ?? "";
  const target = params.get("target") ?? "";
  const label = params.get("label") ?? (key || menu);
  const isPage = kind === "workflow" || kind === "agent" || kind === "knowledge";
  // 订阅菜单数据：首帧菜单未加载时先显示默认蓝点，数据到达/改色后自动更新
  const menus = useMenuStore((s) => s.menus);
  const dotColor = menus.find((m) => m.name === menu)?.menu_color || "#2980b9";
  const { open: settingsOpen, closeModal } = useSettingsModal();
  // 设置弹窗可重试懒加载（chunk 加载失败可重新 import，避免子窗整屏白屏）
  const [SettingsModalLazy, retrySettingsModal] = useRetryableLazy(
    () => import("../../components/SettingsModal").then((m) => ({ default: m.SettingsModal })),
  );
  const resizeTeardown = useRef<null | (() => void)>(null);
  // 窗口左上角逻辑坐标缓存：挂载时预取 + 拖动过程同步更新，起拖首帧即可算出精确偏移
  // （不再用 clientX 近似兜底，DPI 缩放屏下不跳；drag_begin 仍保留用于全屏还原校准）
  const rectRef = useRef<{ x: number; y: number } | null>(null);
  const loc = useLocation();
  const navigate = useNavigate();

  // 浮窗是独立 JS 实例（无 AppShell）：顶层挂载共享的 live 快照聚合器（hook 规则要求
  // 组件顶层无条件调用）——agent.chat.* SSE 在本窗聚合进 useLiveRun，工作流/跨窗口
  // 发起的 Agent 对话才能在本窗 Agent 详情页实时渲染（思考/工具/正文）
  useLiveRunBootstrap();

  // 浮窗内的 SPA 跳转（如「首页」卡片）会丢掉查询串；补回 float=1，避免刷新后把
  // 独立子窗口变回主界面（内容仍由上面冻结的参数决定，这里只是保住 URL 身份）。
  useEffect(() => {
    if (loc.search.includes("float=1")) return;
    navigate({ pathname: loc.pathname, search: `?${params.toString()}` }, { replace: true });
  }, [loc.pathname, loc.search, navigate, params]);

  // 桥接引导：取 token → 连 SSE → 拉菜单数据（与 AppShell 的生产模式逻辑一致）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let token = localStorage.getItem("daybreak.token") ?? "";
      if (BRIDGE_HOSTED) {
        const t = await fetchBridgeToken();
        if (t) {
          token = t;
          localStorage.setItem("daybreak.token", t);
        }
      }
      if (cancelled) return;
      try {
        await connectBridge({ token: token || undefined });
        bindMenuEvents();
        // 浮窗是独立 JS 实例：一次性同步主窗口已开的浏览器标签（含 Agent 专属 浏览器::Agent-xxx），
        // 否则工作区「内置浏览器」看不到主窗口 Agent 正在操作的会话（回退 about:blank 错位）
        void syncBrowserTabs();
      } catch {
        /* 连接失败由画布内的加载态呈现 */
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    document.title = label;
  }, [label]);

  // 预取窗口矩形 + 通知 index.html 里的临时拖动条「FloatShell 拖动已就绪」：
  // 拖动条只在就绪标志置位后才撤，避免 React 首屏 head 一出现就交接、桥接未 online 时空窗。
  useEffect(() => {
    (window as unknown as { __floatDragReady?: boolean }).__floatDragReady = true;
    let alive = true;
    void sendCommandFast("float.get_rect", { key }).then((r) => {
      if (!alive) return;
      const rect = ((r as { rect?: { x?: number; y?: number } })?.rect ?? r) as { x?: number; y?: number };
      const rx = Number(rect.x);
      const ry = Number(rect.y);
      if (Number.isFinite(rx) && Number.isFinite(ry)) rectRef.current = { x: rx, y: ry };
    }).catch(() => {});
    return () => { alive = false; };
  }, [key]);

  /** 标题栏拖动：移动超过 3px 才真正开始（避免干扰双击全屏）。
   *  开始前先问后端要当前矩形；若处于双击全屏态，后端会先还原到原尺寸并让光标落在
   *  标题栏同一相对位置，然后前端用「光标屏幕坐标 - 窗口原点」的固定偏移流式跟随。 */
  function onHeadPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const head = e.currentTarget;
    const sx = e.screenX;
    const sy = e.screenY;
    const cx = e.clientX;
    const cy = e.clientY;
    const ratio = cx / Math.max(1, window.innerWidth);
    let started = false;
    let ready = false;
    let finished = false;
    let offX = 0;
    let offY = 0;
    let latest = { x: sx, y: sy };
    let queued = false;
    let inFlight = 0;
    let pending: { x: number; y: number } | null = null;
    try { head.setPointerCapture(e.pointerId); } catch { /* 旧浏览器 */ }

    // 至多一笔在途：慢 RTT 时合并中间帧（只保留最新坐标），避免拖动把请求堆满
    const flush = () => {
      if (!ready || inFlight > 0) return;
      const t = pending;
      pending = null;
      if (!t) return;
      inFlight += 1;
      rectRef.current = { x: t.x, y: t.y };
      void sendCommandFast("float.move", { key, x: t.x, y: t.y })
        .catch(() => {})
        .finally(() => {
          inFlight -= 1;
          if (pending) flush();
        });
    };
    const schedule = () => {
      queued = false;
      if (!ready) return;
      pending = { x: Math.round(latest.x - offX), y: Math.round(latest.y - offY) };
      flush();
    };
    const begin = () => {
      // 优先用预取/上次拖动缓存的真实窗口原点算偏移（DPI 缩放屏下也精确）；
      // 缓存未就绪才回退「screenX - clientX」近似兜底。
      const cached = rectRef.current;
      if (cached) {
        offX = sx - cached.x;
        offY = sy - cached.y;
      } else {
        offX = cx;
        offY = cy;
      }
      ready = true;
      schedule();
      // 后台校准：float.drag_begin 返回真实窗口矩形（含全屏还原/DPI 修正），就绪后覆盖偏移
      // 并补一帧，使拖动从「近似跟随」平滑过渡到「精确跟随」（不阻塞首帧）。
      void sendCommandFast(
        "float.drag_begin", { key, sx, sy, ratio, title_h: cy }, 5000,
      ).then((r) => {
        const rect = ((r as { rect?: { x?: number; y?: number } })?.rect ?? r) as { x?: number; y?: number };
        if (finished) return;
        const rx = Number(rect.x);
        const ry = Number(rect.y);
        if (Number.isFinite(rx)) offX = sx - rx;
        if (Number.isFinite(ry)) offY = sy - ry;
        if (Number.isFinite(rx) && Number.isFinite(ry)) rectRef.current = { x: rx, y: ry };
        schedule();
      }).catch(() => {});
    };
    const onMove = (ev: PointerEvent) => {
      latest = { x: ev.screenX, y: ev.screenY };
      if (!started) {
        if (Math.hypot(ev.screenX - sx, ev.screenY - sy) < 3) return;
        started = true;
        void begin();
        return;
      }
      if (queued) return;
      queued = true;
      requestAnimationFrame(schedule);
    };
    const teardown = (ev: PointerEvent) => {
      finished = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", teardown);
      window.removeEventListener("pointercancel", teardown);
      try { head.releasePointerCapture(ev.pointerId); } catch { /* 忽略 */ }
      latest = { x: ev.screenX, y: ev.screenY };
      if (started && ready) {
        pending = { x: Math.round(latest.x - offX), y: Math.round(latest.y - offY) };
        flush(); // 补最后一帧，窗口精确停在松手位置
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", teardown);
    window.addEventListener("pointercancel", teardown);
  }

  function closeSelf() {
    void sendCommand("float.close", { key })
      .catch(() => {})
      .finally(() => {
        try { window.close(); } catch { /* 忽略 */ }
      });
  }

  /** 最小化到任务栏：窗口几何收起，内容与主窗口「已脱离」占位均保持不动 */
  function minimizeSelf() {
    void sendCommand("float.minimize", { key }).catch(() => {});
  }

  /** 边缘/角落拉伸：四边 + 四角透明热区，任意方向都同时改变位置与尺寸。
   *  起始矩形向后端查询（真实 OS 窗口坐标）；rAF 节流 + 「至多一笔在途」背压。 */
  function startEdgeResize(dir: Dir, e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const grip = e.currentTarget;
    try { grip.setPointerCapture(e.pointerId); } catch { /* 旧浏览器 */ }
    const sx = e.screenX;
    const sy = e.screenY;
    let start: { x: number; y: number; width: number; height: number } | null = null;
    let ready = false;
    let finished = false;
    let latest = { x: sx, y: sy };
    let queued = false;
    let inFlight = 0;
    let pending: { x: number; y: number; width: number; height: number } | null = null;

    // 至多一笔在途：慢 RTT 时合并中间帧（只保留最新矩形），避免拖动把请求堆满
    const flush = () => {
      if (!ready || inFlight > 0) return;
      const t = pending;
      pending = null;
      if (!t) return;
      inFlight += 1;
      void sendCommand("float.resize", { key, ...t })
        .catch(() => {})
        .finally(() => {
          inFlight -= 1;
          if (pending) flush();
        });
    };
    const schedule = () => {
      queued = false;
      if (!ready || !start) return;
      pending = computeResizedRect(dir, start, latest.x - sx, latest.y - sy, FLOAT_MIN, FLOAT_MAX);
      flush();
    };
    const begin = async () => {
      try {
        const r = (await sendCommand("float.get_rect", { key })) as {
          rect?: { x: number; y: number; width: number; height: number } | null;
        };
        const rect = r?.rect;
        if (!rect || finished) return;
        start = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        ready = true;
        schedule();
      } catch { /* 桥接未就绪 */ }
    };
    const onMove = (ev: PointerEvent) => {
      latest = { x: ev.screenX, y: ev.screenY };
      if (queued) return;
      queued = true;
      requestAnimationFrame(schedule);
    };
    const teardown = (ev?: PointerEvent) => {
      if (finished) return;
      finished = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      try { if (ev) grip.releasePointerCapture(ev.pointerId); } catch { /* 忽略 */ }
      if (ev) latest = { x: ev.screenX, y: ev.screenY };
      resizeTeardown.current = null;
      if (ready && start) {
        pending = computeResizedRect(dir, start, latest.x - sx, latest.y - sy, FLOAT_MIN, FLOAT_MAX);
        flush(); // 补最后一帧，窗口精确停在松手位置
      }
    };
    const onUp = (ev: PointerEvent) => teardown(ev);
    const onCancel = (ev: PointerEvent) => teardown(ev);

    resizeTeardown.current = () => teardown();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    void begin();
  }

  // 卸载时拆掉可能残留的拉伸监听（窗口被外部关闭）
  useEffect(() => () => { resizeTeardown.current?.(); }, []);

  return (
    <div className="float-shell">
      <div
        className="float-shell__head"
        onPointerDown={onHeadPointerDown}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          void sendCommandFast("float.maximize", { key }).then((r) => {
            const rect = ((r as { rect?: { x?: number; y?: number } })?.rect ?? r) as { x?: number; y?: number };
            const rx = Number(rect.x);
            const ry = Number(rect.y);
            if (Number.isFinite(rx) && Number.isFinite(ry)) rectRef.current = { x: rx, y: ry };
          }).catch(() => {});
        }}
        title="按住拖动窗口 · 双击 全屏/还原"
      >
        <span className="float-window__dot" style={{ background: dotColor }} />
        <span className="float-window__title">{label}</span>
        <button className="float-window__min" title="最小化到任务栏" onClick={minimizeSelf}>
          <Minus size={15} />
        </button>
        <button className="float-window__close" title="关闭子窗口" onClick={closeSelf}>
          <X size={15} />
        </button>
      </div>
      <div
        className={"float-shell__body"
          + (kind === "browser" ? " float-shell__body--plain" : "")
          + (isPage ? " float-shell__body--page" : "")}
      >
        {kind === "browser" ? (
          <FloatBrowser floatKey={key} url={url} />
        ) : isPage ? (
          // 工作流 / Agent / 知识库子窗口：用嵌套路由复用主应用页面，靠 target 参数落到对应实体
          !target ? (
            <div className="tool-canvas__empty tool-canvas__empty--err">缺少目标 ID，无法打开页面</div>
          ) : (
            <Suspense fallback={<div className="tool-canvas__empty">加载页面中…</div>}>
              <Routes>
                <Route path="/workflows" element={<WorkflowListLazy />} />
                <Route path="/workflows/:id" element={<WorkflowEditorLazy />} />
                <Route path="/agents" element={<AgentListLazy />} />
                <Route path="/agents/:id" element={<AgentDetailLazy />} />
                <Route path="/knowledge/:id" element={<KnowledgeDetailLazy />} />
              </Routes>
            </Suspense>
          )
        ) : kind === "nav" ? (
          // 导航栏拖出的子窗口：只保留工具内容（不再重复导航行）
          <FloatingMenuCanvas menu={menu} initialNav={nav} showNav={false} />
        ) : isFixedMenu(menu) ? (
          renderMenuContent(menu)
        ) : (
          <FloatingMenuCanvas menu={menu} initialNav={nav} />
        )}
      </div>
      {HANDLES.map((h) => (
        <div
          key={h.dir}
          className={"float-edge float-edge--" + h.dir}
          style={{ cursor: h.cursor }}
          onPointerDown={(e) => startEdgeResize(h.dir, e)}
        />
      ))}
      {/* v2.3.5：与主窗口一致的全局宿主 —— 否则浮窗里的「＋添加工具」、右键重命名、操作提示都无反应 */}
      {settingsOpen ? (
        <Suspense fallback={null}>
          <ErrorBoundary
            fallback={(err, retry) => (
              <div style={{
                position: "fixed", inset: 0, display: "flex", alignItems: "center",
                justifyContent: "center", background: "rgba(0,0,0,0.4)",
              }}>
                <div style={{
                  background: "var(--panel, #1e2130)", color: "var(--text, #fff)",
                  border: "1px solid var(--border)", borderRadius: 10, padding: "18px 22px",
                  maxWidth: 340, textAlign: "center", font: "14px/1.5 var(--font-ui, system-ui)",
                }}>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>设置面板加载失败</div>
                  <div style={{ opacity: 0.7, marginBottom: 12 }}>{err.message || "未知错误"}</div>
                  <button
                    onClick={() => { retrySettingsModal(); retry(); }}
                    style={{
                      padding: "7px 16px", border: "none", borderRadius: 8, cursor: "pointer",
                      background: "var(--accent, #4da3ff)", color: "#fff", fontSize: 13,
                    }}
                  >
                    重新加载设置
                  </button>
                </div>
              </div>
            )}
            onCatch={(e) => console.error("[settings-modal] 加载失败:", e)}
          >
            <SettingsModalLazy open={settingsOpen} onClose={closeModal} />
          </ErrorBoundary>
        </Suspense>
      ) : null}
      <ToastHost />
      <PromptDialogHost />
      {/* 自绘确认框宿主：浮窗是独立 JS 实例，缺它则 confirmOpen() 的 Promise 永不 resolve，
          删除/移除类操作的确认弹窗无反应 */}
      <ConfirmDialogHost />
    </div>
  );
}

/**
 * 浮动子窗口里的浏览器内容（拖出的浏览器标签）。
 *
 * 窗口本体的 WebView2 只负责绘制我们的 SPA；这里再把一个**独立的原生 WebView2**
 * 覆盖在占位 div 上（父窗体 = 本浮窗），目标网页是顶层文档，不受 X-Frame-Options 限制。
 * 原生不可用（dev / 服务形态 / 初始化失败）时回退 iframe。
 */
function FloatBrowser({ floatKey, url }: { floatKey: string; url: string }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(!url);

  useEffect(() => {
    const el = frameRef.current;
    if (!el || !url) return;
    let alive = true;
    let tries = 0;
    const read = () => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      // 原生控件是独立子窗体（z 序高于 SPA DOM）：若贴住左/右/下边，会盖住 .float-edge
      // 拉伸手柄热区，使浏览器子窗口无法从这三侧拉伸（菜单/导航子窗口无原生控件，不受影响）。
      // 这里让出 10px（与 .float-edge--* 宽度一致；上两角位于标题栏区，无需让位）。
      const edge = 10;
      return {
        x: r.left + edge,
        y: r.top,
        width: Math.max(2, r.width - edge * 2),
        height: Math.max(2, r.height - edge),
      };
    };
    const attach = () => {
      if (!alive) return;
      const rect = read();
      if (!rect) {
        if (tries++ < 60) requestAnimationFrame(attach);
        else setFailed(true);
        return;
      }
      void sendCommand("browser.attach_float", { key: floatKey, url, rect }).catch(() => {
        // 宿主可能已创建但本次 attach/navigate 失败：先隐藏，避免原生控件盖住 iframe 回退
        void sendCommand("browser.hide_float", { key: floatKey }).catch(() => {});
        if (alive) setFailed(true);
      });
    };
    const raf = requestAnimationFrame(attach);
    const sync = () => {
      const rect = read();
      if (rect) void sendCommand("browser.set_float_rect", { key: floatKey, rect }).catch(() => {});
    };
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    window.addEventListener("resize", sync);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("resize", sync);
      void sendCommand("browser.hide_float", { key: floatKey }).catch(() => {});
    };
  }, [floatKey, url]);

  if (failed) {
    return <iframe className="float-shell__frame" src={url} title="网页" referrerPolicy="no-referrer" />;
  }
  return (
    <div className="float-shell__browser" ref={frameRef}>
      <span className="float-shell__browser-hint">正在加载页面…</span>
    </div>
  );
}
