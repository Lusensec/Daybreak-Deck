import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { createPortal } from "react-dom";
import {
  BookOpen, Bot, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, GitBranch, Globe, Home,
  PanelLeftClose, PanelLeftOpen, Plus, Settings, X,
} from "lucide-react";
import { useMenuStore } from "../features/menu/store";
import type { MenuInfo } from "../features/menu/store";
import { useSettingsModal } from "../store/settingsModal";
import { sendCommand } from "../services/ws";
import { confirmLeaveWorkflow } from "../features/workflow/store";
import { useWorkflowTabs, workflowEntryPath } from "../features/workflow/tabs";
import { useAgentTabs, agentEntryPath } from "../features/agent/tabs";
import { useBrowserStore, BROWSER_MENU, BROWSER_HOME_NAME } from "../features/browser/store";
import { useDetachStore } from "../features/floating/detachStore";
import { useDetachDrag } from "../features/floating/useDetachDrag";
import { detachToFloat, closeFloat } from "../features/floating/floatClient";
import { SearchInput } from "../ui";
import { CtxMenu, ctxItemsFor, type CtxState, type CtxTarget } from "./DynamicMenuNav";
import { useFixedTabs, FIXED_TAB_ORDER, type FixedTabKey } from "../features/menu/fixedTabs";
import { promptOpen } from "./PromptDialog";
import { useToast } from "./toast";
import "./SideNav.css";

/** 左侧导航栏（v3.2 企业级壳层 · Fluent NavigationView 风格）：
 *  - 固定入口：首页 / 工作流 / Agent / 知识库 / 浏览器（永远可见，不参与菜单排序）；
 *  - 「我的菜单」：全部用户菜单栏常驻左侧，点菜单展开其导航列表并直接进入首个导航；
 *  - 菜单行 / 导航行可拖出侧栏 → 脱离为独立子窗口（点击收回），与改造前行为一致；
 *  - 整栏可折叠为图标条、右边缘可拖拽调宽（均持久化 localStorage）；
 *  - 底部「工作台设置」入口；右键菜单、搜索、移动端抽屉全部保留。
 */

const COLLAPSE_KEY = "daybreak.sidebar.collapsed";
const EXPAND_KEY = "daybreak.sidebar.expanded";
/** 侧栏宽度（可拖右边缘拉伸）——持久化在 localStorage */
const WIDTH_KEY = "daybreak.sidebar.width";
const WIDTH_MIN = 180;
const WIDTH_MAX = 480;
const WIDTH_DEFAULT = 240;

function loadCollapsed(): boolean {
  try { return localStorage.getItem(COLLAPSE_KEY) === "1"; } catch { return false; }
}
function loadExpanded(): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(EXPAND_KEY) || "{}");
    return v && typeof v === "object" ? (v as Record<string, boolean>) : {};
  } catch { return {}; }
}
function loadWidth(): number {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(n) && n >= WIDTH_MIN && n <= WIDTH_MAX) return n;
  } catch { /* ignore */ }
  return WIDTH_DEFAULT;
}
function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* 隐私模式忽略 */ }
}

/** 固定入口行（首页 / 工作流 / Agent / 知识库 / 浏览器）：不参与拖拽脱离与菜单排序；
 *  右键 → 关闭类菜单（关闭/关闭左侧/关闭其他/关闭右侧/全部关闭） */
function FixedEntry({ icon, label, active, collapsed, title, onClick, onContextMenu, dimmed }: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  collapsed: boolean;
  title: string;
  onClick: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  dimmed?: boolean;
}) {
  return (
    <div className="side-nav__row">
      <button
        className={"side-nav__item" + (active ? " is-active" : "") + (dimmed ? " is-dimmed" : "")}
        title={title}
        aria-label={title}
        aria-current={active ? "page" : undefined}
        onClick={onClick}
        onContextMenu={onContextMenu}
      >
        <span className="side-nav__item-icon" aria-hidden>{icon}</span>
        {collapsed ? null : <span className="side-nav__item-label">{label}</span>}
      </button>
    </div>
  );
}

/** 用户菜单行：点击展开/收缩导航；拖出侧栏 → 脱离为子窗口 */
function MenuRow({ menu, isOpen, isActive, collapsed, barRef, onToggle, onCtx }: {
  menu: MenuInfo;
  isOpen: boolean;
  isActive: boolean;
  collapsed: boolean;
  barRef: React.RefObject<HTMLElement | null>;
  onToggle: () => void;
  onCtx: (e: React.MouseEvent) => void;
}) {
  const detached = useDetachStore((s) => menu.name in s.detached);
  const { startDrag, suppressClick, ghost, hoverMe } = useDetachDrag({
    name: menu.name,
    key: menu.name,
    label: menu.name,
    color: menu.menu_color,
    reorderable: false,
    barRef,
    detach: (x, y) => {
      void detachToFloat({
        key: menu.name,
        label: menu.name,
        kind: "menu",
        menu: menu.name,
        nav: menu.navigation_bar_name[0] ?? "首页",
        x,
        y,
      });
    },
  });

  return (
    <>
      <div className="side-nav__row">
        <button
          className={
            "side-nav__item side-nav__item--menu"
            + (isActive ? " is-active" : "")
            + (detached ? " is-detached" : "")
            + (hoverMe ? " is-drop-target" : "")
          }
          data-detach-btn={menu.name}
          onPointerDown={startDrag}
          aria-label={menu.name}
          aria-expanded={collapsed ? undefined : isOpen}
          onClick={(e) => {
            if (suppressClick()) { e.preventDefault(); return; }
            if (detached) { closeFloat(menu.name); return; }
            onToggle();
          }}
          onContextMenu={onCtx}
          title={
            detached
              ? `「${menu.name}」已脱离为子窗口，点击收回`
              : collapsed
                ? `${menu.name}（${menu.tool_count} 个工具）`
                : `${menu.name}｜点击${isOpen ? "收起" : "展开"}导航｜拖出侧栏可脱离为子窗口｜右键 重命名/删除`
          }
        >
          <span className="side-nav__item-icon" aria-hidden>
            {isOpen && !collapsed ? <FolderOpen size={15} /> : <Folder size={15} />}
          </span>
          {collapsed ? null : (
            <>
              <span className="side-nav__dot" style={{ background: menu.menu_color || "#0f6cbd" }} />
              <span className="side-nav__item-label">{menu.name}</span>
              {detached ? <span className="side-nav__tag">已脱离</span> : null}
              <span className="side-nav__count" title={`${menu.navigation_bar_name.length} 个导航 · ${menu.tool_count} 个工具`}>
                {menu.tool_count}
              </span>
            </>
          )}
        </button>
      </div>
      {ghost}
    </>
  );
}

/** 导航行：点击进入工具画布；拖出侧栏 → 脱离为子窗口 */
function NavRow({ menu, nav, active, barRef, onOpen, onCtx }: {
  menu: string;
  nav: string;
  active: boolean;
  barRef: React.RefObject<HTMLElement | null>;
  onOpen: () => void;
  onCtx: (e: React.MouseEvent) => void;
}) {
  const key = `${menu}::${nav}`;
  const detached = useDetachStore((s) => key in s.detached);
  const { startDrag, suppressClick, ghost, hoverMe } = useDetachDrag({
    name: nav,
    key,
    label: nav,
    barRef,
    reorderable: false,
    detach: (x, y) => {
      void detachToFloat({ key, label: `${menu} · ${nav}`, kind: "nav", menu, nav, x, y });
    },
  });

  return (
    <>
      <button
        className={
          "side-nav__nav"
          + (active ? " is-active" : "")
          + (detached ? " is-detached" : "")
          + (hoverMe ? " is-drop-target" : "")
        }
        data-detach-btn={key}
        onPointerDown={startDrag}
        aria-label={`${menu} / ${nav}`}
        onClick={(e) => {
          if (suppressClick()) { e.preventDefault(); return; }
          if (detached) { closeFloat(key); return; }
          onOpen();
        }}
        onContextMenu={onCtx}
        title={
          detached
            ? `「${menu} · ${nav}」已脱离为子窗口，点击收回`
            : `打开「${menu} / ${nav}」｜拖出侧栏可脱离为子窗口`
        }
      >
        <span className="side-nav__nav-bar" aria-hidden />
        <span className="side-nav__nav-label">{nav}</span>
        {detached ? <span className="side-nav__tag">已脱离</span> : null}
      </button>
      {ghost}
    </>
  );
}

export function SideNav({ mobileOpen, onClose }: {
  mobileOpen?: boolean;
  onClose?: () => void;
}) {
  const menus = useMenuStore((s) => s.menus);
  const activeMenu = useMenuStore((s) => s.activeMenu);
  const activeNav = useMenuStore((s) => s.activeNav);
  const navigate = useNavigate();
  const location = useLocation();
  const openSettings = useSettingsModal((s) => s.openModal);

  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [expanded, setExpanded] = useState<Record<string, boolean>>(loadExpanded);
  // 侧栏宽度（拖右边缘拉伸）
  const [width, setWidth] = useState(loadWidth);
  const resizingRef = useRef(false);
  // 拖出脱离的「栏内/栏外」参照：整个侧栏（拖到侧栏之外松手 = 脱离）
  const asideRef = useRef<HTMLElement>(null);
  // 右键菜单：菜单项/导航项复用同一套动作；menuName 记录导航所属菜单
  const [ctx, setCtx] = useState<{ state: CtxState; menuName: string } | null>(null);
  // 列表空白处右键：增加菜单栏 / 导航栏 / 工具
  const [blankCtx, setBlankCtx] = useState<{ x: number; y: number } | null>(null);
  // 固定入口：打开状态（useFixedTabs）+ 右键关闭菜单
  const fixedTabs = useFixedTabs((s) => s.open);
  const [fixedCtx, setFixedCtx] = useState<{ x: number; y: number; target: CtxTarget } | null>(null);
  const toast = useToast();

  // 固定入口路由：工作流 / Agent 回到上次停留的页面；浏览器指向激活标签（否则首页标签）
  const workflowActive = location.pathname.startsWith("/workflows");
  const workflowTabId = useWorkflowTabs((s) => s.activeId);
  const workflowTo = workflowEntryPath(workflowTabId);
  const agentActive = location.pathname.startsWith("/agents");
  const agentTabId = useAgentTabs((s) => s.activeId);
  const agentTo = agentEntryPath(agentTabId);
  const knowledgeActive = location.pathname.startsWith("/knowledge");
  const browserActive = location.pathname.startsWith("/browser");
  const browserTabs = useBrowserStore((s) => s.tabs);
  const browserActiveId = useBrowserStore((s) => s.activeId);
  const browserTab = browserTabs.find((t) => t.id === browserActiveId) ?? browserTabs[0];
  const browserTo = browserTab
    ? `/browser/${encodeURIComponent(browserTab.menu)}/${encodeURIComponent(browserTab.name)}`
    : `/browser/${encodeURIComponent(BROWSER_MENU)}/${encodeURIComponent(BROWSER_HOME_NAME)}`;
  const homeActive = location.pathname === "/";

  function openCtx(e: React.MouseEvent, target: CtxTarget, menuName: string) {
    e.preventDefault();
    e.stopPropagation();
    setCtx({ state: { x: e.clientX, y: e.clientY, target }, menuName });
  }

  const visible = menus;

  // 顶部搜索：同时匹配「菜单栏名称」与「导航栏名称」，回车打开首条，Esc 清空
  const [query, setQuery] = useState("");
  const searching = !collapsed && query.trim().length > 0;
  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [] as { menu: MenuInfo; nav?: string }[];
    const out: { menu: MenuInfo; nav?: string }[] = [];
    for (const m of visible) {
      if (m.name.toLowerCase().includes(q)) out.push({ menu: m });
      for (const n of m.navigation_bar_name) {
        if (n.toLowerCase().includes(q)) out.push({ menu: m, nav: n });
      }
    }
    return out.slice(0, 40);
  }, [query, visible]);

  // 折叠态持久化
  useEffect(() => { save(COLLAPSE_KEY, collapsed ? "1" : "0"); }, [collapsed]);
  // 展开态持久化
  useEffect(() => { save(EXPAND_KEY, JSON.stringify(expanded)); }, [expanded]);
  // 宽度持久化（折叠态不写，展开时恢复用户设定值）
  useEffect(() => { if (!collapsed) save(WIDTH_KEY, String(width)); }, [collapsed, width]);
  // 当前激活的菜单 → 侧栏自动展开（与页签行保持一致，便于对照）
  useEffect(() => {
    if (!activeMenu) return;
    setExpanded((prev) => (prev[activeMenu] ? prev : { ...prev, [activeMenu]: true }));
  }, [activeMenu]);

  /** 拖右边缘改宽度：window 级监听（指针移出侧栏仍能收到）；mouseup 丢失靠 blur/pointercancel 兜底 */
  function startResize(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (collapsed) return;
    const startX = e.screenX;
    const startW = width;
    resizingRef.current = true;

    const onMove = (ev: MouseEvent) => {
      if (!resizingRef.current) return;
      const next = Math.round(Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, startW + (ev.screenX - startX))));
      setWidth(next);
    };
    const teardown = () => {
      resizingRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", teardown);
      window.removeEventListener("pointercancel", teardown);
      window.removeEventListener("blur", teardown);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", teardown);
    window.addEventListener("pointercancel", teardown);
    window.addEventListener("blur", teardown);
  }

  /** 打开菜单：展开导航 + 跳到首个导航（离开工作流编辑页前先确认未保存修改） */
  async function openMenu(m: MenuInfo, nav?: string) {
    if (!(await confirmLeaveWorkflow())) return;
    const st = useMenuStore.getState();
    const target = nav ?? st.navForMenu(m.name);
    st.openToolCanvas(m.name, target);
    setExpanded((prev) => (prev[m.name] ? prev : { ...prev, [m.name]: true }));
    navigate(`/tools/${encodeURIComponent(m.name)}/${encodeURIComponent(target)}`);
  }

  /** 整行即开关：导航子树收起时（expanded=false）点 → 展开并跳转首个导航；
   *  导航子树已展开时（expanded=true）点 → 只收起。
   *  收缩态（整栏折叠）下导航子树本就不可见，纯 toggle 是空操作、首次点击会被吞掉（要点两次），
   *  故收缩态始终直接打开菜单，不做展开/收起 toggle。 */
  function onMenuClick(m: MenuInfo) {
    if (!collapsed && expanded[m.name]) {
      setExpanded((prev) => ({ ...prev, [m.name]: false }));
      return;
    }
    void openMenu(m);
  }

  /** 固定入口跳转：同一路由不重复跳转；离开工作流编辑页前先确认 */
  function goFixed(to: string) {
    if (location.pathname === to) return;
    void (async () => {
      if (await confirmLeaveWorkflow()) navigate(to);
    })();
  }

  const allExpanded = visible.length > 0 && visible.every((m) => expanded[m.name]);

  return (
    <aside
      ref={asideRef}
      className={"side-nav" + (mobileOpen ? " side-nav--mobile-open" : "")}
      data-collapsed={collapsed ? "1" : "0"}
      aria-label="主导航"
      style={collapsed ? undefined : { width: `${width}px` }}
    >
      <div className="side-nav__head">
        <button
          className="side-nav__close"
          title="关闭导航栏"
          aria-label="关闭导航栏"
          onClick={onClose}
        >
          <X size={15} />
        </button>
        {collapsed ? null : <span className="side-nav__head-title">导航</span>}
        <div className="side-nav__head-actions">
          {collapsed ? null : (
            <button
              className="side-nav__icon-btn"
              title={allExpanded ? "全部收起" : "全部展开"}
              aria-label={allExpanded ? "全部收起" : "全部展开"}
              onClick={() =>
                setExpanded(
                  allExpanded
                    ? {}
                    : Object.fromEntries(visible.map((m) => [m.name, true])),
                )
              }
            >
              {allExpanded ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
            </button>
          )}
          <button
            className="side-nav__icon-btn"
            title={collapsed ? "展开导航栏" : "收起导航栏"}
            aria-label={collapsed ? "展开导航栏" : "收起导航栏"}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
          </button>
        </div>
      </div>

      {/* 顶部搜索行：匹配菜单 / 导航（折叠态隐藏） */}
      {collapsed ? null : (
        <div className="side-nav__search">
          <SearchInput
            className="side-nav__search-ui"
            value={query}
            placeholder="搜索菜单 / 导航"
            spellCheck={false}
            aria-label="搜索菜单或导航"
            onValueChange={setQuery}
            onClear={() => setQuery("")}
            onKeyDown={(e) => {
              if (e.key === "Escape") { setQuery(""); e.currentTarget.blur(); return; }
              if (e.key === "Enter" && searchResults.length > 0) {
                const r = searchResults[0];
                void openMenu(r.menu, r.nav);
                setQuery("");
              }
            }}
          />
        </div>
      )}

      <nav
        className="side-nav__list"
        onContextMenu={(e) => {
          // 只响应列表空白处（菜单/导航行已有自己的右键菜单）
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          setBlankCtx({ x: e.clientX, y: e.clientY });
        }}
      >
        {/* 固定入口：首页 / 工作流 / Agent / 知识库 / 浏览器（不参与菜单排序，不可拖出；
            右键可关闭；关闭后灰色显示，点击重新打开） */}
        {!searching ? (
          <>
            {FIXED_TAB_ORDER.map((key) => {
              const entryMap: Record<FixedTabKey, { icon: React.ReactNode; label: string; active: boolean; title: string; onClick: () => void }> = {
                home: { icon: <Home size={16} />, label: "首页", active: homeActive, title: "首页：工作台总览", onClick: () => goFixed("/") },
                workflows: { icon: <GitBranch size={16} />, label: "工作流", active: workflowActive, title: "工作流画布（节点编排）", onClick: () => goFixed(workflowTo) },
                agents: { icon: <Bot size={16} />, label: "Agent", active: agentActive, title: "全局 Agent（定义库、独立会话与节点调试）", onClick: () => goFixed(agentTo) },
                knowledge: { icon: <BookOpen size={16} />, label: "知识库", active: knowledgeActive, title: "知识库（与工作台设置中的知识库管理一致）", onClick: () => goFixed("/knowledge") },
                browser: { icon: <Globe size={16} />, label: "浏览器", active: browserActive, title: "内置浏览器（有激活标签指向激活标签，否则打开首页）", onClick: () => goFixed(browserTo) },
              };
              const e = entryMap[key];
              const isOpen = fixedTabs.includes(key);
              return (
                <FixedEntry
                  key={key}
                  icon={e.icon}
                  label={e.label}
                  active={e.active && isOpen}
                  collapsed={collapsed}
                  title={isOpen ? e.title : `${e.title}（已关闭，点击重新打开）`}
                  dimmed={!isOpen}
                  onClick={() => {
                    useFixedTabs.getState().openTab(key);
                    e.onClick();
                  }}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    setFixedCtx({ x: ev.clientX, y: ev.clientY, target: { kind: "fixed", name: key } });
                  }}
                />
              );
            })}
            {collapsed ? (
              <div className="side-nav__divider" role="separator" />
            ) : (
              <div className="side-nav__section">我的菜单</div>
            )}
          </>
        ) : null}

        {searching ? (
          <div className="side-nav__search-results">
            {searchResults.length === 0 ? (
              <div className="side-nav__search-empty">没有匹配的菜单或导航</div>
            ) : (
              searchResults.map((r, i) => (
                <button
                  key={`${r.menu.name}__${r.nav ?? ""}__${i}`}
                  className="side-nav__search-item"
                  title={r.nav ? `打开「${r.menu.name} / ${r.nav}」` : `打开菜单「${r.menu.name}」`}
                  onClick={() => { void openMenu(r.menu, r.nav); setQuery(""); }}
                >
                  <span className="side-nav__dot" style={{ background: r.menu.menu_color || "#0f6cbd" }} />
                  {r.nav ? (
                    <>
                      <span className="side-nav__search-item__menu">{r.menu.name}</span>
                      <span className="side-nav__search-item__sep">/</span>
                      <span className="side-nav__search-item__nav">{r.nav}</span>
                    </>
                  ) : (
                    <span className="side-nav__search-item__nav">{r.menu.name}</span>
                  )}
                </button>
              ))
            )}
          </div>
        ) : visible.length === 0 ? (
          collapsed ? null : (
            <div className="side-nav__empty">
              暂无菜单栏
              <button className="side-nav__empty-btn" onClick={() => openSettings({ tab: "menus" })}>
                <Plus size={12} /> 新建
              </button>
            </div>
          )
        ) : (
          visible.map((m) => {
            const isActive = activeMenu === m.name;
            const isOpen = !!expanded[m.name];
            return (
              <div className={"side-nav__menu" + (isActive ? " is-active" : "")} key={m.name}>
                <MenuRow
                  menu={m}
                  isOpen={isOpen}
                  isActive={isActive}
                  collapsed={collapsed}
                  barRef={asideRef}
                  onToggle={() => onMenuClick(m)}
                  onCtx={(e) => openCtx(e, { kind: "menu", name: m.name }, m.name)}
                />

                {/* 导航栏列表：像文件夹那样逐层展开（折叠整栏时一并隐藏） */}
                {!collapsed && isOpen ? (
                  <div className="side-nav__navs">
                    {m.navigation_bar_name.length === 0 ? (
                      <div className="side-nav__nav-empty">暂无导航栏</div>
                    ) : (
                      m.navigation_bar_name.map((n) => (
                        <NavRow
                          key={n}
                          menu={m.name}
                          nav={n}
                          active={isActive && activeNav === n}
                          barRef={asideRef}
                          onOpen={() => { void openMenu(m, n); }}
                          onCtx={(e) => openCtx(e, { kind: "nav", name: n }, m.name)}
                        />
                      ))
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </nav>

      <div className="side-nav__foot">
        <button
          className="side-nav__item side-nav__item--foot"
          title="打开工作台设置"
          onClick={() => openSettings()}
        >
          <span className="side-nav__item-icon" aria-hidden><Settings size={16} /></span>
          {collapsed ? null : <span className="side-nav__item-label">工作台设置</span>}
        </button>
      </div>

      {/* 右边缘拖拽手柄 —— 左右拉伸侧栏宽度（180~480px，持久化）；折叠态不显示 */}
      {collapsed ? null : (
        <div
          className="side-nav__resizer"
          title="拖动调整侧栏宽度"
          onMouseDown={startResize}
        />
      )}

      {/* 右键菜单通过 portal 挂到 body：避免被侧栏 overflow / 层叠上下文裁剪 */}
      {ctx
        ? createPortal(
            <CtxMenu
              state={ctx.state}
              items={ctxItemsFor(ctx.state.target, {
                menuName: ctx.menuName,
                navigate,
                omitUnpin: ctx.state.target.kind === "menu",
              })}
              onClose={() => setCtx(null)}
            />,
            document.body,
          )
        : null}

      {/* 固定入口右键：关闭 / 关闭左侧 / 关闭其他 / 关闭右侧 / 全部关闭 */}
      {fixedCtx
        ? createPortal(
            <CtxMenu
              state={{ x: fixedCtx.x, y: fixedCtx.y, target: fixedCtx.target }}
              items={ctxItemsFor(fixedCtx.target, { menuName: "", navigate, omitUnpin: true })}
              onClose={() => setFixedCtx(null)}
            />,
            document.body,
          )
        : null}

      {/* 列表空白处右键：增加菜单栏 / 导航栏 / 工具 */}
      {blankCtx
        ? createPortal(
            <CtxMenu
              state={{ ...blankCtx, target: { kind: "menu", name: "" } }}
              items={[
                {
                  label: "增加菜单栏", icon: "plus",
                  run: () => openSettings({ tab: "menus" }),
                },
                {
                  label: "增加导航栏", icon: "plus",
                  run: async () => {
                    const targetMenu = activeMenu || menus[0]?.name || "";
                    const m = menus.find((x) => x.name === targetMenu);
                    if (!m) { openSettings({ tab: "menus" }); return; }
                    const nn = await promptOpen(`在菜单栏「${m.name}」下添加导航栏`, "");
                    if (nn === null) return;
                    const name = nn.trim();
                    if (!name) return;
                    try {
                      await sendCommand("menu.add_nav", { menu: m.name, nav: name });
                      toast.ok(`导航栏「${name}」已添加`);
                    } catch (e) {
                      toast.err(`添加失败：${e instanceof Error ? e.message : String(e)}`);
                    }
                  },
                },
                {
                  label: "增加工具", icon: "plus",
                  run: () => {
                    const targetMenu = activeMenu || menus[0]?.name || "";
                    const m = menus.find((x) => x.name === targetMenu);
                    if (!m) { openSettings({ tab: "menus" }); return; }
                    const nv = m.name === activeMenu && activeNav ? activeNav : (m.navigation_bar_name[0] || "首页");
                    openSettings({ tab: "tools", menu: m.name, nav: nv });
                  },
                },
              ]}
              onClose={() => setBlankCtx(null)}
            />,
            document.body,
          )
        : null}
    </aside>
  );
}
