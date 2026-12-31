import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useLocation } from "react-router";
import { Pencil, Plus, Trash2, Eye, PanelLeft, Star, FolderOpen, Info, Copy, X, RefreshCw } from "lucide-react";
import { useMenuStore } from "../features/menu/store";
import { sendCommand } from "../services/ws";
import { useToastStore } from "./toast";
import { useSettingsModal } from "../store/settingsModal";
import { promptOpen } from "./PromptDialog";
import { confirmOpen } from "./ConfirmDialog";
import { useDetachStore } from "../features/floating/detachStore";
import { useDetachDrag } from "../features/floating/useDetachDrag";
import { detachToFloat, closeFloat } from "../features/floating/floatClient";
import { useBrowserStore, BROWSER_HOME_ID, type BrowserTab } from "../features/browser/store";
import { confirmLeaveWorkflow } from "../features/workflow/store";

/** 右键菜单目标：动态菜单栏 或 导航栏按钮 或 标签（工作流/Agent 标签） */
export interface CtxTarget {
  kind: "menu" | "nav" | "tab";
  /** menu=菜单栏名；nav=导航栏名（所属菜单取 activeMenu）；tab=标签 id */
  name: string;
}
export interface CtxState {
  x: number;
  y: number;
  target: CtxTarget;
}

export interface CtxItem {
  label: string;
  /** sep=true 时渲染为分隔线（label/icon 被忽略） */
  sep?: boolean;
  icon?: "pencil" | "plus" | "trash" | "eye" | "panel-left" | "star" | "folder" | "info" | "copy" | "refresh";
  danger?: boolean;
  /** disabled=true 时渲染为不可点击项（如「工作流」固定入口的关闭项） */
  disabled?: boolean;
  /** 分隔线（sep=true）无动作；普通项必填 */
  run?: () => void | Promise<void>;
}

/** 轻量自绘右键菜单：遮罩点击 / Esc 关闭，视口边缘自动收拢（固定菜单栏也复用） */
export function CtxMenu({ state, items, onClose }: { state: CtxState; items: CtxItem[]; onClose: () => void }) {
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // 打开后焦点进入首个菜单项，↑↓/Home/End 可在项间移动
  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, []);
  function onMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const nodes = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (!nodes.length) return;
    const index = nodes.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      nodes[(index + 1) % nodes.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      nodes[(index - 1 + nodes.length) % nodes.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      nodes[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      nodes[nodes.length - 1]?.focus();
    }
  }
  const W = 176;
  // 分隔线行高更矮（13px），普通项 34px——视口收拢计算按内容实际高度
  const H = items.reduce((h, it) => h + (it.sep ? 13 : 34), 0) + 12;
  const left = Math.max(4, Math.min(state.x, window.innerWidth - W - 8));
  const top = Math.max(4, Math.min(state.y, window.innerHeight - H - 8));
  return (
    <>
      <div className="ctx-backdrop" onMouseDown={onClose} />
      <div
        ref={menuRef}
        className="ctx-menu"
        style={{ left, top }}
        role="menu"
        aria-label="操作菜单"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onMenuKeyDown}
      >
        {items.map((it, i) =>
          it.sep ? (
            <div key={`sep-${i}`} className="ctx-menu__sep" role="separator" />
          ) : (
            <button
              key={it.label}
              role="menuitem"
              disabled={it.disabled}
              className={"ctx-menu__item" + (it.danger ? " danger" : "") + (it.disabled ? " is-disabled" : "")}
              onClick={() => {
                if (!it.run) return;
                void Promise.resolve(it.run()).finally(onClose);
              }}
            >
              {it.icon === "pencil" ? <Pencil size={13} /> : it.icon === "plus" ? <Plus size={13} /> : it.icon === "trash" ? <Trash2 size={13} /> : it.icon === "eye" ? <Eye size={13} /> : it.icon === "panel-left" ? <PanelLeft size={13} /> : it.icon === "star" ? <Star size={13} /> : it.icon === "folder" ? <FolderOpen size={13} /> : it.icon === "info" ? <Info size={13} /> : it.icon === "copy" ? <Copy size={13} /> : it.icon === "refresh" ? <RefreshCw size={13} /> : null}
              {it.label}
            </button>
          )
        )}
      </div>
    </>
  );
}

/** 生成「重命名 + 添加菜单栏 + 删除」三项（菜单 / 导航共用；重命名走全局 PromptDialog，
 *  添加菜单栏 → 工作台设置「菜单栏管理」页；错误走全局 toast，menu.changed 自动刷新列表；
 * 子窗口导航行也复用，navigate 传主路由 —— 仅当主视图正停在该导航时路由跟随改名） */
export function ctxItemsFor(target: CtxTarget, opts: { menuName: string; navigate: (p: string) => void; omitUnpin?: boolean }): CtxItem[] {
  // 非组件上下文：直接读 toast store（useToast 是 hook，不能在此调用）
  const toast = {
    ok: (t: string) => useToastStore.getState().push("ok", t),
    err: (t: string) => useToastStore.getState().push("err", t),
  };
  const err = (e: unknown) => toast.err(`操作失败：${e instanceof Error ? e.message : String(e)}`);
  if (target.kind === "menu") {
    const m = target.name;
    return [
      {
        label: "重命名", icon: "pencil",
        run: async () => {
          const nn = await promptOpen(`重命名菜单栏「${m}」`, m);
          if (nn === null) return;
          const name = nn;
          try {
            await sendCommand("menu.rename", { name: m, new_name: name });
            // 若正在该菜单下 → 顶栏/路由同步跟到改名后（store 由 menu.changed 自动刷新）
            const st = useMenuStore.getState();
            if (st.activeMenu === m) {
              if (!(await confirmLeaveWorkflow())) return;
              st.openToolCanvas(name, st.activeNav);
              opts.navigate(`/tools/${encodeURIComponent(name)}/${encodeURIComponent(st.activeNav)}`);
            }
            toast.ok(`菜单栏已重命名为「${name}」`);
          } catch (e) { err(e); }
        },
      },
      ...(opts.omitUnpin ? [] : [{
        label: "移到左侧栏", icon: "panel-left" as const,
        run: async () => {
          // v2.2.0：顶栏「已上架」菜单移回左侧导航栏（顶栏只留首页 / 需要的菜单）。
          // 若正停在该菜单的工具画布 → 一并回首页（该菜单已离开顶栏工作区，
          // 留着画布却无导航行可切换会让人以为导航丢了）
          const st = useMenuStore.getState();
          const wasActive = st.activeMenu === m;
          // 回首页 = 离开工作流编辑页：先确认未保存修改
          if (wasActive && !(await confirmLeaveWorkflow())) return;
          st.unpinMenu(m);
          if (wasActive) opts.navigate("/");
          toast.ok(`菜单栏「${m}」已移回左侧导航栏`);
        },
      }]),
      {
        label: "添加菜单栏", icon: "plus",
        run: () => {
          // 打开工作台设置并定位到「菜单栏管理」页（新增菜单栏行常显）
          useSettingsModal.getState().openModal({ tab: "menus" });
        },
      },
      {
        label: "删除菜单栏", icon: "trash", danger: true,
        run: async () => {
          const ok = await confirmOpen({
            title: `删除菜单栏「${m}」？`,
            message: "其下全部工具将从配置中移除（磁盘文件不删）。此操作不可恢复。",
            danger: true,
            confirmText: "确认删除",
          });
          if (!ok) return;
          try {
            await sendCommand("menu.remove", { name: m });
            toast.ok(`菜单栏「${m}」已删除`);
          } catch (e) { err(e); }
        },
      },
    ];
  }
  const n = target.name;
  const menuName = opts.menuName;
  return [
    {
      label: "重命名", icon: "pencil",
      run: async () => {
        const nn = await promptOpen(`重命名导航栏「${n}」（菜单「${menuName}」）`, n);
        if (nn === null) return;
        const name = nn;
        try {
          await sendCommand("menu.rename_nav", { menu: menuName, nav: n, new_name: name });
          // 若路由正停在该导航 → 跟到改名后的导航（页面名同步）
          const st = useMenuStore.getState();
          if (st.activeMenu === menuName && st.activeNav === n) {
            if (!(await confirmLeaveWorkflow())) return;
            st.openToolCanvas(menuName, name);
            opts.navigate(`/tools/${encodeURIComponent(menuName)}/${encodeURIComponent(name)}`);
          }
          toast.ok(`导航栏已重命名为「${name}」`);
        } catch (e) { err(e); }
      },
    },
    {
      label: "添加导航栏", icon: "plus",
      run: async () => {
        const nn = await promptOpen(`在菜单栏「${menuName}」下添加导航栏`, "");
        if (nn === null) return;
        const name = nn.trim();
        if (!name) return;
        try {
          await sendCommand("menu.add_nav", { menu: menuName, nav: name });
          toast.ok(`导航栏「${name}」已添加`);
        } catch (e) { err(e); }
      },
    },
    {
      label: "删除导航栏", icon: "trash", danger: true,
      run: async () => {
        const ok = await confirmOpen({
          title: `删除导航栏「${n}」？`,
          message: "该导航栏下的工具将一并删除，此操作不可恢复。",
          danger: true,
          confirmText: "确认删除",
        });
        if (!ok) return;
        try {
          const r = await sendCommand("menu.remove_nav", { menu: menuName, nav: n });
          const removed = Number((r as { removed_tools?: number }).removed_tools ?? 0);
          toast.ok(removed ? `导航栏「${n}」已删除（连同 ${removed} 个工具）` : `导航栏「${n}」已删除`);
        } catch (e) { err(e); }
      },
    },
  ];
}

/**
 * 顶栏动态菜单（数据驱动，1:1 旧版 app.py 菜单栏 + reload_canvas）：
 *  - menus 来自 config/config.json（bridge menu.list，menu.changed 自动刷新）
 *  - 每个用户菜单是一个**可点击 + 可拖拽**按钮（useDetachDrag，pointer 事件）：
 *      点击展开 → 导航行显示为菜单栏正下方常驻第二行，并路由跳该菜单首导航；
 *      再点收起 → 只隐藏导航行，不跳路由；
 *      栏内拖动其它菜单上松手 → 在用户菜单间重排（menu.reorder 持久化 config.json）；
 *      **拖出顶栏区域松手 → 脱离为可移动子窗口**（浮层，纯 UI 状态，刷新收回）。
 *  - 固定的系统菜单（首页/AI对话/…）是 AppShell 里的独立按钮（同样可脱离），不在此组件内；
 *    此处**所有**动态菜单都可拖。
 *  - 菜单为空时整体隐藏（不占位）
 */
export function DynamicMenuNav({ barRef }: { barRef?: React.RefObject<HTMLElement | null> }) {
  const menus = useMenuStore((s) => s.menus);
  const activeMenu = useMenuStore((s) => s.activeMenu);
  const pinned = useMenuStore((s) => s.pinned);
  const navigate = useNavigate();
  const [ctx, setCtx] = useState<CtxState | null>(null);

  // v2.2.0：顶栏只渲染「已上架」的菜单（默认空 → 顶栏仅剩固定菜单「首页」），
  // 全部用户菜单在左侧导航栏；点左侧菜单/导航 → 该菜单上架到顶栏并展开其导航行。
  const visibleMenus = menus.filter((m) => pinned.includes(m.name));

  if (visibleMenus.length === 0) return null;

  function clickMenu(m: { name: string; navigation_bar_name: string[] }) {
    const st = useMenuStore.getState();
    if (st.activeMenu === m.name) {
      st.toggleMenu(m.name); // 已激活再点 → 收起导航行（不跳路由）
      return;
    }
    const nav = st.navForMenu(m.name);
    void (async () => {
      // 从工作流编辑页离开前先确认未保存修改
      if (!(await confirmLeaveWorkflow())) return;
      st.openToolCanvas(m.name, nav);
      navigate(`/tools/${encodeURIComponent(m.name)}/${encodeURIComponent(nav)}`);
    })();
  }

  /** 栏内拖放重排：moveFrom→moveTo（与导航栏 onDrop 同款插缝算法：
   *  移除后按目标「原始下标」插入 → 右拖落目标之后、左拖落目标之前，
   *  拖到第一个按钮上即可排到最前；重排序列含隐藏项，后端要求全量排列） */
  function reorderMenus(moveFrom: string, moveTo: string) {
    const allNames = menus.map((m) => m.name);
    const fromFull = allNames.indexOf(moveFrom);
    const toFull = allNames.indexOf(moveTo);
    if (fromFull < 0 || toFull < 0 || fromFull === toFull) return;
    const moved = allNames.splice(fromFull, 1)[0];
    allNames.splice(toFull, 0, moved);
    void useMenuStore.getState().reorderMenus(allNames);
  }

  return (
    <div className="dynamic-menus">
      <span className="dynamic-menus__sep" />
      {visibleMenus.map((m) => (
        <DynamicMenuButton
          key={m.name}
          m={m}
          active={activeMenu === m.name}
          barRef={barRef}
          onClick={clickMenu}
          onInBarDrop={(t) => reorderMenus(m.name, t)}
          onCtx={(x, y) => setCtx({ x, y, target: { kind: "menu", name: m.name } })}
        />
      ))}
      <span className="dynamic-menus__sep" />
      {ctx ? (
        <CtxMenu state={ctx} items={ctxItemsFor(ctx.target, { menuName: activeMenu, navigate })} onClose={() => setCtx(null)} />
      ) : null}
    </div>
  );
}

/** 单个用户菜单按钮：点击展开/收起 + 右键 重命名/删除 + 拖拽（栏内重排 / 拖出脱离为子窗口）
 *
 *  v2.2.2：悬停时右侧浮现「×」按钮 —— 点击即把该菜单**移回左侧导航栏**
 *  （等价于右键菜单里的「移到左侧栏」，此处给出更直观的入口）。
 *  × 按钮是独立元素（不嵌在菜单按钮内），避免与按钮自身的
 *  pointerdown 拖拽手势（脱离为子窗口）互相干扰。 */
function DynamicMenuButton({ m, active, barRef, onClick, onInBarDrop, onCtx }: {
  m: { name: string; menu_color?: string; navigation_bar_name: string[] };
  active: boolean;
  barRef?: React.RefObject<HTMLElement | null>;
  onClick: (m: { name: string; navigation_bar_name: string[] }) => void;
  onInBarDrop: (targetName: string) => void;
  onCtx: (x: number, y: number) => void;
}) {
  const { startDrag, suppressClick, ghost, hoverMe } = useDetachDrag({
    name: m.name,
    key: m.name,
    label: m.name,
    color: m.menu_color,
    reorderable: true,
    onInBarDrop,
    barRef: barRef ?? ({ current: null } as React.RefObject<HTMLElement | null>),
    // v2.3.2：拖出顶栏 → 独立原生窗口（不可用时 floatClient 自动回退 HTML 浮层）
    detach: (x, y) => {
      const nav = m.navigation_bar_name[0] ?? "首页";
      void detachToFloat({ key: m.name, label: m.name, kind: "menu", menu: m.name, nav, x, y });
    },
  });
  const detached = useDetachStore((s) => m.name in s.detached);
  const navigate = useNavigate();

  /** ×：把该菜单从顶栏收回左侧栏（与右键「移到左侧栏」同语义） */
  async function moveBackToSide() {
    const st = useMenuStore.getState();
    const wasActive = st.activeMenu === m.name;
    // 回首页 = 离开工作流编辑页：先确认未保存修改
    if (wasActive && !(await confirmLeaveWorkflow())) return;
    st.unpinMenu(m.name);
    // 该菜单若正是当前展开的 → 顶栏已无它，导航行随之收起 → 路由回首页
    if (wasActive) navigate("/");
    useToastStore.getState().push("ok", `菜单栏「${m.name}」已移回左侧导航栏`);
  }

  return (
    <>
      <span className="dynamic-menu__wrap" data-detach-btn={m.name}>
        <button
          className={
            "dynamic-menu__btn" +
            (active ? " active" : "") +
            (detached ? " dynamic-menu__btn--detached" : "") +
            (hoverMe ? " dynamic-menu__btn--drop-target" : "")
          }
          data-detach-btn={m.name}
          onPointerDown={startDrag}
          onClick={(e) => {
            if (suppressClick()) { e.preventDefault(); return; }
            if (detached) { e.preventDefault(); closeFloat(m.name); return; }
            onClick(m);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            onCtx(e.clientX, e.clientY);
          }}
          title={
            detached
              ? `「${m.name}」已脱离为子窗口，点击收回菜单栏`
              : `点击${active ? "收起" : "显示"}「${m.name}」；拖动到其它菜单上重排；拖出顶栏脱离为子窗口；右键 重命名/删除`
          }
        >
          <span className="dynamic-menu__dot" style={{ background: m.menu_color || "#2980b9" }} />
          {m.name}
          {detached ? <span className="nav-link__detached-tag">已脱离</span> : null}
        </button>
        {/* v2.2.2：悬停时右侧浮现 × —— 收回左侧栏。
            「已脱离」态下按钮内有角标、右侧无余量，× 不显示（此时点击是收回子窗口）。 */}
        {detached ? null : (
          <button
            className="dynamic-menu__close"
            title="移回左侧导航栏"
            aria-label={`将 ${m.name} 移回左侧导航栏`}
            onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
            onClick={(e) => { e.stopPropagation(); void moveBackToSide(); }}
          >
            <X size={12} />
          </button>
        )}
      </span>
      {ghost}
    </>
  );
}

/**
 * 导航栏行（菜单栏正下方，常驻第二行，1:1 旧版 create_Navigation_Bar 位置）：
 *  - 显示当前 activeMenu 的 navigation_bar_name 按钮组，**可拖拽排序**（menu.reorder_nav）
 *  - 点导航 → 该导航的工具画布页；当前导航高亮
 *  - 没有激活菜单时整行隐藏（SSH 主机下拉框在终端管理页工具栏内）
 */
export function NavBarRow() {
  const menus = useMenuStore((s) => s.menus);
  const activeMenu = useMenuStore((s) => s.activeMenu);
  const navigate = useNavigate();
  const loc = useLocation();
  const rowRef = useRef<HTMLDivElement>(null);
  const [ctx, setCtx] = useState<CtxState | null>(null);
  // 导航行空白处右键：只提供「添加导航栏」（当前菜单下）
  const [blankCtx, setBlankCtx] = useState<{ x: number; y: number } | null>(null);

  const menu = menus.find((m) => m.name === activeMenu);
  const enabled = !!(menu && menu.navigation_bar_name.length > 0);
  // 内置浏览器路由下，导航行改为「浏览器标签行」（不受当前激活菜单约束）。
  // hook 必须无条件调用：先订阅标签列表，再统一决定滚动监听与渲染分支。
  const isBrowserRoute = loc.pathname.startsWith("/browser");
  const browserTabs = useBrowserStore((s) => s.tabs);

  if (isBrowserRoute) return <BrowserTabsRow rowRef={rowRef} tabs={browserTabs} />;
  if (!enabled) return null;

  function go(nav: string) {
    void (async () => {
      // 顶栏导航行 = 离开工作流编辑页的入口之一，跳转前先确认未保存修改
      if (!(await confirmLeaveWorkflow())) return;
      useMenuStore.getState().openToolCanvas(menu!.name, nav);
      navigate(`/tools/${encodeURIComponent(menu!.name)}/${encodeURIComponent(nav)}`);
    })();
  }

  /** 栏内拖放重排（v2.3.2：从 HTML5 DnD 改为与顶栏一致的 pointer 拖拽；
   *  targetKey = `菜单::导航`，插缝算法与旧 onDrop 完全一致） */
  function reorderNavs(moveNav: string, targetKey: string) {
    const prefix = `${menu!.name}::`;
    const targetNav = targetKey.startsWith(prefix) ? targetKey.slice(prefix.length) : targetKey;
    const bars = [...menu!.navigation_bar_name];
    const from = bars.indexOf(moveNav);
    const to = bars.indexOf(targetNav);
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = bars.splice(from, 1);
    // 「首页」固定首位：其它导航压到首页上松手 → 落到首页之后（下标钳制 ≥1）
    const insertAt = bars[0] === "首页" ? Math.max(1, to) : to;
    bars.splice(insertAt, 0, moved);
    void useMenuStore.getState().reorderNavs(menu!.name, bars);
  }

  // 在工具画布页之外的路由，当前导航不高亮
  const canvasNav = loc.pathname.startsWith("/tools/") ? decodeURIComponent(loc.pathname.split("/").pop() || "") : "";

  return (
    <div
      className="nav-bar-row"
      ref={rowRef}
      role="tablist"
      aria-label="导航栏"
      onContextMenu={(e) => {
        // 只响应导航行自身的空白区域（导航按钮有自己的右键菜单）
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        setBlankCtx({ x: e.clientX, y: e.clientY });
      }}
      onWheel={(e) => {
        // 垂直滚轮 → 横向滚动（单行溢出时）；直接挂在当前 DOM 上，避免路由切换后监听丢失
        const el = e.currentTarget;
        if (el.scrollWidth <= el.clientWidth) return;
        el.scrollLeft += e.deltaY || e.deltaX;
      }}
    >
      {menu!.navigation_bar_name.map((n) => (
        <NavButton
          key={n}
          menu={menu!.name}
          nav={n}
          active={canvasNav === n}
          barRef={rowRef}
          onGo={go}
          onReorder={(targetKey) => reorderNavs(n, targetKey)}
          onCtx={(x, y) => setCtx({ x, y, target: { kind: "nav", name: n } })}
        />
      ))}
      {ctx ? (
        <CtxMenu
          state={ctx}
          items={ctxItemsFor(ctx.target, { menuName: menu!.name, navigate })}
          onClose={() => setCtx(null)}
        />
      ) : null}
      {blankCtx ? (
        <CtxMenu
          state={{ ...blankCtx, target: { kind: "nav", name: "" } }}
          items={[{
            label: "添加导航栏", icon: "plus",
            run: async () => {
              const nn = await promptOpen(`在菜单栏「${menu!.name}」下添加导航栏`, "");
              if (nn === null) return;
              const name = nn.trim();
              if (!name) return;
              try {
                await sendCommand("menu.add_nav", { menu: menu!.name, nav: name });
                useToastStore.getState().push("ok", `导航栏「${name}」已添加`);
              } catch (e) {
                useToastStore.getState().push("err", `添加失败：${e instanceof Error ? e.message : String(e)}`);
              }
            },
          }]}
          onClose={() => setBlankCtx(null)}
        />
      ) : null}
    </div>
  );
}

/** 导航栏按钮（v2.3.2）：pointer 拖拽统一处理「栏内重排 / 拖出脱离为原生子窗口」，
 *  与顶栏菜单按钮共用 useDetachDrag；点击/右键行为保持不变。 */
function NavButton({ menu, nav, active, barRef, onGo, onReorder, onCtx }: {
  menu: string;
  nav: string;
  active: boolean;
  barRef: React.RefObject<HTMLElement | null>;
  onGo: (nav: string) => void;
  onReorder: (targetKey: string) => void;
  onCtx: (x: number, y: number) => void;
}) {
  const key = `${menu}::${nav}`;
  // 浮窗标题保留「菜单 · 导航」以区分归属；拖拽 ghost 只显示导航名（v2.3.30，避免跟手块被拉长）
  const floatLabel = `${menu} · ${nav}`;
  const detached = useDetachStore((s) => key in s.detached);
  const { startDrag, suppressClick, ghost, hoverMe } = useDetachDrag({
    name: nav,
    key,
    label: nav,
    barRef,
    reorderable: true,
    onInBarDrop: onReorder,
    detach: (x, y) => {
      void detachToFloat({ key, label: floatLabel, kind: "nav", menu, nav, x, y });
    },
  });

  return (
    <>
      <button
        className={
          "nav-bar-row__btn" +
          (active ? " active" : "") +
          (detached ? " nav-bar-row__btn--detached" : "") +
          (hoverMe ? " drop-target" : "")
        }
        data-detach-btn={key}
        draggable={false}
        role="tab"
        aria-selected={active}
        aria-label={`${menu} / ${nav}`}
        onDragStart={(e) => e.preventDefault()}
        onPointerDown={startDrag}
        onClick={(e) => {
          if (suppressClick()) { e.preventDefault(); return; }
          if (detached) { e.preventDefault(); closeFloat(key); return; }
          onGo(nav);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onCtx(e.clientX, e.clientY);
        }}
        title={
          detached
            ? `「${floatLabel}」已脱离为子窗口，点击收回导航栏`
            : "点选打开；拖动排序；拖出导航栏脱离为子窗口；右键 重命名/删除"
        }
      >
        {nav}
        {detached ? <span className="nav-link__detached-tag">已脱离</span> : null}
      </button>
      {ghost}
    </>
  );
}

/** 解析 /browser/:menu/:name（react-router 路由参数已解码，这里按段再解一次以兼容直接拼接的路径） */
function parseBrowserRoute(pathname: string): { menu: string; name: string } {
  const seg = pathname.split("/");
  if (seg[1] !== "browser") return { menu: "", name: "" };
  return {
    menu: decodeURIComponent(seg[2] ?? ""),
    name: decodeURIComponent(seg[3] ?? ""),
  };
}

/** 标签对应的路由（编码方式与 launch.ts / AppShell 顶栏入口保持一致） */
function browserTabPath(tab: BrowserTab): string {
  return `/browser/${encodeURIComponent(tab.menu)}/${encodeURIComponent(tab.name)}`;
}

/** 关闭最后一个标签返回工具画布时恢复激活菜单。
 *  AppShell 在离开 /tools 路由时会 clearActive，仅靠 navigate 回去会出现
 *  「画布还在、导航行却消失」；这里按来源路径把菜单重新上架并定位导航。 */
function restoreToolCanvasState(path: string) {
  const m = /^\/tools\/([^/]+)(?:\/([^/]+))?/.exec(path);
  if (!m) return;
  try {
    const menuName = decodeURIComponent(m[1]);
    const nav = m[2] ? decodeURIComponent(m[2]) : "首页";
    const st = useMenuStore.getState();
    if (!st.menus.some((x) => x.name === menuName)) return;
    st.pinMenu(menuName);
    st.openToolCanvas(menuName, nav);
  } catch { /* 路径解码异常则不恢复，退回首页 */ }
}

/**
 * 内置浏览器标签行（/browser/* 路由下替代普通导航行）：
 *  - 每个已打开标签一个按钮，当前路由对应标签高亮（按 menu/name 比对，不依赖 store 顺序）；
 *  - 悬停时右侧浮现 × 关闭；关闭后按 closeTab 返回的 nextId 跳转，
 *    最后一个标签关闭则返回打开浏览器前的应用内路径（returnTo）。
 *  - 标签列表由 NavBarRow 订阅后传入，避免同一状态重复订阅。
 */
function BrowserTabsRow({ rowRef, tabs }: {
  rowRef: React.RefObject<HTMLDivElement | null>;
  tabs: BrowserTab[];
}) {
  const navigate = useNavigate();
  const loc = useLocation();
  const route = parseBrowserRoute(loc.pathname);
  /** 标签右键菜单（关闭/关闭左侧/关闭其他/关闭右侧/全部关闭）：记录坐标 + 目标标签 id */
  const [tabCtx, setTabCtx] = useState<CtxState | null>(null);

  function openTab(tab: BrowserTab) {
    useBrowserStore.getState().setActive(tab.id);
    navigate(browserTabPath(tab));
  }

  function closeTab(tab: BrowserTab) {
    // 首页标签固定在首位，不可关闭
    if (tab.id === BROWSER_HOME_ID) return;
    // 该标签若已拖出为独立子窗口，关闭标签时一并收起（否则会留下还在显示网页的孤儿窗口）
    closeFloat(`browser::${tab.id}`);
    // 先记住关闭前是否激活：closeTab 会改写 activeId，关闭后再判断就晚了
    const wasActive = tab.menu === route.menu && tab.name === route.name;
    const st = useBrowserStore.getState();
    const r = st.closeTab(tab.id);
    // 直接释放原生宿主：关闭最后一个标签时会同步 navigate 离开浏览器页，
    // BrowserPage 随即卸载、其卸载前 effect 来不及对已移除的 tab 发 browser.close，
    // 宿主会留在后端隐藏存活（页面继续后台运行并占用内存）。这里显式关闭，幂等。
    void sendCommand("browser.close", { tab_id: tab.id }).catch(() => {});
    // 关闭后已无非首页标签 → 返回打开浏览器前的来源页（首页标签保留）
    const remainingToolTabs = useBrowserStore.getState().tabs.filter((t) => t.id !== BROWSER_HOME_ID).length;
    if (remainingToolTabs === 0 && wasActive) {
      restoreToolCanvasState(st.returnTo);
      navigate(st.returnTo || "/");
      return;
    }
    if (!wasActive) return;
    // closeTab 已把激活态切到 nextId（后一个优先，否则前一个）→ 路由跟过去
    const next = useBrowserStore.getState().tabs.find((t) => t.id === r.nextId);
    if (next) navigate(browserTabPath(next));
  }

  /** 批量关闭（右键菜单）：逐标签释放子窗口/原生宿主后一次性关；路由兜底沿用 closeTab 规则——
   *  仅当当前路由标签在关闭集合内才跳转：非首页标签全关光 → 回来源页，否则跟到新激活标签 */
  function closeManyTabs(closingIds: string[]) {
    for (const id of closingIds) {
      closeFloat(`browser::${id}`);
      void sendCommand("browser.close", { tab_id: id }).catch(() => {});
    }
    const st = useBrowserStore.getState();
    st.closeMany(closingIds);
    const after = useBrowserStore.getState();
    // 当前路由标签（按 menu/name 比对；「关闭左侧/其他」可能连它一起关 → 必须兜底）
    const routeTab = st.tabs.find((t) => t.menu === route.menu && t.name === route.name);
    // 路由标签没被关（如「关闭右侧」且右键标签在激活标签右边）→ 当前路由仍然有效，不跳
    if (!routeTab || !closingIds.includes(routeTab.id)) return;
    const remainingToolTabs = after.tabs.filter((t) => t.id !== BROWSER_HOME_ID);
    if (remainingToolTabs.length === 0) {
      restoreToolCanvasState(after.returnTo);
      navigate(after.returnTo || "/");
      return;
    }
    // closeMany 已把激活态切到新标签 → 路由跟过去（路由标签刚被关，必然失配，必须跳）
    const next = after.tabs.find((t) => t.id === after.activeId);
    if (next) navigate(browserTabPath(next));
  }

  /** 标签右键菜单项：可关对象 = 非首页标签；各项按目标标签位置实时计算，无可关对象时置灰 */
  function browserTabCtxItems(id: string): CtxItem[] {
    const isHome = id === BROWSER_HOME_ID;
    const toolTabs = tabs.filter((t) => t.id !== BROWSER_HOME_ID);
    const idx = tabs.findIndex((t) => t.id === id);
    const leftClosable = idx > 0 ? tabs.slice(0, idx).filter((t) => t.id !== BROWSER_HOME_ID).length : 0;
    const rightClosable = idx >= 0 ? tabs.slice(idx + 1).filter((t) => t.id !== BROWSER_HOME_ID).length : 0;
    // 「关闭其他」关除目标外的全部非首页标签（目标本身是首页 → 关全部非首页标签）
    const othersClosable = isHome ? toolTabs.length : toolTabs.length - 1;
    function closingFor(action: "left" | "right" | "others" | "all"): string[] {
      if (action === "all") return toolTabs.map((t) => t.id);
      if (action === "others") {
        return tabs.filter((t) => t.id !== BROWSER_HOME_ID && t.id !== id).map((t) => t.id);
      }
      // left = 目标之前（不含目标），right = 目标之后；首页恒定在首位，跳过即可
      const lo = action === "left" ? 0 : idx + 1;
      const hi = action === "left" ? idx : tabs.length;
      return tabs.slice(lo, hi).filter((t) => t.id !== BROWSER_HOME_ID).map((t) => t.id);
    }
    return [
      { label: "关闭", icon: "trash", disabled: isHome, run: () => { const t = tabs.find((x) => x.id === id); if (t) closeTab(t); } },
      { label: "", sep: true },
      { label: "关闭左侧", icon: "panel-left", disabled: leftClosable === 0, run: () => { const c = closingFor("left"); if (c.length) closeManyTabs(c); } },
      { label: "关闭其他", icon: "trash", disabled: othersClosable === 0, run: () => { const c = closingFor("others"); if (c.length) closeManyTabs(c); } },
      { label: "关闭右侧", icon: "panel-left", disabled: rightClosable === 0, run: () => { const c = closingFor("right"); if (c.length) closeManyTabs(c); } },
      { label: "全部关闭", icon: "trash", disabled: toolTabs.length === 0, run: () => { const c = closingFor("all"); if (c.length) closeManyTabs(c); } },
    ];
  }

  return (
    <div
      className="nav-bar-row"
      ref={rowRef}
      onWheel={(e) => {
        const el = e.currentTarget;
        if (el.scrollWidth <= el.clientWidth) return;
        el.scrollLeft += e.deltaY || e.deltaX;
      }}
    >
      {tabs.map((tab) => {
        const active = tab.menu === route.menu && tab.name === route.name;
        return (
          <BrowserTabButton
            key={tab.id}
            tab={tab}
            active={active}
            pinned={tab.id === BROWSER_HOME_ID}
            barRef={rowRef}
            onOpen={() => openTab(tab)}
            onClose={() => closeTab(tab)}
            onCtx={(x, y) => setTabCtx({ x, y, target: { kind: "tab", name: tab.id } })}
          />
        );
      })}
      {tabCtx ? createPortal(
        <CtxMenu
          state={tabCtx}
          items={browserTabCtxItems(tabCtx.target.name)}
          onClose={() => setTabCtx(null)}
        />,
        document.body,
      ) : null}
    </div>
  );
}

/** 浏览器标签（v2.3.2）：点击切换；拖出标签栏 → 独立子窗口（窗口内嵌原生 WebView2 显示该网页）。
 *  pinned：固定在首位的首页标签 —— 不可拖动脱离、不可关闭（右键菜单项置灰）。
 *  onCtx：标签右键 → 「关闭/关闭左侧/关闭其他/关闭右侧/全部关闭」批量菜单 */
function BrowserTabButton({ tab, active, pinned, barRef, onOpen, onClose, onCtx }: {
  tab: BrowserTab;
  active: boolean;
  pinned?: boolean;
  barRef: React.RefObject<HTMLElement | null>;
  onOpen: () => void;
  onClose: () => void;
  onCtx: (x: number, y: number) => void;
}) {
  const key = `browser::${tab.id}`;
  // Hook 必须无条件调用；pinned 标签恒为非脱离态
  const detachedStored = useDetachStore((s) => key in s.detached);
  const detached = !pinned && detachedStored;
  const { startDrag, suppressClick, ghost, hoverMe } = useDetachDrag({
    name: tab.name,
    key,
    label: tab.name,
    barRef,
    reorderable: false,
    detach: (x, y) => {
      void detachToFloat({
        key,
        label: tab.name,
        kind: "browser",
        menu: tab.menu,
        nav: tab.name,
        url: tab.url,
        x,
        y,
      });
    },
  });

  return (
    <span
      className={
        "browser-tab" +
        (active ? " is-active" : "") +
        (detached ? " browser-tab--detached" : "") +
        (pinned ? " browser-tab--pinned" : "")
      }
      onContextMenu={(e) => {
        // 标签右键（pinned 也允许弹菜单，仅菜单项置灰）
        e.preventDefault();
        onCtx(e.clientX, e.clientY);
      }}
    >
      <button
        className={"nav-bar-row__btn" + (active ? " active" : "") + (hoverMe ? " drop-target" : "")}
        data-detach-btn={pinned ? undefined : key}
        title={
          pinned
            ? "浏览器首页（https://cn.bing.com/）"
            : detached
              ? `${tab.url}\n已脱离为子窗口（点击仅切换到该标签页，子窗口保持不变；关闭子窗口或点页面内「还原」才会收回）`
              : `${tab.url}\n拖动可脱离为子窗口`
        }
        onPointerDown={pinned ? undefined : startDrag}
        onClick={(e) => {
          if (suppressClick()) { e.preventDefault(); return; }
          // v2.3.27：已脱离的标签点击只切到该标签页（主窗口显示「已脱离」占位），
          // 不收回子窗口——收回只能由关闭子窗口或页面内「点击还原」触发
          onOpen();
        }}
      >
        {tab.name}
        {detached ? <span className="nav-link__detached-tag">已脱离</span> : null}
      </button>
      {/* 首页标签不可关闭：不渲染 × 与 ghost */}
      {pinned ? null : (
        <>
          <button
            className="browser-tab__close"
            title="关闭标签"
            aria-label={`关闭标签 ${tab.name}`}
            onClick={onClose}
          >
            <X size={11} />
          </button>
          {ghost}
        </>
      )}
    </span>
  );
}
