import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, RefreshCw } from "lucide-react";
import { sendCommand } from "../../services/ws";
import { normalizeUrl, useBrowserStore } from "../browser/store";
import { useNativeBrowserSuspend } from "../browser/useNativeBrowserSuspend";
import { useDetachStore } from "../floating/detachStore";
import { useToast } from "../../components/toast";
import { errText } from "./workspaceFiles";

interface AgentBrowserViewProps {
  agentId: string;
  /** Agent 绑定的私有浏览器 profile id（空/"shared" = 共享）；影响专属标签会话键的 ·<profile> 后缀 */
  browserProfileId?: string;
  /** 历史浮层/确认弹窗/拖拽调宽时为 true，原生浏览器需暂时隐藏 */
  suspended: boolean;
}

/**
 * 该 Agent 专属浏览器视图：地址栏 + 原生 WebView2 / iframe 双形态。
 * 从 AgentSidebar 抽出，供右侧边栏「浏览器」页签与 IDE 模式展示区复用。
 * 仅在挂载期间生效（由父级条件渲染控制显示/隐藏），卸载时自动 browser.hide。
 */
export function AgentBrowserView({ agentId, browserProfileId, suspended }: AgentBrowserViewProps) {
  const toast = useToast();
  const navigate = useNavigate();
  const tabs = useBrowserStore((s) => s.tabs);
  // 该 Agent 专属浏览器标签（与后端 native 会话键一致；绑定私有 profile 时带 ·<profile> 后缀）
  const agentTabName = `Agent-${agentId.slice(0, 8)}`;
  const agentProfileSuffix = browserProfileId && browserProfileId !== "shared" ? browserProfileId : "";
  const agentTabId = agentProfileSuffix
    ? `浏览器::${agentTabName}·${agentProfileSuffix}`
    : `浏览器::${agentTabName}`;
  const agentTab = tabs.find((t) => t.id === agentTabId);
  // 注意：不能回退到全局激活标签。首次打开浏览器时专属标签尚未创建，
  // 若此时把全局标签（如用户正拖出为子窗口的 B 站）当作 activeTab，
  // 下面的 browser.attach 会把它从浮窗 reparent 到主窗口，导致浮窗白屏。
  const activeTab = agentTab;
  const activeTabId = activeTab?.id ?? "";
  const activeTabUrl = activeTab?.url ?? "";
  // 专属标签已拖出为子窗口时不要在页面内再 attach（否则会把页面从浮窗抢回来）
  const detachedKey = agentTabId ? `browser::${agentTabId}` : "";
  const agentDetached = useDetachStore((s) => (detachedKey ? detachedKey in s.detached : false));
  const [nativeEnv, setNativeEnv] = useState<"unknown" | "yes" | "no">("unknown");
  const [nativeFailed, setNativeFailed] = useState(false);
  const nativeMode = nativeEnv === "yes" && !nativeFailed;
  const nativeModeRef = useRef(false);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [nonce, setNonce] = useState(0);
  const [address, setAddress] = useState("");
  const addressFocused = useRef(false);

  useEffect(() => {
    nativeModeRef.current = nativeMode;
  }, [nativeMode]);

  // 询问运行形态：非窗口模式/非 Windows 时退回 iframe
  useEffect(() => {
    let alive = true;
    void sendCommand("app.env", {})
      .then((r) => {
        if (alive) setNativeEnv(r.native_browser === true ? "yes" : "no");
      })
      .catch(() => {
        if (alive) setNativeEnv("no");
      });
    return () => { alive = false; };
  }, []);

  // 挂载时确保该 Agent 专属标签存在（不存在则创建为 about:blank），
  // 但**不改变全局 activeId** —— 否则用户返回「浏览器」时会默认落到 Agent 标签，
  // 而不是他原本正在看的页面（如 B 站）。
  useEffect(() => {
    const st = useBrowserStore.getState();
    const existing = st.tabs.find((t) => t.id === agentTabId);
    const url = existing && existing.url !== "about:blank" ? existing.url : "about:blank";
    st.ensureTab("浏览器", agentTabName, url, agentProfileSuffix || undefined);
  }, [agentTabId, agentTabName, agentProfileSuffix]);

  // 切换标签或页面 URL 变化时同步地址栏（正在输入时不覆盖）
  useEffect(() => {
    if (addressFocused.current) return;
    setAddress(activeTabUrl);
  }, [activeTabId, activeTabUrl]);

  const readRect = useCallback(() => {
    const el = frameRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, []);

  // 全局浮层（工作台设置/确认框/提示词弹层等，均为 HTML 遮罩）出现 → 隐藏原生控件；
  // 消失 → 按当前标签重新 attach 恢复。不依赖各弹窗 store 状态，新浮层复用 mask 类名即生效
  const overlayOpen = useNativeBrowserSuspend(
    nativeMode && !!activeTab && !agentDetached,
    () => { void sendCommand("browser.hide", {}).catch(() => {}); },
    () => {
      if (!activeTab) return;
      const rect = readRect();
      if (!rect) return;
      void sendCommand("browser.attach", {
        tab_id: activeTab.id,
        url: activeTab.url,
        rect,
        show: true,
      }).catch(() => {});
    },
  );

  // 原生模式：激活当前标签并让 WebView2 子窗体覆盖占位区
  useEffect(() => {
    if (!nativeMode || !activeTab || suspended || agentDetached) return;
    const rect = readRect();
    if (!rect) return;
    let cancelled = false;
    void sendCommand("browser.attach", {
      tab_id: activeTab.id,
      url: activeTab.url,
      rect,
      show: true,
    }).catch((e) => {
      if (cancelled) return;
      // 先隐藏可能已创建的原生控件，避免盖住随后回退的 iframe
      void sendCommand("browser.hide", {}).catch(() => {});
      setNativeFailed(true);
      toast.err(`原生浏览器不可用，已回退 iframe：${errText(e)}`);
    });
    return () => { cancelled = true; };
  }, [nativeMode, activeTab, activeTabId, activeTabUrl, suspended, agentDetached, readRect, toast]);

  // 布局变化时同步原生控件矩形（CSS 像素，DPI 由后端换算）；浮层挂起/隐藏期停止推送
  useEffect(() => {
    if (!nativeMode || !activeTab || suspended || agentDetached || overlayOpen) return;
    const el = frameRef.current;
    if (!el) return;
    const sync = () => {
      const rect = readRect();
      if (rect) void sendCommand("browser.set_rect", { rect }).catch(() => {});
    };
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    window.addEventListener("resize", sync);
    sync();
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [nativeMode, activeTab, activeTabId, suspended, agentDetached, overlayOpen, readRect]);

  // 挂起（拖拽调宽等）时隐藏原生控件；条件解除后由 attach 副作用重新显示
  useEffect(() => {
    if (!nativeMode) return;
    if (!suspended && activeTab) return;
    void sendCommand("browser.hide", {}).catch(() => {});
  }, [nativeMode, suspended, activeTab]);

  // 组件卸载：原生模式下释放控件，避免覆盖其它页面
  useEffect(() => {
    if (!nativeMode) return;
    return () => {
      if (nativeModeRef.current) void sendCommand("browser.hide", {}).catch(() => {});
    };
  }, [nativeMode]);

  function goHistory(delta: number) {
    if (!activeTab) return;
    if (nativeMode) {
      void sendCommand(delta < 0 ? "browser.back" : "browser.forward", { tab_id: activeTab.id })
        .catch((e) => toast.err(`导航失败：${errText(e)}`));
      return;
    }
    useBrowserStore.getState().goHistory(activeTab.id, delta);
  }

  function refresh() {
    if (!activeTab) return;
    if (nativeMode) {
      void sendCommand("browser.reload", { tab_id: activeTab.id })
        .catch((e) => toast.err(`刷新失败：${errText(e)}`));
      return;
    }
    setNonce((n) => n + 1);
  }

  /** 地址栏回车：原生走 navigate（同址）或写回 store 触发重新 attach；iframe 改 store / 重建 */
  function submitAddress() {
    if (!activeTab) return;
    const url = normalizeUrl(address);
    if (!url) {
      setAddress(activeTab.url);
      return;
    }
    setAddress(url);
    const st = useBrowserStore.getState();
    if (nativeMode) {
      if (url !== activeTab.url) {
        st.updateTabUrl(activeTab.id, url);
      } else {
        void sendCommand("browser.navigate", { tab_id: activeTab.id, url })
          .catch((e) => toast.err(`打开失败：${errText(e)}`));
      }
    } else if (url !== activeTab.url) {
      st.updateTabUrl(activeTab.id, url);
    } else {
      // iframe 同址回车 = 重新加载
      setNonce((n) => n + 1);
    }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }

  function openInBrowser() {
    if (!activeTab) return;
    navigate(`/browser/${encodeURIComponent(activeTab.menu)}/${encodeURIComponent(activeTab.name)}`);
  }

  const canBack = nativeMode || (!!activeTab && activeTab.hIndex > 0);
  const canForward = nativeMode
    || (!!activeTab && activeTab.hIndex < activeTab.history.length - 1);

  if (!activeTab) {
    return (
      <div className="agent-sidebar__empty">
        <Globe size={20} />
        <div>正在准备该 Agent 的浏览器…</div>
      </div>
    );
  }

  return (
    <div className="agent-sidebar__pane">
      <div className="agent-sidebar__browser-bar">
        <button
          type="button"
          className="agent-sidebar__icon-btn"
          onClick={() => goHistory(-1)}
          disabled={!canBack}
          title="后退"
        >
          <ArrowLeft size={14} />
        </button>
        <button
          type="button"
          className="agent-sidebar__icon-btn"
          onClick={() => goHistory(1)}
          disabled={!canForward}
          title="前进"
        >
          <ArrowRight size={14} />
        </button>
        <button
          type="button"
          className="agent-sidebar__icon-btn"
          onClick={refresh}
          title="刷新"
        >
          <RefreshCw size={13} />
        </button>
        <input
          className="agent-sidebar__url"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onFocus={(e) => {
            addressFocused.current = true;
            e.currentTarget.select();
          }}
          onBlur={() => {
            addressFocused.current = false;
            const t = useBrowserStore.getState().tabs.find((x) => x.id === activeTabId);
            setAddress(t?.url ?? "");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submitAddress();
            } else if (e.key === "Escape") {
              setAddress(activeTab.url);
              e.currentTarget.blur();
            }
          }}
          spellCheck={false}
          autoComplete="off"
          placeholder="输入网址后按回车"
          title="输入网址后按回车"
        />
        <button
          type="button"
          className="agent-sidebar__icon-btn"
          onClick={openInBrowser}
          title="在内置浏览器中打开"
        >
          <ExternalLink size={13} />
        </button>
      </div>

      <div className="agent-sidebar__browser-view">
        {agentDetached ? (
          <div className="agent-sidebar__preparing">该标签已在子窗口中打开</div>
        ) : nativeMode ? (
          // 原生 WebView2 由 Python 覆盖在此矩形上；占位仅用于测量与兜底背景
          <div className="agent-sidebar__native" ref={frameRef}>
            <span className="agent-sidebar__native-hint">正在加载页面…</span>
          </div>
        ) : nativeEnv === "unknown" ? (
          <div className="agent-sidebar__preparing">正在准备浏览器…</div>
        ) : (
          <iframe
            key={`${activeTab.id}:${activeTab.url}:${nonce}`}
            src={activeTab.url}
            title={activeTab.name}
            referrerPolicy="no-referrer"
          />
        )}
      </div>
    </div>
  );
}
