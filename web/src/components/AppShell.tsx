import { Suspense, useEffect, useRef, useState } from "react";
import { Outlet, NavLink, useLocation, useNavigate } from "react-router";
import { Maximize, Copy, Minus, X, Menu } from "lucide-react";
import { useTheme } from "../theme/ThemeProvider";
import { connectBridge, disconnectBridge, useConnStore, sendCommand, fetchBridgeToken, subscribeEvent } from "../services/ws";
import { DynamicMenuNav, NavBarRow, CtxMenu } from "./DynamicMenuNav";
import type { CtxState } from "./DynamicMenuNav";
import { SideNav } from "./SideNav";
import { WindowResizer } from "./WindowResizer";
import { ToastHost, useToast } from "./toast";
import { PromptDialogHost } from "./PromptDialog";
import { ConfirmDialogHost } from "./ConfirmDialog";
import { useSettingsModal } from "../store/settingsModal";
import { bindMenuEvents, useMenuStore, isFixedVisible } from "../features/menu/store";
import { FIXED_MENUS } from "../features/menu/fixedMenus";
import { useBrowserStore, BROWSER_MENU, BROWSER_HOME_NAME } from "../features/browser/store";
import { confirmLeaveWorkflow } from "../features/workflow/store";
import { useWorkflowTabs, workflowEntryPath } from "../features/workflow/tabs";
import { useAgentTabs, agentEntryPath } from "../features/agent/tabs";
import { useLiveAgentRun } from "../features/agent/liveAgentRun";
import { useLiveRun } from "../features/agent/liveRun";
import { useWheelScrollHorizontal } from "../hooks/useWheelScroll";
import { useDetachStore } from "../features/floating/detachStore";
import { useDetachDrag } from "../features/floating/useDetachDrag";
import { detachToFloat, closeFloat, bindFloatEvents, syncFloats } from "../features/floating/floatClient";
import { FloatingWindowHost } from "../features/floating/FloatingWindow";
import { GlobalShortcuts } from "../features/shortcuts/GlobalShortcuts";
import { bindShortcutEvents } from "../features/shortcuts/store";
import "./AppShell.css";

import { ErrorBoundary, retryableLazy } from "./ErrorBoundary";

// bridge 自托管生产模式：同源部署（pnpm build 后由 python -m bridge.main 托管）。
// 此模式下自动取 /api/token 并连接，隐藏 dev 桥接 dock。
const BRIDGE_HOSTED = !import.meta.env.DEV;

/**
 * 固定系统菜单按钮（可拖出顶栏脱离为子窗口）：
 *  - useDetachDrag(reorderable=false)：栏内松手=不重排（固定顺序），拖出顶栏=开子窗口
 *  - 已脱离态：虚线+降透明，点击 = 收回菜单栏（不跳路由）
 *  - 未脱离：普通 NavLink 路由跳转 + 右键 显示/隐藏
 *  - 注意：NavLink 是 <a>，浏览器原生可拖拽（真鼠标按住移动会触发 link-drag，
 *    掐断 pointer capture → 脱离手势必死）；必须 draggable=false + 拦截 dragstart
 *    （用户菜单按钮是 <button> 无此问题）
 */
function FixedNavButton({ to, label, end, barRef, onCtx }: {
  to: string; label: string; end?: boolean;
  barRef: React.RefObject<HTMLElement | null>;
  onCtx: (e: React.MouseEvent, name: string) => void;
}) {
  const navigate = useNavigate();
  const { startDrag, suppressClick, ghost } = useDetachDrag({
    name: label,
    key: label,
    label,
    reorderable: false,
    barRef,
    detach: (x, y) => {
      void detachToFloat({ key: label, label, kind: "menu", menu: label, nav: "首页", x, y });
    },
  });
  const hoverMe = useDetachStore((s) => s.hoverTarget === label);
  const detached = useDetachStore((s) => label in s.detached);
  return (
    <>
      <NavLink
        to={to}
        end={end}
        data-detach-btn={label}
        draggable={false}
        onDragStart={(e) => e.preventDefault()}
        className={({ isActive }) =>
          "nav-link" + (isActive ? " active" : "") +
          (detached ? " nav-link--detached" : "") +
          (hoverMe ? " nav-link--drop-target" : "")
        }
        title={detached ? "已脱离为子窗口，点击收回菜单栏" : "右键可 显示/隐藏 该菜单栏；拖出顶栏可脱离为子窗口"}
        onPointerDown={startDrag}
        onClick={(e) => {
          if (suppressClick()) { e.preventDefault(); return; }
          if (detached) { e.preventDefault(); closeFloat(label); return; }
          e.preventDefault();
          void (async () => {
            if (await confirmLeaveWorkflow()) navigate(to);
          })();
        }}
        onContextMenu={(e) => { e.preventDefault(); onCtx(e, label); }}
      >
        {label}
        {detached ? <span className="nav-link__detached-tag">已脱离</span> : null}
      </NavLink>
      {ghost}
    </>
  );
}

export default function AppShell() {
  const { isDark } = useTheme();
  const conn = useConnStore((s) => s.status);
  const online = conn === "online";
  const lastError = useConnStore((s) => s.lastError);
  const [token, setToken] = useState(() => localStorage.getItem("daybreak.token") ?? "");
  const [connected, setConnected] = useState(false);
  const [booting, setBooting] = useState(BRIDGE_HOSTED);
  const { open: settingsOpen, closeModal } = useSettingsModal();
  // 设置弹窗可重试懒加载（设置 UI 较重；chunk 加载失败可重新 import，不炸全屏）
  const [SettingsModalLazy, retrySettingsModal] = retryableLazy(
    () => import("./SettingsModal").then((m) => ({ default: m.SettingsModal })),
  );
  const location = useLocation();
  const navigate = useNavigate();
  const menuNavRef = useRef<HTMLElement>(null);
  const topBarRef = useRef<HTMLElement>(null); // 顶栏参照 rect（判定「栏内/栏外」脱离边界）
  useWheelScrollHorizontal(menuNavRef);
  const toast = useToast();
  // 固定菜单栏显隐（config.json __fixed_menu_visible__，menu.changed 自动刷新）+ 右键菜单
  const fixedVisible = useMenuStore((s) => s.fixedVisible);
  const menus = useMenuStore((s) => s.menus);
  const [fixedCtx, setFixedCtx] = useState<CtxState | null>(null);
  // 顶部菜单栏/导航栏空白处右键 → 新增入口
  const [blankCtx, setBlankCtx] = useState<CtxState | null>(null);
  // 内置浏览器常驻入口：有激活标签时指向激活标签，否则指向默认首页标签。
  // 该入口是普通 NavLink —— 不参与拖出脱离、不写 config.json（纯 UI 状态）。
  const browserTabs = useBrowserStore((s) => s.tabs);
  const browserActiveId = useBrowserStore((s) => s.activeId);
  const browserTab = browserTabs.find((t) => t.id === browserActiveId) ?? browserTabs[0];
  // 浏览器顶栏入口的跳转地址：有标签指向激活标签，否则指向默认首页标签
  const browserTo = browserTab
    ? `/browser/${encodeURIComponent(browserTab.menu)}/${encodeURIComponent(browserTab.name)}`
    : `/browser/${encodeURIComponent(BROWSER_MENU)}/${encodeURIComponent(BROWSER_HOME_NAME)}`;
  // 「工作流」入口回到上次停留的工作流页面（与其它顶部菜单记忆上次导航页一致）
  const workflowTabId = useWorkflowTabs((s) => s.activeId);
  const workflowTo = workflowEntryPath(workflowTabId);
  // 「Agent」入口回到上次停留的 Agent 详情页
  const agentTabId = useAgentTabs((s) => s.activeId);
  const agentTo = agentEntryPath(agentTabId);
  // 全宽内容区（内容卡片无内边距/边框/圆角）：浏览器、工作流、全局 Agent
  const flushContent = ["/browser", "/workflows", "/agents"].some((p) => location.pathname.startsWith(p));

  // ---- 自定义窗口控件（v2.0.8 起窗口形态为无边框：顶栏驱动 移动/最大化/拉伸/关闭；非窗口形态不渲染）----
  const [windowed, setWindowed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  // v2.0.15「关闭后进入最小化」状态（settings.get；仅影响 X 按钮提示文案——行为由桥接侧统一判定）
  const [closeToTray, setCloseToTray] = useState<boolean | null>(null);
  // v3.1.28 移动端：左侧 SideNav 抽屉开关（<768px 时以 overlay 形式左滑出；桌面恒 false 不渲染遮罩）
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  // 路由变化自动关闭移动抽屉（导航后回内容区，避免抽屉盖在新页面内容上）
  useEffect(() => { setMobileNavOpen(false); }, [location.pathname]);

  /** 顶栏非交互目标判定：按钮/链接/输入控件/可脱离项/图片 不参与拖移。
   *  v2.0.20：显式排除 img —— <img> 默认可原生拖拽（draggable IDL=true 但无属性，
   *  `[draggable='true']` 选择器匹配不到），原生图片拖拽会吞掉 mouseup，窗口卡在拖拽态。
   *  v2.1.2：收窄热区 —— 菜单按钮行（.menu-nav）与右侧控件行（.menu-bar-right）整块排除。
   *  这两行是 flex 容器，按钮之间的 gap 空白其 target 就是容器本身，旧判定会放行，
   *  导致「想点菜单却点进缝里 → 整个窗口被拖走」。现在只有品牌区与它们的真空白可拖。
   *  v2.2.1：显式放行拖动垫片 .menu-nav__pad（顶栏中部空白区）——
   *  用独立元素而非放行整个 .menu-nav，既满足「中部空白可拖窗口」，又不破坏 v2.1.2 的修复。 */
  function isHeaderDragTarget(t: EventTarget | null): boolean {
    if (!(t instanceof HTMLElement)) return false;
    if (t.closest("button, a, input, select, textarea, img, [draggable='true']")) return false;
    // 拖动垫片优先放行（在 .menu-nav 内，必须先于下面的 .menu-nav 排除判定）
    if (t.closest(".menu-nav__pad")) return true;
    if (t.closest(".menu-nav, .menu-bar-right")) return false;
    return true;
  }

  /** 顶栏拖拽移动窗口：mousedown 取一次窗口基准 rect → mousemove rAF 节流 window.move（DIP 增量）。
   *  v2.0.17：「至多一笔在途」背压（最新坐标由下一 rAF 携带，慢 RTT 平滑合并而非成批追帧）。
   *  v2.0.19：自适应节流——RTT 的 EMA > 16ms 时按 RTT 降频，给 WebView2 合成留时间。
   *  v2.2.3：最大化状态拖拽顶栏 = 先还原到全屏前尺寸，再按 Windows 原生习惯让窗口跟随光标
   *  （光标在最大化窗口中的横向比例保持不变）；只有真正拖动超过阈值才还原，单击不误触。 */
  const DRAG_THRESHOLD = 3;  // px：位移小于该值视为单击，不发任何几何命令
  const geoInFlight = useRef(0);
  const geoRtt = useRef(8);       // 最近 RTT 的指数移动平均（ms）
  const geoLastSent = useRef(0);  // 上一帧发出时刻（performance.now()）
  /** v2.1.2：当前顶栏拖拽的拆除句柄。
   *  旧版只在 mouseup 里置 active=false 并摘监听器——一旦 mouseup 丢失（窗口外松手 /
   *  触发 pointercancel / 窗口失焦 / 切后台），监听器与 active 状态会永久残留，
   *  此后在主内容区（如临时笔记）随便划鼠标都会被算成「继续拖窗口」。 */
  const dragTeardown = useRef<(() => void) | null>(null);
  function sendGeo(payload: { x: number; y: number }) {
    if (geoInFlight.current > 0) return;
    const now = performance.now();
    // RTT > 16ms（一帧预算）→ 冷却 = RTT×1.25（封顶 64ms），给 WebView2 留合成时间；否则 ~8ms 节流
    const cooldown = geoRtt.current > 16 ? Math.min(geoRtt.current * 1.25, 64) : 8;
    if (now - geoLastSent.current < cooldown) return;
    geoLastSent.current = now;
    geoInFlight.current += 1;
    const t0 = now;
    void sendCommand("window.move", payload).catch(() => {}).finally(() => {
      const rtt = performance.now() - t0;
      geoRtt.current = geoRtt.current * 0.7 + rtt * 0.3;  // EMA 平滑，避免单帧抖动误触发降频
      geoInFlight.current -= 1;
    });
  }

  function onHeaderDragStart(e: React.MouseEvent) {
    if (!windowed || e.button !== 0 || !isHeaderDragTarget(e.target)) return;
    // v2.1.2：开新拖拽前先拆掉上一轮残留（上一轮 mouseup 可能从未到达）
    dragTeardown.current?.();
    void (async () => {
      try {
        const r = (await sendCommand("window.get_rect", {})) as {
          rect?: { x: number; y: number; width: number; height: number } | null;
          maximized?: boolean;
        };
        const rect = r?.rect;
        if (!rect) return;
        const d = { active: true, sx: e.screenX, sy: e.screenY, ox: rect.x, oy: rect.y };
        // v2.2.3：最大化时拖拽 = 先还原再移动。单击不还原（与原生标题栏一致）。
        const wasMaximized = Boolean(r?.maximized);
        const grabRatioX = wasMaximized && rect.width > 0
          ? Math.min(1, Math.max(0, (e.screenX - rect.x) / rect.width)) : 0;
        // 光标在最大化窗口内的纵向偏移（拖拽起点在顶栏，通常只有几十像素）：
        // 还原后窗口顶端 = 光标起点 - 该偏移，复刻原生标题栏手感
        const grabOffsetY = Math.min(rect.height, Math.max(0, e.screenY - rect.y));
        let restored = !wasMaximized;
        let restoreTask: Promise<void> | null = null;  // onUp 需等还原完成再补发最终坐标
        let moved = false;   // 超过阈值才进入拖拽（单击/点 logo 不发命令、不进入拖拽态）
        let queued = false;
        let lx = e.screenX, ly = e.screenY;

        /** 幂等拆除：状态复位 + 摘掉全部监听器（含丢失 mouseup 的兜底路径） */
        const teardown = () => {
          if (!d.active) return;
          d.active = false;
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          window.removeEventListener("pointercancel", teardown);
          window.removeEventListener("blur", teardown);
          document.removeEventListener("visibilitychange", onVisibility);
          dragTeardown.current = null;
        };
        const onVisibility = () => { if (document.hidden) teardown(); };

        const onMove = (ev: MouseEvent) => {
          lx = ev.screenX; ly = ev.screenY;
          if (!d.active) return;
          // v2.1.2：左键已松开（mouseup 丢失的情形）→ 立刻拆除，
          // 杜绝「不按鼠标在主内容区滑动就把窗口带走」
          if (ev.buttons === 0) { teardown(); return; }
          if (!moved && Math.abs(lx - d.sx) < DRAG_THRESHOLD && Math.abs(ly - d.sy) < DRAG_THRESHOLD) return;
          moved = true;
          if (queued) return;
          queued = true;
          requestAnimationFrame(() => {
            queued = false;
            if (!d.active) return;
            const task = (async () => {
              if (!restored) {
                restored = true;
                try {
                  const rr = (await sendCommand("window.maximize", {})) as { ok?: boolean; maximized?: boolean };
                  if (rr?.ok) setMaximized(false);
                  // 还原后的几何重新取一次（saved 几何可能来自另一块屏），
                  // 并把基准重设为「光标仍处在原横向比例位置」，复刻 Windows 原生拖 maximized 窗口的手感
                  const nr = (await sendCommand("window.get_rect", {})) as {
                    rect?: { x: number; y: number; width: number; height: number } | null;
                  };
                  if (nr?.rect) {
                    // 以「光标起点」为锚：还原后光标仍落在窗口的同一横向比例处。
                    // 旧实现误用还原后的 rect.x 作为锚点，最大化拖拽会整体向左跳一大截。
                    d.ox = d.sx - grabRatioX * nr.rect.width;
                    d.oy = d.sy - grabOffsetY;
                  }
                } catch { /* 还原失败则维持原基准继续拖 */ }
              }
              if (!d.active) return;
              sendGeo({ x: d.ox + (lx - d.sx), y: d.oy + (ly - d.sy) });
            })();
            restoreTask = task;
            void task;
          });
        };
        const onUp = () => {
          const wasActive = d.active;
          const didMove = moved;
          teardown();
          // 补发最终位置（节流可能跳过最后一帧）→ 窗口精确停在光标处；单击则完全不动。
          // 最大化拖拽时先等还原完成（d.ox 会在还原后重设），否则会把窗口钉回全屏前的位置。
          void (async () => {
            if (restoreTask) { await restoreTask; restoreTask = null; }
            if (!wasActive || !didMove) return;
            const nx = d.ox + (lx - d.sx);
            const ny = d.oy + (ly - d.sy);
            void sendCommand("window.move", { x: nx, y: ny }).catch(() => {});
          })();
        };

        dragTeardown.current = teardown;
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        window.addEventListener("pointercancel", teardown);
        window.addEventListener("blur", teardown);
        document.addEventListener("visibilitychange", onVisibility);
      } catch { /* 桥接未就绪：不拖 */ }
    })();
  }

  /** 顶栏双击 = 最大化/还原（模拟原生标题栏行为；交互目标除外） */
  function onHeaderDblClick(e: React.MouseEvent) {
    if (windowed && isHeaderDragTarget(e.target)) void toggleMaximize();
  }

  /** 最大化/还原 toggle：后端管几何（Windows 手动工作区版，避开无边框盖任务栏），web 只切图标 */
  async function toggleMaximize() {
    try {
      const r = (await sendCommand("window.maximize", {})) as { ok?: boolean; maximized?: boolean };
      if (r?.ok) setMaximized(Boolean(r.maximized));
    } catch { /* 桥接未就绪 */ }
  }

  /** v2.0.20：窗口尺寸固定为主屏工作区 80%，边缘/角落拉伸手柄与相关几何逻辑已移除
   *  （后端 resizable=False + _clamp_window_size 固定值双保险）。仅保留 最大化/还原。 */


  /** 固定菜单右键：隐藏 / 显示菜单栏（参数存 config.json，1 显示 / 0 隐藏） */
  async function toggleFixedMenu(name: string) {
    const show = !isFixedVisible(fixedVisible, name);
    try {
      await sendCommand("menu.set_fixed_visible", { name, visible: show });
      toast.ok(show ? `菜单栏「${name}」已显示` : `菜单栏「${name}」已隐藏（再次右键可恢复）`);
    } catch (e) {
      toast.err(`操作失败：${e instanceof Error ? e.message : e}`);
    }
  }

  // v2.1.2：卸载时拆掉可能残留的顶栏拖拽监听（热重载/路由卸载也不留僵尸）
  useEffect(() => () => { dragTeardown.current?.(); }, []);

  // v2.0.17：窗体背景色随主题同步（下边框拉伸时 WebView2 渲染间隙露出的条带与页面同色，
  // 白闪不可见；颜色取自 theme/tokens.css 的 --bg）
  useEffect(() => {
    if (!windowed) return;
    const rgb = isDark ? [0x1e, 0x1f, 0x24] : [0xf4, 0xf6, 0xf8];
    void sendCommand("window.set_background", { r: rgb[0], g: rgb[1], b: rgb[2] }).catch(() => {});
  }, [windowed, isDark]);

  // 路由切到固定功能页（非工具画布）时隐藏导航栏行（旧版：离开工具菜单后导航栏消失）
  useEffect(() => {
    if (!location.pathname.startsWith("/tools/")) {
      useMenuStore.getState().clearActive();
    }
  }, [location]);

  // v2.3.5：菜单/导航被删除或改名后，关闭对应的原生浮窗。
  // 否则子窗口会残留并显示「该菜单不存在」，而主窗口已没有对应按钮可收回。
  useEffect(() => {
    if (!menus.length) return; // 菜单数据未到位（首帧/重连中）不做判断
    const names = new Set(menus.map((m) => m.name));
    const navs = new Map(menus.map((m) => [m.name, new Set(m.navigation_bar_name ?? [])]));
    for (const key of Object.keys(useDetachStore.getState().detached)) {
      if (key.startsWith("browser::")) continue; // 浏览器标签随标签关闭逻辑清理
      const sep = key.indexOf("::");
      if (sep > 0) {
        const menuName = key.slice(0, sep);
        const navName = key.slice(sep + 2);
        if (!names.has(menuName) || !navs.get(menuName)?.has(navName)) closeFloat(key);
      } else if (!names.has(key) && !FIXED_MENUS.includes(key)) {
        closeFloat(key);
      }
    }
  }, [menus]);

  // 生产模式：挂载时自动取 token + 连接（无需手动粘贴）
  useEffect(() => {
    if (!BRIDGE_HOSTED) return;
    let cancelled = false;
    (async () => {
      const t = await fetchBridgeToken();
      if (cancelled) return;
      if (t) {
        localStorage.setItem("daybreak.token", t);
        setToken(t);
        setBooting(false);
        setConnected(true);
      } else {
        setBooting(false);
        useConnStore.setState({ lastError: "无法获取桥接 token（/api/token）" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 常驻：跟踪"进行中的全局 Agent 对话"的终结。agent.chat.done / agent.chat.error 触发即清除
  // 应用级 in-flight 标记（features/agent/liveAgentRun）。AppShell 跨路由常驻，故 Agent 页
  // 卸载期间任务结束时也能被清理，避免"离开期间已结束"被 Agent 页误判为仍在运行而接回。
  useEffect(() => {
    const onTerminal = (p: Record<string, unknown>) => {
      useLiveAgentRun.getState().clear(String(p.agent_id ?? ""), String(p.request_id ?? ""));
    };
    const u1 = subscribeEvent("agent.chat.done", onTerminal);
    const u2 = subscribeEvent("agent.chat.error", onTerminal);
    const u3 = subscribeEvent("agent.chat.cancelled", onTerminal);
    return () => { u1(); u2(); u3(); };
  }, []);

  // 子窗口「主窗口打开」入口（window.navigate，后端已把主窗提前）：导航到目标路由，
  // 走 confirmLeaveWorkflow 守卫（主窗正在编辑工作流画布时先确认）
  useEffect(() => {
    const u = subscribeEvent("window.navigate", (p) => {
      const path = String(p?.path ?? "");
      if (!path || path === location.pathname) return;
      void confirmLeaveWorkflow().then((ok) => { if (ok) navigate(path); });
    });
    return () => { u(); };
  }, [location.pathname, navigate]);

  // 常驻：把 agent.chat.* 事件持续聚合到应用级快照（features/agent/liveRun）。
  // Agent 页卸载期间事件不会丢，回到页面时据此还原离开期间流过的正文/思考/工具时间线。
  useEffect(() => {
    const types = [
      "agent.chat.start",
      "agent.chat.delta", "agent.chat.reasoning", "agent.chat.step",
      "agent.chat.approval_request", "agent.chat.approval_resolved",
      "agent.chat.error", "agent.chat.done", "agent.chat.cancelled",
    ];
    const unsubs = types.map((t) => subscribeEvent(t, (p) => {
      useLiveRun.getState().handle(t, p as Record<string, unknown>);
    }));
    return () => { unsubs.forEach((fn) => fn()); };
  }, []);

  // 连接桥接（dev 手动点连接；prod 由上方自动置 connected=true）
  useEffect(() => {
    if (!connected) return;
    if (token) localStorage.setItem("daybreak.token", token);
    connectBridge({ token: token || undefined }).catch((e) => {
      useConnStore.setState({ lastError: String(e) });
    });
    const sub = subscribeOnStatus();
    // 桥接在线后拉取动态菜单 + 订阅 menu.changed（设置改菜单/工具时顶栏同步）
    bindMenuEvents();
    // v2.3.5：原生浮动窗口关闭 → 收回主窗口菜单按钮的「已脱离」态
    const unbindFloat = bindFloatEvents();
    // 主窗口重载后与后端现存浮窗对齐状态
    void syncFloats();
    // 快捷键表：首次加载 + 订阅 shortcut.changed（即时生效）
    bindShortcutEvents();
    // 窗口形态探测：无边框窗口（frameless）才渲染 最大化/关闭X/拖移/拉伸 控件（浏览器/服务形态隐藏）
    sendCommand("app.env", {})
      .then((r) => {
        const env = r as { windowed?: boolean; version?: string; maximized?: boolean };
        if (env.windowed) { setWindowed(true); }
        // v2.2.4：品牌区已移除，version 不再在顶栏渲染（app.env 仍返回供其它用途）
        // v2.2.3：页面重载后仍与真实窗口状态一致（几何驱动，不依赖内存 flag）
        if (typeof env.maximized === "boolean") { setMaximized(env.maximized); }
      })
      .catch(() => {});
    // v2.0.15：关闭行为提示（X 按钮 tooltip）——设置即时生效，改键时经 settings.changed 同步
    // browser_home_url：默认浏览器首页地址，同步到浏览器固定「首页」标签
    const applyBrowserHomeUrl = (url?: unknown) => {
      if (typeof url === "string" && url.trim()) useBrowserStore.getState().setHomeUrl(url.trim());
    };
    sendCommand("settings.get", {})
      .then((r) => {
        const cfg = r as { close_to_tray?: boolean; browser_home_url?: string };
        setCloseToTray(Boolean(cfg.close_to_tray));
        applyBrowserHomeUrl(cfg.browser_home_url);
      })
      .catch(() => {});
    const unsubSettings = subscribeEvent("settings.changed", (p) => {
      const cfg = p as { close_to_tray?: boolean; browser_home_url?: string };
      setCloseToTray(Boolean(cfg.close_to_tray));
      applyBrowserHomeUrl(cfg.browser_home_url);
    });
    return () => {
      disconnectBridge();
      unsubSettings();
      unbindFloat();
      sub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  function subscribeOnStatus() {
    const s = useConnStore.subscribe((state) => {
      setConnected(state.status === "online" || state.status === "reconnecting" || state.status === "connecting");
    });
    return s;
  }

  // 生产模式下手动“重试连接”：重新取 token 并置位自动连接
  async function retryAutoConnect() {
    setBooting(true);
    const t = await fetchBridgeToken();
    if (t) {
      localStorage.setItem("daybreak.token", t);
      setToken(t);
      setConnected(true);
    } else {
      setBooting(false);
      useConnStore.setState({ lastError: "无法获取桥接 token（/api/token）" });
    }
  }

  return (
    <div className="app-shell">
      {/* v2.2.4：整个界面切分为「左侧导航栏 | 右列」。
          顶栏（首页 + 已上架菜单 + 窗口控件）与导航行一并下沉到右列顶部；
          原横跨整窗的品牌区（logo / 版本号 / 已连接状态）已移除，品牌文字并入左侧导航栏顶部。 */}
      <div className="app-body">
        <SideNav mobileOpen={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />

        <div className="content-col">
          <header className="menu-bar" ref={topBarRef} onMouseDown={onHeaderDragStart} onDoubleClick={onHeaderDblClick}>
            <button
              className="menu-bar__hamburger"
              title="打开导航栏"
              aria-label="打开导航栏"
              onClick={() => setMobileNavOpen((v) => !v)}
            >
              <Menu size={16} />
            </button>
            <nav
              className="menu-nav"
              ref={menuNavRef}
              onContextMenu={(e) => {
                // 仅菜单栏空白区（含中部拖动垫片）响应；菜单按钮有自己的右键菜单
                const t = e.target as HTMLElement;
                if (t !== e.currentTarget && !t.classList.contains("menu-nav__pad")) return;
                e.preventDefault();
                setBlankCtx({ x: e.clientX, y: e.clientY, target: { kind: "menu", name: "" } });
              }}
            >
          {/* 顺序：首页 → 动态加载的用户菜单（可拖出顶栏脱离为子窗口）。
              v2.1.3：AI 对话 / 终端管理 / 编解码 / 汉英翻译 / 临时笔记 已移除，固定菜单只剩首页 */}
          {isFixedVisible(fixedVisible, "首页") ? (
            <FixedNavButton
              to="/"
              label="首页"
              end
              barRef={topBarRef}
              onCtx={(e, name) => setFixedCtx({ x: e.clientX, y: e.clientY, target: { kind: "menu", name } })}
            />
          ) : null}
          {/* 内置浏览器入口（常驻，位于首页与工作流之间）：指向激活标签，否则指向默认首页标签，
              便于从任意页面一键切回。固定顺序、不可拖拽、不参与脱离子窗口（普通 NavLink，不经过 FixedNavButton）。 */}
          <NavLink
            to={browserTo}
            className={
              "nav-link" + (location.pathname.startsWith("/browser") ? " active" : "")
            }
            draggable={false}
            onDragStart={(e) => e.preventDefault()}
            title="内置浏览器（有激活标签指向激活标签，否则打开首页）"
            onClick={(e) => {
              e.preventDefault();
              void (async () => {
                if (await confirmLeaveWorkflow()) navigate(browserTo);
              })();
            }}
          >
            浏览器
          </NavLink>
          {/* 固定入口「Agent」：全局 Agent 定义库与对话，位于浏览器与工作流之间 */}
          <NavLink
            to={agentTo}
            className={"nav-link" + (location.pathname.startsWith("/agents") ? " active" : "")}
            draggable={false}
            onDragStart={(e) => e.preventDefault()}
            title="全局 Agent（定义库、独立会话与节点调试）"
            onClick={(e) => {
              e.preventDefault();
              if (location.pathname === agentTo) return;
              void (async () => {
                if (await confirmLeaveWorkflow()) navigate(agentTo);
              })();
            }}
          >
            Agent
          </NavLink>
          {/* 固定入口「工作流」：独立路由 /workflows，不参与拖出脱离、不写 config.json */}
          <NavLink
            to={workflowTo}
            className={"nav-link" + (location.pathname.startsWith("/workflows") ? " active" : "")}
            draggable={false}
            onDragStart={(e) => e.preventDefault()}
            title="工作流画布（节点编排）"
            onClick={(e) => {
              e.preventDefault();
              if (location.pathname === workflowTo) return; // 已在该工作流页：不重复跳转/打扰
              void (async () => {
                if (await confirmLeaveWorkflow()) navigate(workflowTo);
              })();
            }}
          >
            工作流
          </NavLink>
          <DynamicMenuNav barRef={topBarRef} />
          {/* v2.2.1：显式拖动垫片 —— 顶栏中部（菜单按钮右侧 → 右侧窗口控件之间）的空白区
              可按住拖动窗口。用独立元素而非「放行 .menu-nav 容器」实现，是为了保住 v2.1.2 的修复：
              菜单按钮之间的 4px gap 命中的是 .menu-nav 容器本身，仍被判为不可拖，
              不会出现「想点菜单却点进缝里 → 整个窗口被拖走」。 */}
          <div className="menu-nav__pad" title="按住拖动可移动窗口" />
          {fixedCtx ? (
            <CtxMenu
              state={fixedCtx}
              items={[
                {
                  label: isFixedVisible(fixedVisible, fixedCtx.target.name) ? "隐藏菜单栏" : "显示菜单栏",
                  icon: "eye",
                  run: () => toggleFixedMenu(fixedCtx.target.name),
                },
              ]}
              onClose={() => setFixedCtx(null)}
            />
          ) : null}
          {blankCtx ? (
            <CtxMenu
              state={blankCtx}
              items={[{
                label: "增加菜单栏", icon: "plus",
                run: () => useSettingsModal.getState().openModal({ tab: "menus" }),
              }]}
              onClose={() => setBlankCtx(null)}
            />
          ) : null}
            </nav>
            <div className="menu-bar-right">
          {/* v2.2.1：右上角「工作台设置」按钮已移除 —— 左下角侧栏已有「管理菜单」入口，
              顶栏只保留原生窗口控件（最小化/最大化/关闭）。 */}
          {/* 自定义窗口控件（仅无边框窗口形态：原生标题栏已移除，窗口操作在此；顺序=原生 最小化/最大化/关闭）
              主题切换已移除（v2.0.9 起）：主题在「工作台设置 → 通用设置 → 外观」配置，顶栏 logo 自动跟随 */}
          {windowed ? (
            <>
              <button className="win-ctrl" onClick={() => { void sendCommand("window.minimize", {}).catch(() => {}); }} title="最小化窗口">
                <Minus size={16} />
              </button>
              <button className="win-ctrl" onClick={() => void toggleMaximize()} title={maximized ? "还原窗口" : "最大化窗口"}>
                {maximized ? <Copy size={16} /> : <Maximize size={16} />}
              </button>
              <button
                className="win-ctrl win-ctrl--close"
                onClick={() => { void sendCommand("app.quit", {}).catch(() => {}); }}
                title={closeToTray ? "最小化到托盘（托盘菜单可重新打开；托盘「退出」为真正退出）" : "关闭破晓工作台"}
              >
                <X size={16} />
              </button>
            </>
            ) : null}
            </div>
          </header>

          {/* 导航栏行：顶栏正下方第二行（v2.2.2 起位于内容列顶部，仅覆盖内容区宽度） */}
          <NavBarRow />

          <main className={"content" + (flushContent ? " content--flush" : "")}>
          <Outlet />

        {/* 生产（bridge 自托管）模式下确实断开时给出明确提示（连接中/重连中由状态栏提示） */}
        {BRIDGE_HOSTED && conn === "disconnected" && !booting ? (
          <div className="bridge-dock bridge-dock--offline">
            <span className="bridge-dock__msg">
              未连接到桥接服务。{lastError ? `原因：${lastError}` : "请确认 python -m bridge.main 已启动。"}
            </span>
            <button onClick={() => void retryAutoConnect()}>重试连接</button>
          </div>
        ) : null}

        {/* 开发期桥接连接条（生产模式自动连接，隐藏此条） */}
        {!BRIDGE_HOSTED ? (
          <div className="bridge-dock">
            <label>
              桥接 token（dev）：
              <input
                type="text"
                value={token}
                placeholder="粘贴 config/bridge_secrets.json 的 token"
                onChange={(e) => setToken(e.target.value)}
              />
            </label>
            <button
              onClick={() => {
                if (connected) {
                  disconnectBridge();
                  setConnected(false);
                } else {
                  setConnected(true);
                }
              }}
            >
              {connected ? "断开" : "连接"}
            </button>
            <button
              onClick={async () => {
                try {
                  const r = await sendCommand("echo", { msg: "ping" });
                  toast.info(`echo 回传: ${JSON.stringify(r)}`);
                } catch (e) {
                  toast.err(`echo 失败: ${e}`);
                }
              }}
              disabled={!online}
            >
              试 echo
            </button>
          </div>
        ) : null}
        </main>
        </div>
      </div>

      {/* v3.1.28 移动端：左侧 SideNav 抽屉的遮罩层（<768px 且 mobileNavOpen 时渲染；桌面恒不渲染）。
          点击遮罩 → 关闭抽屉。SideNav 本身在 .app-body 内，移动端由 CSS 变 fixed overlay；
          这里只补一层半透明遮罩让交互闭环（内容区点击可关闭）。 */}
      {mobileNavOpen ? (
        <div className="side-nav__scrim" onClick={() => setMobileNavOpen(false)} />
      ) : null}

      {/* v2.0.20：底部状态栏已移除（「就绪 · 破晓工作台」+ 已连接徽标）——
          连接状态移至顶栏品牌区版本号右侧；主内容区因此多出 28px 高度 */}

      {/* 菜单栏拖出脱离的子窗口（浮动层，纯 UI 状态；刷新全部收回栏内） */}
      <FloatingWindowHost />

      {/* 全局快捷键监听（panel / 动态菜单 / 固定菜单 / 导航 / 工具；渲染 null） */}
      <GlobalShortcuts />

      {/* 工作台设置：右侧按钮 / 首页卡 → 模态框操作（通用 / 菜单管理 / 工具管理 / AI 模型设置） */}
      {settingsOpen ? (
        <Suspense fallback={null}>
          <ErrorBoundary
            fallback={(err, retry) => (
              <div
                style={{
                  position: "fixed", inset: 0, display: "flex", alignItems: "center",
                  justifyContent: "center", background: "rgba(0,0,0,0.4)",
                }}
              >
                <div style={{
                  background: "var(--panel, #1e2130)", color: "var(--text, #fff)",
                  border: "1px solid var(--border)", borderRadius: 10, padding: "18px 22px",
                  maxWidth: 360, textAlign: "center", font: "14px/1.5 var(--font-ui, system-ui)",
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

      {/* 全局消息提醒：右上角提示框（高于模态框） */}
      <ToastHost />

      {/* 全局重命名对话框（替代 window.prompt；顶栏右键 / 设置页 / 子窗口 共用） */}
      <PromptDialogHost />

      {/* 全局确认/提示框（替代 window.confirm / alert） */}
      <ConfirmDialogHost />

      {/* v2.2.1：窗口边缘缩放手柄（左右下三条边 + 四角），复刻 Windows 原生体验。
          无边框窗口没有系统缩放边框，这里自绘透明手柄 → window.set_rect 流 → 后端 SetWindowPos。 */}
      <WindowResizer enabled={windowed} />
    </div>
  );
}
