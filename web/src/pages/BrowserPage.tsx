import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useParams } from "react-router";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Plus, Puzzle, RefreshCw } from "lucide-react";
import { sendCommand, subscribeEvent } from "../services/ws";
import { BROWSER_MENU, normalizeUrl, useBrowserStore } from "../features/browser/store";
import type { BrowserProfile } from "../features/browser/ProfileManager";
import type { BrowserExtension } from "../features/browser/ExtensionManager";
import { ExtensionManager } from "../features/browser/ExtensionManager";
import { useNativeBrowserSuspend } from "../features/browser/useNativeBrowserSuspend";
import { useToast } from "../components/toast";
import { useDetachStore } from "../features/floating/detachStore";
import { closeFloat } from "../features/floating/floatClient";
import "./BrowserPage.css";

/**
 * 内置浏览器页（/browser/:menu/:name）：
 *  - 标签数据来自 useBrowserStore（launch.ts 打开「链接打开」类工具时写入）
 *  - v2.3.0：Windows 窗口模式下优先用**原生 WebView2 子窗体**承载（顶层文档，不受
 *    目标站点 X-Frame-Options 限制）；拿到 `app.env.native_browser=false` 或原生创建
 *    失败时，回退到 iframe（原实现，保留给服务模式/非 Windows/异常场景）。
 *  - iframe 模式：全部标签常驻挂载（仅 display 切换），切标签不丢状态。
 *  - 原生模式：页面区域只画一个空占位，位置/尺寸通过 ResizeObserver 同步给 Python。
 */
export function BrowserPage() {
  // react-router 已对路由参数解码；无值时退化为空串（最终落到「标签不存在」空状态）
  const { menu = "", name = "" } = useParams<{ menu: string; name: string }>();
  const navigate = useNavigate();
  const toast = useToast();
  const tabs = useBrowserStore((s) => s.tabs);
  // v3.1.x：profile 隔离后同一 menu/name 可能存在多份（默认 + ·<profile> 后缀），
  // 路由参数无法区分 → 优先按 store 激活态解析当前标签，路由匹配兜底
  const activeId = useBrowserStore((s) => s.activeId);
  // 每个标签的刷新代数：只递增当前标签 → key 变化 → iframe 重新挂载
  const [nonces, setNonces] = useState<Record<string, number>>({});
  const [opening, setOpening] = useState(false);
  // unknown：还在询问 app.env；yes/no：是否具备原生嵌入条件
  const [nativeEnv, setNativeEnv] = useState<"unknown" | "yes" | "no">("unknown");
  const [nativeFailed, setNativeFailed] = useState(false);
  // 地址栏草稿：切换标签/页面 URL 变化时同步，回车提交后写回 store
  const [address, setAddress] = useState("");
  const addressFocused = useRef(false);
  // 原生模式：WebView2 真实的前进/后退可用性（页面内跳转也会更新）
  const [navState, setNavState] = useState({ canBack: false, canForward: false });
  // 主动导航后的短暂窗口：避免轮询把加载中的旧 URL 写回地址栏
  const urlSyncHoldUntil = useRef(0);
  // 轮询请求序号：丢弃过期响应，避免旧 URL 覆盖新 URL
  const navSeqRef = useRef(0);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const knownTabsRef = useRef<string[]>([]);

  // 路由即激活标签：同一 menu/name 可能同时存在默认与 ·<profile> 后缀两份（profile 隔离重建），
  // 优先取 store 激活态，避免 find() 命中旧后缀副本导致切换 profile 后 attach 仍指向旧宿主
  const activeTab = activeId && tabs.some((t) => t.id === activeId)
    ? tabs.find((t) => t.id === activeId)
    : tabs.find((t) => t.menu === menu && t.name === name);
  const activeTabId = activeTab?.id ?? "";
  // v2.3.25：该标签已拖出为子窗口 → 主窗口只显示「已脱离」占位，不再 attach（否则会出现两份页面）
  const detachKey = activeTabId ? `browser::${activeTabId}` : "";
  const detached = useDetachStore((s) => (detachKey ? detachKey in s.detached : false));
  const nativeMode = nativeEnv === "yes" && !nativeFailed;
  // 浮层（工作台设置/确认框/提示词弹层/选择器等 HTML 遮罩）出现 → 隐藏原生控件，消失 → activate 恢复；
  // 由 MutationObserver 统一监视，替代原先逐弹窗枚举 store 状态的写法（会漏新浮层）
  const overlayOpen = useNativeBrowserSuspend(
    nativeMode && !!activeTab && !detached,
    () => { void sendCommand("browser.hide", {}).catch(() => {}); },
    () => {
      if (!activeTab) return;
      void sendCommand("browser.activate", { tab_id: activeTab.id }).catch(() => {});
    },
  );
  const canBack = nativeMode ? navState.canBack : !!activeTab && activeTab.hIndex > 0;
  const canForward = nativeMode ? navState.canForward : !!activeTab && activeTab.hIndex < activeTab.history.length - 1;

  // 路由即激活标签：从顶栏入口或直接改地址进入时，让 store.activeId 跟随路由
  useEffect(() => {
    if (activeTabId) useBrowserStore.getState().setActive(activeTabId);
  }, [activeTabId]);

  // ---- 浏览器 Profile 切换器 ----
  // activeProfile："" = 共享 profile（默认），非空 = 私有 profile id
  // 新开标签时若 activeProfile 非空，标签 ID 追加 ·<profile> 后缀，
  // 后端 native_browser._profile_dir_for_tab 据此路由到对应 profile 目录
  const [activeProfile, setActiveProfile] = useState<string>("");
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [profileOpen, setProfileOpen] = useState(false);
  // 下拉菜单位置：菜单经 createPortal 挂到 body（fixed 定位），
  // 避免被 .browser-page__bar 的 overflow:hidden 裁剪导致点击后"不可见"
  const profileBtnRef = useRef<HTMLButtonElement>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);

  // 加载 profile 列表；订阅后端增删改广播保持同步
  useEffect(() => {
    let canceled = false;
    const load = () => {
      sendCommand("browser.profile.list", {})
        .then((r) => { if (!canceled) setProfiles((r.profiles as BrowserProfile[]) ?? []); })
        .catch(() => {});
    };
    load();
    const unsub = subscribeEvent("browser.profile.changed", load);
    return () => { canceled = true; unsub(); };
  }, []);

  // 下拉菜单点击外部关闭 + Escape + 窗口缩放时收起（菜单位置固定，缩放后可能出屏）
  useEffect(() => {
    if (!profileOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!e.target || !(e.target instanceof HTMLElement)) return;
      // 菜单经 portal 挂在 body 下（.browser-page__profile-menu），需一并匹配
      if (!e.target.closest(".browser-page__profile") && !e.target.closest(".browser-page__profile-menu")) {
        setProfileOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setProfileOpen(false); };
    const onResize = () => setProfileOpen(false);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [profileOpen]);
  const activeProfileObj = profiles.find((p) => p.id === activeProfile);

  /**
   * 选中 profile（""=默认）：除了影响后续新开标签，还要让**当前标签**真正换到目标 profile——
   * 旧标签销毁（L249 effect 自动 browser.close 释放旧宿主）、以同 menu/name/url 的
   * 新后缀身份重建并激活 → attach 副作用按新 tab_id 创建宿主 → 后端路由到对应 user data folder。
   * 已脱离标签（子窗口持有宿主）跳过重建，仅更新新开标签的 profile 记忆。
   */
  function applyProfile(id: string) {
    setActiveProfile(id);
    setProfileOpen(false);
    if (!activeTab || detached) return;
    // 当前标签的 profile 后缀（tab id 形如 菜单::名称·<profile>；无后缀=默认）
    const currentSuffix = activeTab.id.includes("·") ? activeTab.id.slice(activeTab.id.indexOf("·") + 1) : "";
    if ((id || "") === currentSuffix) return; // 同绑定：无需重建
    useBrowserStore.getState().switchTabProfile(activeTab.id, id || undefined);
    // 重建期间给 attach/首次导航留出时间，不把 about:blank 回写地址栏（与切标签同款保护）
    urlSyncHoldUntil.current = Date.now() + 1500;
  }
  // 显示名：shared/空 → 「默认」；超长（>6 字）截断加 …
  const profileLabel = activeProfile === "" || !activeProfileObj
    ? "默认"
    : activeProfileObj.name.length > 6
      ? `${activeProfileObj.name.slice(0, 6)}…`
      : activeProfileObj.name;

  // 标签切换或 URL 被外部更新时，同步地址栏草稿（正在输入时不覆盖）
  useEffect(() => {
    if (addressFocused.current) return;
    setAddress(activeTab?.url ?? "");
  }, [activeTabId, activeTab?.url]);

  // ---- 浏览器扩展 ----
  const [extList, setExtList] = useState<BrowserExtension[]>([]);
  const [extOpen, setExtOpen] = useState(false);       // 扩展下拉菜单开合
  const [extMgrOpen, setExtMgrOpen] = useState(false);  // 扩展管理弹窗开合
  const extBtnRef = useRef<HTMLButtonElement>(null);
  const [extMenuPos, setExtMenuPos] = useState<{ left: number; top: number } | null>(null);

  // 加载扩展列表（挂载 + SSE 变更时刷新；失败静默，按钮仍可用）
  useEffect(() => {
    let canceled = false;
    const loadExt = () => {
      sendCommand("browser.extension.list", {})
        .then((r) => { if (!canceled) setExtList((r.extensions as BrowserExtension[]) ?? []); })
        .catch(() => {});
    };
    loadExt();
    const unsub = subscribeEvent("browser.extension.changed", loadExt);
    return () => { canceled = true; unsub(); };
  }, []);

  // 扩展菜单点击外部关闭 + Escape + 窗口缩放时收起（同 profile 菜单交互）
  useEffect(() => {
    if (!extOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!e.target || !(e.target instanceof HTMLElement)) return;
      if (!e.target.closest(".browser-page__ext") && !e.target.closest(".browser-page__ext-menu")) {
        setExtOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setExtOpen(false); };
    const onResize = () => setExtOpen(false);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [extOpen]);

  // 已启用扩展列表（简化：全部 enabled 的扩展，不按 tab 的 profile 过滤）
  const enabledExtNames = extList.filter((e) => e.enabled).map((e) => e.name);

  // 标签切换/新开标签：给 attach 与首次导航留出时间，期间不把 about:blank 回写
  useEffect(() => {
    if (!activeTabId) return;
    urlSyncHoldUntil.current = Date.now() + 1500;
  }, [activeTabId]);

  // 询问运行形态：只有窗口模式 + Windows 才尝试原生嵌入
  useEffect(() => {
    let alive = true;
    void sendCommand("app.env", {})
      .then((r) => {
        if (!alive) return;
        setNativeEnv(r.native_browser === true ? "yes" : "no");
      })
      .catch(() => {
        if (alive) setNativeEnv("no");
      });
    return () => {
      alive = false;
    };
  }, []);

  const readRect = useCallback(() => {
    const el = frameRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, []);

  /** 读取原生页面的真实 URL 与前进/后退状态，并回写地址栏 */
  const refreshNavState = useCallback(async () => {
    if (!activeTabId) return;
    const seq = ++navSeqRef.current;
    try {
      const r = await sendCommand("browser.state", { tab_id: activeTabId });
      // 已有更新的轮询在途：丢弃本次过期响应
      if (seq !== navSeqRef.current) return;
      const cb = !!r.can_back;
      const cf = !!r.can_forward;
      setNavState((prev) => (prev.canBack === cb && prev.canForward === cf ? prev : { canBack: cb, canForward: cf }));
      const url = typeof r.url === "string" ? r.url : "";
      // 加载中、about:blank 与错误页不代表目标地址，不能回写覆盖标签 URL
      if (r.is_loading === true) return;
      if (!url || url === "about:blank") return;
      if (/^(about:|chrome-error:\/\/|edge-error:\/\/)/i.test(url)) return;
      if (Date.now() < urlSyncHoldUntil.current) return;
      const st = useBrowserStore.getState();
      const tab = st.tabs.find((t) => t.id === activeTabId);
      if (tab && tab.url !== url) st.syncTabUrl(activeTabId, url);
    } catch {
      // 宿主尚未就绪/已释放：保持现状，下个轮询再试
    }
  }, [activeTabId]);

  // 激活/新建原生标签：后端会隐藏其它标签，并复用已存在的宿主（保留页面状态）
  useEffect(() => {
    if (!nativeMode || !activeTab || detached) return;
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
      // 宿主可能已创建但本次 attach/导航失败：先隐藏，避免原生控件盖住随后的 iframe 回退界面
      void sendCommand("browser.hide", {}).catch(() => {});
      setNativeFailed(true);
      toast.err(`原生浏览器不可用，已回退 iframe：${e instanceof Error ? e.message : String(e)}`);
    });
    return () => {
      cancelled = true;
    };
  }, [nativeMode, activeTab, detached, readRect, toast]);

  // 原生模式：轮询页面真实 URL 与前进/后退可用性（网页内点击链接也能同步地址栏与按钮）
  useEffect(() => {
    if (!nativeMode || !activeTabId || detached) return;
    void refreshNavState();
    const timer = window.setInterval(() => { void refreshNavState(); }, 500);
    const onVis = () => { if (!document.hidden) void refreshNavState(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [nativeMode, activeTabId, detached, refreshNavState]);

  // 窗口缩放/布局变化时同步原生控件矩形（CSS 像素；DPI 由后端换算）；浮层挂起期停止推送
  useEffect(() => {
    if (!nativeMode || !activeTab || detached || overlayOpen) return;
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
  }, [nativeMode, activeTab, detached, overlayOpen, readRect]);

  // v2.3.28：当前标签已脱离 → 隐藏主窗口内其它标签的原生页面，露出「已脱离」占位。
  // 否则切到已脱离标签时，上一个标签的 WebView2 会继续盖在占位上，出现「导航是 A、内容却是 B」。
  useEffect(() => {
    if (!nativeMode || !activeTab || !detached) return;
    void sendCommand("browser.hide", {}).catch(() => {});
  }, [nativeMode, activeTab, detached]);

  // 标签被关闭时释放对应原生宿主（最后一个标签由页面卸载统一隐藏）
  useEffect(() => {
    if (!nativeMode) return;
    const current = new Set(tabs.map((t) => t.id));
    for (const id of knownTabsRef.current) {
      if (!current.has(id)) void sendCommand("browser.close", { tab_id: id }).catch(() => {});
    }
    knownTabsRef.current = [...current];
  }, [nativeMode, tabs]);

  // 离开浏览器页（切菜单/回首页）时隐藏原生控件，避免覆盖其它页面
  useEffect(() => {
    if (!nativeMode) return;
    return () => {
      void sendCommand("browser.hide", {}).catch(() => {});
    };
  }, [nativeMode]);

  /** 刷新当前标签：原生走 WebView2.Reload，iframe 走 nonce 重建 */
  function refresh() {
    if (!activeTab) return;
    if (nativeMode) {
      void sendCommand("browser.reload", { tab_id: activeTab.id }).catch((e) => {
        toast.err(`刷新失败：${e instanceof Error ? e.message : String(e)}`);
      });
      return;
    }
    setNonces((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }));
  }

  /** 地址栏回车：更新标签 URL；原生模式由 attach 副作用导航，iframe 模式由 src 变化重载 */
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
      // 短暂抑制轮询回写，避免加载期间把旧 URL 写回地址栏
      urlSyncHoldUntil.current = Date.now() + 1200;
      if (url !== activeTab.url) {
        // 写回 store → attach 副作用导航（后端发现 host.url 已变，只导航一次）
        st.syncTabUrl(activeTab.id, url);
        window.setTimeout(() => { void refreshNavState(); }, 250);
      } else {
        // 地址未变也强制重新打开（页面内跳转后回到该地址 / 同址回车）
        void sendCommand("browser.navigate", { tab_id: activeTab.id, url })
          .then(() => { window.setTimeout(() => { void refreshNavState(); }, 250); })
          .catch((e) => toast.err(`打开失败：${e instanceof Error ? e.message : String(e)}`));
      }
    } else if (url !== activeTab.url) {
      st.updateTabUrl(activeTab.id, url);
    } else {
      // iframe 模式同址回车 = 重新加载
      setNonces((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }));
    }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }

  /** 后退 / 前进：原生模式走 WebView2 会话历史（覆盖网页内链接跳转），iframe 模式用应用内历史 */
  function goHistory(delta: number) {
    if (!activeTab) return;
    if (nativeMode) {
      urlSyncHoldUntil.current = Date.now() + 300;
      void sendCommand(delta < 0 ? "browser.back" : "browser.forward", { tab_id: activeTab.id })
        .then(() => { window.setTimeout(() => { void refreshNavState(); }, 320); })
        .catch((e) => toast.err(`导航失败：${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    useBrowserStore.getState().goHistory(activeTab.id, delta);
  }

  /** 用当前窗口的新标签页打开地址栏中的链接 */
  function openInNewTab() {
    const url = normalizeUrl(address) || activeTab?.url;
    if (!url) return;
    // 非 shared/空的 profile：新标签 ID 追加 ·<profile> 后缀（已含「·」不重复追加）
    const suffix = activeProfile || undefined;
    const tab = useBrowserStore.getState().openUrlTab(url, suffix);
    navigate(`/browser/${encodeURIComponent(tab.menu)}/${encodeURIComponent(tab.name)}`);
  }

  /** 在系统默认浏览器中打开（工具标签走 tool.run；地址栏新标签页直接打开 URL） */
  async function openExternal() {
    if (!activeTab || opening) return;
    setOpening(true);
    try {
      const r = activeTab.menu === BROWSER_MENU
        ? await sendCommand("shell.open_url", { url: activeTab.url })
        : await sendCommand("tool.run", { menu: activeTab.menu, name: activeTab.name });
      toast.ok(String(r.message ?? "已在外部浏览器打开"));
    } catch (e) {
      // sendCommand 超时会抛 "cmd tool.run timeout"，与普通失败一样给出明确提示
      toast.err(`外部打开失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setOpening(false);
    }
  }

  if (!activeTab) {
    return (
      <div className="browser-page">
        <div className="browser-page__empty">
          <div className="browser-page__empty-title">标签不存在</div>
          <div className="browser-page__empty-hint">
            该链接工具未在本次会话中打开，或对应标签已被关闭。
          </div>
          <button onClick={() => navigate("/")}>返回首页</button>
        </div>
      </div>
    );
  }

  return (
    <div className="browser-page">
      <div className="browser-page__bar">
        <button
          className="browser-page__btn browser-page__btn--icon"
          onClick={() => goHistory(-1)}
          disabled={!canBack}
          title="后退"
        >
          <ArrowLeft size={15} />
        </button>
        <button
          className="browser-page__btn browser-page__btn--icon"
          onClick={() => goHistory(1)}
          disabled={!canForward}
          title="前进"
        >
          <ArrowRight size={15} />
        </button>
        <button
          className="browser-page__btn browser-page__btn--icon"
          onClick={refresh}
          title="重新加载当前页面"
        >
          <RefreshCw size={14} />
        </button>
        <input
          className="browser-page__url"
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
          placeholder="输入网址后按回车访问"
          title="输入网址后按回车访问"
        />
        <button
          className="browser-page__btn browser-page__btn--icon"
          onClick={openInNewTab}
          title="用当前窗口的新标签页打开该链接"
        >
          <Plus size={15} />
        </button>
        {/* 浏览器扩展按钮（恒显示，便于 0 扩展时也能进管理） */}
        <div className="browser-page__ext">
          <button
            ref={extBtnRef}
            className="browser-page__btn browser-page__btn--icon"
            title="浏览器扩展（拼图）"
            onClick={() => {
              if (!extOpen) {
                const r = extBtnRef.current?.getBoundingClientRect();
                if (r) {
                  const width = 200;
                  const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
                  setExtMenuPos({ left, top: r.bottom + 4 });
                }
              }
              setExtOpen((v) => !v);
            }}
          >
            <Puzzle size={14} />
          </button>
          {extOpen && extMenuPos && createPortal(
            <div
              className="browser-page__ext-menu"
              style={{ left: extMenuPos.left, top: extMenuPos.top }}
            >
              {enabledExtNames.length > 0 ? (
                enabledExtNames.map((name) => (
                  <div key={name} className="browser-page__ext-menu__item" title={name}>
                    {name}
                  </div>
                ))
              ) : (
                <div className="browser-page__ext-menu__item browser-page__ext-menu__item--hint">
                  暂无已启用扩展
                </div>
              )}
              <div className="browser-page__ext-menu__divider" />
              <button
                className="browser-page__ext-menu__item"
                onClick={() => { setExtMgrOpen(true); setExtOpen(false); }}
              >
                管理扩展…
              </button>
            </div>,
            document.body,
          )}
        </div>
        {/* 工具条按钮顺序：URL 输入 → ＋ → 扩展 → Profile 切换器 → 外部打开（紧凑成组，仅多于 1 个 profile 时显示） */}
        {profiles.length > 1 && (
          <div className="browser-page__profile">
            <button
              ref={profileBtnRef}
              className="browser-page__btn browser-page__profile__btn"
              title="浏览器 Profile（切换将重建当前标签，登录态随之隔离）"
              onClick={() => {
                if (!profileOpen) {
                  // 打开前取按钮在视口中的位置，菜单 fixed 定位在按钮下方（右缘对齐，防出屏）
                  const r = profileBtnRef.current?.getBoundingClientRect();
                  if (r) {
                    const width = 184; // 菜单 min-width 160 + padding
                    const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
                    setMenuPos({ left, top: r.bottom + 4 });
                  }
                }
                setProfileOpen((v) => !v);
              }}
            >
              <Globe size={14} />
              <span className="browser-page__profile__label">{profileLabel}</span>
            </button>
            {profileOpen && menuPos && createPortal(
              <div className="browser-page__profile-menu" style={{ left: menuPos.left, top: menuPos.top }}>
                <button
                  className={"browser-page__profile__item" + (activeProfile === "" ? " active" : "")}
                  onClick={() => applyProfile("")}
                >
                  共享 profile（默认）
                </button>
                {profiles.filter((p) => !p.is_shared).map((p) => (
                  <button
                    key={p.id}
                    className={"browser-page__profile__item" + (activeProfile === p.id ? " active" : "")}
                    onClick={() => applyProfile(p.id)}
                  >
                    {p.name}
                  </button>
                ))}
              </div>,
              document.body,
            )}
          </div>
        )}
        <button
          className="browser-page__btn browser-page__btn--icon"
          onClick={() => void openExternal()}
          disabled={opening}
          title="用系统默认浏览器打开该链接"
        >
          <ExternalLink size={15} />
        </button>
      </div>

      <div className="browser-page__frames">
        {nativeMode ? (
          detached ? (
            // v2.3.25：页面已拖出为子窗口 → 原位置显示占位，点击把同一个页面收回主窗口
            <button
              className="browser-page__native browser-page__native--detached"
              onClick={() => closeFloat(detachKey)}
              title="点击还原到主窗口（页面状态保持不变）"
            >
              <span className="browser-page__native-hint">该页面已脱离为子窗口</span>
              <span className="browser-page__native-sub">点击此处还原到主窗口（页面状态保持不变）</span>
            </button>
          ) : (
            // 原生控件由 Python 覆盖在此矩形上；占位仅用于测量与兜底背景
            <div className="browser-page__native" ref={frameRef}>
              <span className="browser-page__native-hint">正在加载页面…</span>
            </div>
          )
        ) : nativeEnv === "unknown" ? (
          <div className="browser-page__preparing">正在准备浏览器…</div>
        ) : (
          /* iframe 降级：全部标签常驻，非激活项 display:none，切回不重新加载 */
          tabs.map((tab) => (
            <div
              key={tab.id}
              className="browser-page__frame"
              style={{ display: tab.id === activeTab.id ? "block" : "none" }}
            >
              <iframe
                key={`${tab.id}:${nonces[tab.id] ?? 0}`}
                src={tab.url}
                title={tab.name}
                referrerPolicy="no-referrer"
              />
            </div>
          ))
        )}
      </div>

      {/* 扩展管理弹窗（从工具条扩展按钮的下拉菜单中打开） */}
      {extMgrOpen ? <ExtensionManager onClose={() => setExtMgrOpen(false)} /> : null}
    </div>
  );
}
