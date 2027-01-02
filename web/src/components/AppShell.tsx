import { Suspense, useEffect, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import { Maximize, Copy, Minus, X, Menu, Search, Settings, Sun, Moon, Monitor } from "lucide-react";
import { useTheme } from "../theme/ThemeProvider";
import {
  connectBridge, disconnectBridge, useConnStore, sendCommand, fetchBridgeToken,
  subscribeEvent, isLoopbackHost, AUTH_REQUIRED_EVENT,
} from "../services/ws";
import { NavBarRow } from "./DynamicMenuNav";
import { CommandPalette } from "./CommandPalette";
import { SideNav } from "./SideNav";
import { WindowResizer } from "./WindowResizer";
import { ToastHost, useToast } from "./toast";
import { PromptDialogHost } from "./PromptDialog";
import { ConfirmDialogHost } from "./ConfirmDialog";
import { useSettingsModal } from "../store/settingsModal";
import { bindMenuEvents, useMenuStore } from "../features/menu/store";
import { FIXED_MENUS } from "../features/menu/fixedMenus";
import { useBrowserStore } from "../features/browser/store";
import { confirmLeaveWorkflow, useWorkflowStore } from "../features/workflow/store";
import { useLiveRunBootstrap, useLiveRun } from "../features/agent/liveRun";
import {
  useAgentStatusStore, bindAgentStatusSync,
  refreshAgentNameCache, getAgentName,
} from "../store/agentStatus";
import {
  useWorkflowStatusStore, bindWorkflowStatusSync, seedWorkflowRunning,
} from "../store/workflowStatus";
import { useDetachStore } from "../features/floating/detachStore";
import { closeFloat, bindFloatEvents, syncFloats } from "../features/floating/floatClient";
import { FloatingWindowHost } from "../features/floating/FloatingWindow";
import { GlobalShortcuts } from "../features/shortcuts/GlobalShortcuts";
import { bindShortcutEvents } from "../features/shortcuts/store";
import { IconButton } from "../ui";
import "./AppShell.css";

import { ErrorBoundary, useRetryableLazy } from "./ErrorBoundary";

// bridge 自托管生产模式：同源部署（pnpm build 后由 python -m bridge.main 托管）。
// 此模式下自动取 /api/token 并连接，隐藏 dev 桥接 dock。
const BRIDGE_HOSTED = !import.meta.env.DEV;

export default function AppShell() {
  const { isDark, theme, set: setTheme } = useTheme();
  const conn = useConnStore((s) => s.status);
  const online = conn === "online";
  const lastError = useConnStore((s) => s.lastError);
  const [token, setToken] = useState(() => localStorage.getItem("daybreak.token") ?? "");
  const [connected, setConnected] = useState(false);
  const [booting, setBooting] = useState(BRIDGE_HOSTED);
  // 局域网重连 nonce：顶栏「重试连接」时自增，触发下方 bootstrap 重跑（用已存 token 重连）
  const [connectNonce, setConnectNonce] = useState(0);
  const { open: settingsOpen, closeModal } = useSettingsModal();
  // 设置弹窗可重试懒加载（设置 UI 较重；chunk 加载失败可重新 import，不炸全屏）
  const [SettingsModalLazy, retrySettingsModal] = useRetryableLazy(
    () => import("./SettingsModal").then((m) => ({ default: m.SettingsModal })),
  );
  const location = useLocation();
  const navigate = useNavigate();
  const topBarRef = useRef<HTMLElement>(null); // 顶栏参照 rect（拖移窗口热区判定）
  const toast = useToast();
  const menus = useMenuStore((s) => s.menus);
  const [version, setVersion] = useState("");
  // 全局命令面板（Ctrl+K）
  const [paletteOpen, setPaletteOpen] = useState(false);
  // 全宽内容区（内容卡片无内边距/边框/圆角）：浏览器、工作流、全局 Agent、知识库
  const flushContent = ["/browser", "/workflows", "/agents", "/knowledge"].some((p) => location.pathname.startsWith(p));

  // ---- 自定义窗口控件（v2.0.8 起窗口形态为无边框：顶栏驱动 移动/最大化/拉伸/关闭；非窗口形态不渲染）----
  const [windowed, setWindowed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  // v2.0.15「关闭后进入最小化」状态（settings.get；仅影响 X 按钮提示文案——行为由桥接侧统一判定）
  const [closeToTray, setCloseToTray] = useState<boolean | null>(null);
  // v3.1.28 移动端：左侧 SideNav 抽屉开关（<768px 时以 overlay 形式左滑出；桌面恒 false 不渲染遮罩）
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  // 路由变化自动关闭移动抽屉（导航后回内容区，避免抽屉盖在新页面内容上）
  useEffect(() => { setMobileNavOpen(false); }, [location.pathname]);

  /** 顶栏非交互目标判定：按钮/链接/输入控件/图片不参与拖移。
   *  v2.0.20：显式排除 img —— <img> 默认可原生拖拽（draggable IDL=true 但无属性，
   *  `[draggable='true']` 选择器匹配不到），原生图片拖拽会吞掉 mouseup，窗口卡在拖拽态。
   *  v3.2 企业级壳层：顶栏改为「品牌 | 全局搜索 | 状态与窗口控件」三段。
   *  v3.2.15：收窄排除范围 —— 只排除搜索按钮本身（.app-topbar__search，它是 button，
   *  首条已覆盖，此处显式声明意图），不再整块排除 .app-topbar__center / .app-topbar__trail：
   *  搜索按钮两侧空白缝隙与右侧状态/控件间空隙恢复为 拖移/双击最大化 热区。 */

  function isHeaderDragTarget(t: EventTarget | null): boolean {
    if (!(t instanceof HTMLElement)) return false;
    if (t.closest("button, a, input, select, textarea, img, [draggable='true']")) return false;
    if (t.closest(".app-topbar__search")) return false;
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

  // 全局命令面板快捷键：Ctrl+K / ⌘K 打开（设置弹窗打开时不抢占，避免与改键冲突）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.key.toLowerCase() !== "k") return;
      if (useSettingsModal.getState().open) return;
      e.preventDefault();
      setPaletteOpen((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // v2.1.2：卸载时拆掉可能残留的顶栏拖拽监听（热重载/路由卸载也不留僵尸）
  useEffect(() => () => { dragTeardown.current?.(); }, []);

  // v2.0.17：窗体背景色随主题同步（下边框拉伸时 WebView2 渲染间隙露出的条带与页面同色，
  // 白闪不可见；颜色取自 theme/tokens.css 的 --bg）
  useEffect(() => {
    if (!windowed) return;
    const rgb = isDark ? [0x1e, 0x1f, 0x24] : [0xf4, 0xf6, 0xf8];
    void sendCommand("window.set_background", { r: rgb[0], g: rgb[1], b: rgb[2] }).catch(() => {});
    // 原生 WebView2 宿主同步：DefaultBackgroundColor + color-scheme（非原生模式静默忽略）
    void sendCommand("browser.set_theme", { r: rgb[0], g: rgb[1], b: rgb[2], scheme: isDark ? "dark" : "light" }).catch(() => {});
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
  // 局域网来源例外：/api/token 会 401，token 只能由 /api/lan/login 换取，这里直接用已存 token
  useEffect(() => {
    if (!BRIDGE_HOSTED) return;
    let cancelled = false;
    (async () => {
      if (!isLoopbackHost()) {
        const stored = localStorage.getItem("daybreak.token") ?? "";
        if (cancelled) return;
        if (stored) {
          setToken(stored);
          setBooting(false);
          setConnected(true);
          return;
        }
        // 没有可用 token → 回登录页重新换取
        setBooting(false);
        useConnStore.setState({ lastError: "需要局域网访问口令" });
        window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
        return;
      }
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
  }, [connectNonce]);

  // 应用级 live 快照聚合器（与 FloatShell 共享，见 features/agent/liveRun）：
  // agent.chat.* SSE → useLiveRun 快照 + 终结事件清 useLiveAgentRun in-flight 标记
  useLiveRunBootstrap();

  // Agent 状态指示点接线（spec: add-agent-status-indicator）：
  //  1) 终态事件（done/error；cancelled 用户主动停止不打标）→ 该 agent 无其他 active run 时
  //     写「完成未查看」标记，且当前窗口不在其详情页 → 右上角 toast（带「查看」跳详情）；
  //  2) 挂载时：agent.list 拉一次缓存名称（toast 文案/菜单行映射）、agent.running.list
  //     回灌重载后仍在跑的 agent（黄点重同步，RPC 未注册时 catch 静默）、跨实例同步绑定
  useEffect(() => {
    const onTerminal = (ok: boolean, p: Record<string, unknown>) => {
      const agentId = String(p.agent_id ?? "");
      if (!agentId) return;
      const rid = String(p.request_id ?? "");
      // 「最后一个任务」语义：排除当前 request 后，该 agent 已无其他 active run 才打标
      const others = Object.values(useLiveRun.getState().runs).some(
        (r) => r.agent_id === agentId && r.request_id !== rid && r.active,
      );
      if (others) return;
      useAgentStatusStore.getState().markCompleted(agentId, ok);
      // 正在看该 agent 详情 → 不弹（进详情即由 AgentDetailGate markViewed 清除标记）
      if (location.pathname !== "/agents/" + agentId) {
        const name = getAgentName(agentId);
        toast.push(ok ? "ok" : "err", `${name || "Agent"} ${ok ? "任务完成" : "任务失败"}`, 8000, {
          action: "查看",
          onAction: () => {
            // 「查看」→ 跳 Agent 详情（进入即由 AgentDetailGate markViewed 清除标记）；
            // 离开工作流编辑页前先确认未保存修改（与其他导航入口一致）
            void confirmLeaveWorkflow().then((allowed) => {
              if (allowed) navigate("/agents/" + agentId);
            });
          },
        });
      }
    };
    const u1 = subscribeEvent("agent.chat.done", (p) => onTerminal(true, p));
    const u2 = subscribeEvent("agent.chat.error", (p) => onTerminal(false, p));
    // agent.chat.cancelled：用户主动停止不打标、不弹 toast
    return () => { u1(); u2(); };
    // navigate 为 react-router 稳定引用，加入依赖满足 exhaustive-deps
  }, [location.pathname, toast, navigate]);

  // 挂载时一次性：agent 名称缓存 + 在途 agent 回灌（agent.running.list 后端并行开发中，
  // 未注册时 sendCommand 报未注册命令 → catch 静默，前端 build/运行不受影响）
  useEffect(() => {
    void refreshAgentNameCache();
    void sendCommand("agent.running.list", {})
      .then((r) => {
        const running = (r?.running ?? []) as Array<{ agent_id?: string }>;
        useAgentStatusStore.getState().setSeededRunning(
          running.map((x) => String(x.agent_id ?? "")).filter(Boolean),
        );
      })
      .catch(() => {});
    void seedWorkflowRunning(); // 工作流黄点：在途工作流快照回灌（重载后重建运行中）
    const unbind = bindAgentStatusSync();      // 主窗/浮窗互清：storage 事件 + focus 重读回灌
    const unbindWf = bindWorkflowStatusSync(); // 工作流完成标记同理跨实例互清
    return () => { unbind(); unbindWf(); };
  }, []);

  // 桥接「未连接 → 已连接」跳变时补拉：挂载时的 agent.list / agent.running.list
  // 若早于桥接就绪会静默失败（名称缓存空 → 导航行单点状态点永不显示），连接成功即重试
  const wasOnline = useRef(online);
  useEffect(() => {
    const transitioned = wasOnline.current === false && online === true;
    wasOnline.current = online;
    if (!transitioned) return;
    void refreshAgentNameCache();
    void sendCommand("agent.running.list", {})
      .then((r) => {
        const running = (r?.running ?? []) as Array<{ agent_id?: string }>;
        useAgentStatusStore.getState().setSeededRunning(
          running.map((x) => String(x.agent_id ?? "")).filter(Boolean),
        );
      })
      .catch(() => {});
    void seedWorkflowRunning(); // 重连后同样回灌在途工作流
  }, [online]);

  // 工作流状态指示点接线（仿 Agent add-agent-status-indicator）：
  //  运行事件是全局总线事件——即使当前没打开该工作流也能感知（store 那条只管 current 展示）。
  //   run.started → 加入 running；run.finished → 移出 running，
  //   success/failed 写「完成未查看」标记且当前不在该工作流编辑页 → toast（带「查看」跳编辑页）；
  //   cancelled/skipped 用户主动/无实质结果不打标不弹。嵌套调用（workflow_id 带 '::'）忽略。
  useEffect(() => {
    const onStarted = (p: Record<string, unknown>) => {
      const wfId = String(p.workflow_id ?? "");
      if (!wfId || wfId.includes("::")) return; // 顶层运行才计标签
      useWorkflowStatusStore.getState().addRunning(wfId);
    };
    const onFinished = (p: Record<string, unknown>) => {
      const wfId = String(p.workflow_id ?? "");
      if (!wfId || wfId.includes("::")) return;
      useWorkflowStatusStore.getState().removeRunning(wfId);
      const status = String(p.status ?? "");
      if (status !== "success" && status !== "failed") return; // 取消/跳过不打标不弹
      const ok = status === "success";
      useWorkflowStatusStore.getState().markCompleted(wfId, ok);
      // 正在该工作流编辑页 → 不弹（进入即由 markViewed 清除标记）
      if (location.pathname === "/workflows/" + encodeURIComponent(wfId)) return;
      const name = useWorkflowStore.getState().list.find((w) => w.id === wfId)?.name || "工作流";
      toast.push(ok ? "ok" : "err", `${name} ${ok ? "运行完成" : "运行失败"}`, 8000, {
        action: "查看",
        onAction: () => {
          void confirmLeaveWorkflow().then((allowed) => {
            if (allowed) navigate("/workflows/" + encodeURIComponent(wfId));
          });
        },
      });
    };
    const u1 = subscribeEvent("workflow.run.started", onStarted);
    const u2 = subscribeEvent("workflow.run.finished", onFinished);
    return () => { u1(); u2(); };
  }, [location.pathname, toast, navigate]);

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
        // 顶栏品牌区展示版本号（统一去掉 v 前缀）
        if (typeof env.version === "string") {
          const v = env.version.replace(/^[vV]/, "").trim();
          if (v) setVersion(v);
        }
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

  // 生产模式下手动“重试连接”：局域网用已存 token 重跑 bootstrap（无 token 会回登录页）；
  // 本机重新取 /api/token 并置位自动连接
  async function retryAutoConnect() {
    setBooting(true);
    if (!isLoopbackHost()) {
      setConnectNonce((n) => n + 1);
      return;
    }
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

  // 顶栏连接状态文案（在线/连接中/重连中/未连接）
  const connText = online
    ? "已连接"
    : conn === "connecting"
      ? "连接中"
      : conn === "reconnecting"
        ? "重连中"
        : "未连接";

  return (
    <div className="app-shell">
      {/* v3.2 企业级壳层：全宽标题栏（品牌 | 全局搜索 | 连接状态/设置/窗口控件）+ 「左侧导航 | 内容列」。
          菜单切换统一走左侧导航栏；原顶栏菜单按钮行已移除（浮窗导航仍由 DynamicMenuNav 承担）。 */}
      <header
        className="app-topbar"
        ref={topBarRef}
        onMouseDown={onHeaderDragStart}
        onDoubleClick={onHeaderDblClick}
      >
        <div className="app-topbar__lead">
          <button
            className="app-topbar__hamburger"
            title="打开导航栏"
            aria-label="打开导航栏"
            onClick={() => setMobileNavOpen((v) => !v)}
          >
            <Menu size={16} />
          </button>
          <span className="app-topbar__brand" title="Daybreak Deck">
            <img className="app-topbar__logo-img" src="/logo.png" alt="" aria-hidden />
            <span className="app-topbar__name">Daybreak Deck</span>
            {version ? <span className="app-topbar__ver">v{version}</span> : null}
          </span>
        </div>

        <div className="app-topbar__center">
          <button
            type="button"
            className="app-topbar__search"
            title="搜索菜单、导航、工具（Ctrl+K）"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={14} aria-hidden />
            <span className="app-topbar__search-text">搜索菜单、导航、工具</span>
            <kbd className="ui-kbd">Ctrl</kbd>
            <kbd className="ui-kbd">K</kbd>
          </button>
        </div>

        <div className="app-topbar__trail">
          <span
            className={"app-topbar__conn" + (online ? " is-online" : "")}
            title={online ? "桥接服务已连接" : lastError || "桥接服务未连接"}
          >
            <span className="app-topbar__conn-dot" aria-hidden />
            <span className="app-topbar__conn-text">{connText}</span>
          </span>
          <IconButton
            label="工作台设置"
            size="sm"
            onClick={() => useSettingsModal.getState().openModal()}
          >
            <Settings size={15} />
          </IconButton>
          {/* 外观主题快捷切换：浅色 → 深色 → 跟随系统 循环；图标=点按后将进入的主题；与设置弹窗「外观」区同源（ThemeContext） */}
          <IconButton
            label={theme === "light" ? "切换到深色" : theme === "dark" ? "切换到浅色" : "切换主题（当前：跟随系统）"}
            size="sm"
            onClick={() => setTheme(theme === "light" ? "dark" : theme === "dark" ? "system" : "light")}
          >
            {theme === "light" ? <Moon size={15} /> : theme === "dark" ? <Sun size={15} /> : <Monitor size={15} />}
          </IconButton>
          {/* 自定义窗口控件（仅无边框窗口形态；顺序=原生 最小化/最大化/关闭） */}
          {windowed ? (
            <>
              <button
                className="win-ctrl"
                onClick={() => { void sendCommand("window.minimize", {}).catch(() => {}); }}
                title="最小化窗口"
                aria-label="最小化窗口"
              >
                <Minus size={15} />
              </button>
              <button
                className="win-ctrl"
                onClick={() => void toggleMaximize()}
                title={maximized ? "还原窗口" : "最大化窗口"}
                aria-label={maximized ? "还原窗口" : "最大化窗口"}
              >
                {maximized ? <Copy size={15} /> : <Maximize size={15} />}
              </button>
              <button
                className="win-ctrl win-ctrl--close"
                onClick={() => { void sendCommand("app.quit", {}).catch(() => {}); }}
                title={closeToTray ? "最小化到托盘（托盘菜单可重新打开；托盘「退出」为真正退出）" : "关闭 Daybreak Deck"}
                aria-label="关闭 Daybreak Deck"
              >
                <X size={15} />
              </button>
            </>
          ) : null}
        </div>
      </header>

      <div className="app-body">
        <SideNav mobileOpen={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />

        <div className="content-col">
          {/* 导航页签行：当前菜单的导航栏（可拖拽排序 / 拖出为子窗口），浏览器路由下为标签行 */}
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

      {/* v2.0.20：底部状态栏已移除（「就绪 · Daybreak Deck」+ 已连接徽标）——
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

      {/* 全局命令面板（Ctrl+K）：搜索菜单、导航、工具与固定页面 */}
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />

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
