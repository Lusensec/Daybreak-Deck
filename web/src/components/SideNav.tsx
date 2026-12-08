import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { createPortal } from "react-dom";
import {
  ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, GitBranch,
  PanelLeftClose, PanelLeftOpen, Pin, Plus, Search, Wrench, X,
} from "lucide-react";
import { useMenuStore } from "../features/menu/store";
import type { MenuInfo } from "../features/menu/store";
import { useSettingsModal } from "../store/settingsModal";
import { sendCommand } from "../services/ws";
import { confirmLeaveWorkflow } from "../features/workflow/store";
import { useWorkflowTabs, workflowEntryPath } from "../features/workflow/tabs";
import { CtxMenu, ctxItemsFor, type CtxState, type CtxTarget } from "./DynamicMenuNav";
import { promptOpen } from "./PromptDialog";
import { useToast } from "./toast";
import "./SideNav.css";

/** v2.2.0 左侧导航栏（文件夹式）：
 *  - 全部用户菜单栏常驻左侧（像文件夹那样），菜单下可展开/收缩其导航栏列表；
 *  - 点菜单 → 该菜单**上架到顶栏**（pin）并展开顶栏导航行，同时跳到首个导航；
 *  - 点导航 → 上架所属菜单并直接定位到该导航；
 *  - 整栏可折叠为图标条（状态存 localStorage，刷新保持）；
 *  顶栏默认只剩固定菜单「首页」，用户菜单按需上架 → 顶栏不再被菜单挤满。
 */

const COLLAPSE_KEY = "daybreak.sidebar.collapsed";
const EXPAND_KEY = "daybreak.sidebar.expanded";
/** v2.2.1：侧栏宽度（可拖右边缘拉伸）——持久化在 localStorage */
const WIDTH_KEY = "daybreak.sidebar.width";
const WIDTH_MIN = 180;
const WIDTH_MAX = 480;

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
  return 252;
}
function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* 隐私模式忽略 */ }
}

export function SideNav({ mobileOpen, onClose }: {
  mobileOpen?: boolean;
  onClose?: () => void;
}) {
  const menus = useMenuStore((s) => s.menus);
  const activeMenu = useMenuStore((s) => s.activeMenu);
  const activeNav = useMenuStore((s) => s.activeNav);
  const pinned = useMenuStore((s) => s.pinned);
  const navigate = useNavigate();
  const location = useLocation();
  const workflowActive = location.pathname.startsWith("/workflows");
  // 「工作流」入口回到上次停留的工作流页面（与其它菜单记忆上次导航页一致）
  const workflowTabId = useWorkflowTabs((s) => s.activeId);
  const workflowTo = workflowEntryPath(workflowTabId);
  const openSettings = useSettingsModal((s) => s.openModal);

  const [version, setVersion] = useState("");
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [expanded, setExpanded] = useState<Record<string, boolean>>(loadExpanded);
  // v2.2.1：侧栏宽度（拖右边缘拉伸）
  const [width, setWidth] = useState(loadWidth);
  const resizingRef = useRef(false);
  // 右键菜单：菜单项/导航项复用顶栏同一套动作；menuName 记录导航所属菜单
  const [ctx, setCtx] = useState<{ state: CtxState; menuName: string } | null>(null);
  // 侧栏列表空白处右键：增加菜单栏 / 导航栏 / 工具
  const [blankCtx, setBlankCtx] = useState<{ x: number; y: number } | null>(null);
  const toast = useToast();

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
  // 顶栏标题右侧展示版本号：向后端取一次 app.env.version（v 前缀统一去掉，失败静默）
  useEffect(() => {
    sendCommand("app.env", {})
      .then((r) => {
        const raw = (r as { version?: unknown }).version;
        if (typeof raw !== "string") return;
        const v = raw.replace(/^[vV]/, "").trim();
        if (v) setVersion(v);
      })
      .catch(() => {});
  }, []);
  // 展开态持久化
  useEffect(() => { save(EXPAND_KEY, JSON.stringify(expanded)); }, [expanded]);
  // 宽度持久化（折叠态不写，展开时恢复用户设定值）
  useEffect(() => { if (!collapsed) save(WIDTH_KEY, String(width)); }, [collapsed, width]);
  // 顶栏激活的菜单 → 左侧自动展开（两处状态保持一致，便于对照）
  useEffect(() => {
    if (!activeMenu) return;
    setExpanded((prev) => (prev[activeMenu] ? prev : { ...prev, [activeMenu]: true }));
  }, [activeMenu]);

  /** v2.2.1：拖右边缘改宽度。
   *  用 window 级 mousemove/mouseup 监听（而非 React onMouseMove）——
   *  指针拖出侧栏范围时事件仍能收到；mouseup 丢失时靠 blur/pointercancel 兜底拆除。 */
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

  /** 打开菜单：上架到顶栏 + 展开导航行 + 跳到首个导航（离开工作流编辑页前先确认未保存修改） */
  async function openMenu(m: MenuInfo, nav?: string) {
    if (!(await confirmLeaveWorkflow())) return;
    const st = useMenuStore.getState();
    st.pinMenu(m.name);
    const target = nav ?? st.navForMenu(m.name);
    st.openToolCanvas(m.name, target);
    setExpanded((prev) => (prev[m.name] ? prev : { ...prev, [m.name]: true }));
    navigate(`/tools/${encodeURIComponent(m.name)}/${encodeURIComponent(target)}`);
  }

  /** v2.2.3：取消独立下拉箭头——整行即为开关。
   *  首次点（收缩态）→ 展开导航 + 上架顶栏 + 跳转首个导航；
   *  再次点（展开态）→ 只收缩导航，不再跳页，方便反复开合。 */
  function onMenuClick(m: MenuInfo) {
    if (expanded[m.name]) {
      setExpanded((prev) => ({ ...prev, [m.name]: false }));
      return;
    }
    void openMenu(m);
  }

  const allExpanded = visible.length > 0 && visible.every((m) => expanded[m.name]);

  return (
    <aside
      className={
        "side-nav"
        + (mobileOpen ? " side-nav--mobile-open" : "")
      }
      data-collapsed={collapsed ? "1" : "0"}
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
        {collapsed ? (
          /* v2.2.6：收缩态保留「晓」字作品牌标识；点击等同于展开按钮 */
          <button
            className="side-nav__brand-mark"
            title="展开导航栏"
            onClick={() => setCollapsed(false)}
          >
            晓
          </button>
        ) : (
          <span className="side-nav__title" title="破晓工作台">
            <span className="side-nav__brand">破晓工作台</span>
            {version ? <span className="side-nav__ver">v{version}</span> : null}
          </span>
        )}
        <div className="side-nav__head-actions">
          {collapsed ? null : (
            <button
              className="side-nav__icon-btn"
              title={allExpanded ? "全部收缩" : "全部展开"}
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
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
          </button>
        </div>
      </div>

      {/* 顶部搜索行：高度与右侧导航行（32px）齐平，下方实线分隔（折叠态隐藏） */}
      {collapsed ? null : (
        <div className="side-nav__search">
          <Search size={13} className="side-nav__search-icon" aria-hidden />
          <input
            className="side-nav__search-input"
            value={query}
            placeholder="搜索菜单 / 导航"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { setQuery(""); e.currentTarget.blur(); return; }
              if (e.key === "Enter" && searchResults.length > 0) {
                const r = searchResults[0];
                void openMenu(r.menu, r.nav);
                setQuery("");
              }
            }}
          />
          {query ? (
            <button className="side-nav__search-clear" title="清空搜索" onClick={() => setQuery("")}>
              <X size={12} />
            </button>
          ) : null}
        </div>
      )}

      <div
        className="side-nav__list"
        onContextMenu={(e) => {
          // 只响应列表空白处（菜单/导航行已有自己的右键菜单）
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          setBlankCtx({ x: e.clientX, y: e.clientY });
        }}
      >
        {/* 固定入口「工作流」：独立路由 /workflows（不写 config.json、不参与菜单排序） */}
        <div className="side-nav__menu">
          <div className="side-nav__row">
            <button
              className={"side-nav__menu-btn" + (workflowActive ? " is-active" : "")}
              title="工作流画布（节点编排）"
              onClick={() => {
                if (location.pathname === workflowTo) return; // 已在该工作流页：不重复跳转/打扰
                void (async () => {
                  if (await confirmLeaveWorkflow()) navigate(workflowTo);
                })();
              }}
            >
              <GitBranch size={14} className="side-nav__folder" />
              {collapsed ? null : <span className="side-nav__name">工作流</span>}
            </button>
          </div>
        </div>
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
                  <span className="side-nav__dot" style={{ background: r.menu.menu_color || "#2980b9" }} />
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
            const isPinned = pinned.includes(m.name);
            return (
              <div className={"side-nav__menu" + (isActive ? " is-active" : "")} key={m.name}>
                <div className="side-nav__row">
                  <button
                    className={"side-nav__menu-btn" + (isActive ? " is-active" : "")}
                    title={
                      collapsed
                        ? `${m.name}（${m.tool_count} 个工具）`
                        : `${m.name}\n点击：${isOpen ? "收缩" : "展开"}导航${isOpen ? "" : "并上架到顶栏"}\n导航：${m.navigation_bar_name.join(" / ") || "无"}`
                    }
                    onClick={() => onMenuClick(m)}
                    onContextMenu={(e) => openCtx(e, { kind: "menu", name: m.name }, m.name)}
                  >
                    {isOpen && !collapsed ? <FolderOpen size={14} className="side-nav__folder" /> : <Folder size={14} className="side-nav__folder" />}
                    <span className="side-nav__dot" style={{ background: m.menu_color || "#2980b9" }} />
                    {collapsed ? null : (
                      <>
                        <span className="side-nav__name">{m.name}</span>
                        {isPinned ? <Pin size={11} className="side-nav__pin" aria-label="已在顶栏" /> : null}
                        <span className="side-nav__count" title={`${m.navigation_bar_name.length} 个导航 · ${m.tool_count} 个工具`}>
                          {m.tool_count}
                        </span>
                      </>
                    )}
                  </button>
                </div>

                {/* 导航栏列表：像文件夹那样逐层展开（折叠整栏时一并隐藏） */}
                {!collapsed && isOpen ? (
                  <div className="side-nav__navs">
                    {m.navigation_bar_name.length === 0 ? (
                      <div className="side-nav__nav-empty">暂无导航栏</div>
                    ) : (
                      m.navigation_bar_name.map((n) => (
                        <button
                          key={n}
                          className={"side-nav__nav" + (isActive && activeNav === n ? " is-active" : "")}
                          title={`打开「${m.name} / ${n}」`}
                          onClick={() => openMenu(m, n)}
                          onContextMenu={(e) => openCtx(e, { kind: "nav", name: n }, m.name)}
                        >
                          <span className="side-nav__nav-bar" />
                          {n}
                        </button>
                      ))
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <div className="side-nav__foot">
        <button
          className="side-nav__foot-btn"
          title="打开工作台设置"
          onClick={() => openSettings()}
        >
          {collapsed ? <Wrench size={14} /> : <><Wrench size={13} /> 管理菜单</>}
        </button>
      </div>

      {/* v2.2.1：右边缘拖拽手柄 —— 左右拉伸侧栏宽度（180~480px，持久化）。
          折叠态不显示（此时宽度固定 52px）。 */}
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
