import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { Package, Plus, RefreshCw, Star, X } from "lucide-react";
import { sendCommand, subscribeEvent } from "../services/ws";
import { useMenuStore } from "../features/menu/store";
import { launchTool } from "../features/browser/launch";
import { useToast } from "../components/toast";
import { useSettingsModal } from "../store/settingsModal";
import { CtxMenu, type CtxItem, type CtxState } from "../components/DynamicMenuNav";
import { ToolIcon } from "../components/ToolIcon";
import { promptOpen } from "../components/PromptDialog";
import { Badge, Button, EmptyState, PageHeader, SearchInput, Skeleton, Spinner } from "../ui";
import "./ToolCanvas.css";

interface ToolItem {
  工具名称: string;
  工具路径: string;
  工具使用: string;
  启动方式: string;
  工具命令: string;
  /** v2.3.13：备注（工具卡名称下方展示，缺省「无备注」） */
  备注?: string;
  /** 工具级图标文件名（空 = 默认箱子图标） */
  图标?: string;
  active: boolean;
  index: number;
}

/** 启动方式候选项（与 bridge menu_service.RUN_TYPES 一致；前端只做展示/选择） */
const RUN_TYPE_OPTIONS = ["直接打开", "命令行打开", "文件夹打开", "链接打开", "下载链接"] as const;

/**
 * 工具画布页（/tools/:menu/:nav）—— Web 端 1:1 复刻旧版 canvas 工具按钮区。
 *  - 数据源：bridge tool.grid（按 菜单 + 导航 取 config/config.json 中 菜单→导航→工具 结构）
 *  - 点击工具 → bridge tool.run（在本机执行 5 种启动方式）
 *  - v2.2.5：工具卡右键菜单（加入/移除首页 / 打开所在文件夹 / 改名·路径·运行方式·命令 / 删除 / 属性）
 *            + 卡片按住拖拽栏内排序（tool.reorder 落库）
 *  - 置灰规则：相对/绝对路径不存在 → 禁用（旧版 is_tool_path_active 语义）。
 *    注意：不再用 disabled 属性——disabled 按钮收不到 pointer/context 事件，
 *    置灰卡也要能右键编辑路径（修完路径才能用），点击由 onClick 守卫拦截。
 */
export function ToolCanvas() {
  const { menu = "", nav = "首页" } = useParams();
  const navigate = useNavigate();
  const [tools, setTools] = useState<ToolItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  /** 工具搜索（纯前端，按名称 / 备注过滤） */
  const [query, setQuery] = useState("");
  const toast = useToast();
  const openSettings = useSettingsModal((s) => s.openModal);
  const menus = useMenuStore((s) => s.menus);
  const menuInfo = menus.find((m) => m.name === menu);

  /** 首页网格里从其它导航「加入首页」的引用卡片：可点击运行，但不属于本导航数组，无法在本导航内排序 */
  const isHomePinRef = (t: ToolItem) => nav === "首页" && !!t.工具使用 && t.工具使用 !== nav;

  /** 过滤开启时禁止拖拽排序：排序下标基于原始 tools 数组，过滤后下标不再一致 */
  const filtering = query.trim() !== "";
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter(
      (t) => t.工具名称.toLowerCase().includes(q) || (t.备注 ?? "").toLowerCase().includes(q),
    );
  }, [tools, query]);

  // ---- v2.2.5：首页固定（pin）集合，key = `${menu}::${name}` ----
  const [pins, setPins] = useState<Set<string>>(new Set());
  /** 当前菜单下已加入首页的工具数（标题描述用） */
  const pinnedHere = [...pins].filter((k) => k.startsWith(`${menu}::`)).length;
  const loadPins = async () => {
    try {
      const r = await sendCommand("home.tools.get", {});
      setPins(new Set(((r.tools ?? []) as { menu: string; name: string }[]).map((p) => `${p.menu}::${p.name}`)));
    } catch { /* 首页固定列表取不到不阻塞画布 */ }
  };

  const loadGrid = async () => {
    setLoading(true);
    setErr("");
    try {
      const r = await sendCommand("tool.grid", { menu, nav });
      setTools((r.tools ?? []) as ToolItem[]);
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadGrid();
    void loadPins();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, nav]);

  // v2.2.0：菜单/工具变更（设置页增删工具、右键删除）后自动重载当前画布，
  // 避免「工具已删除但画布还挂着旧按钮」；v2.2.5：pin 列表同步刷新
  useEffect(() => {
    const un = subscribeEvent("menu.changed", () => { void loadGrid(); void loadPins(); });
    return un;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, nav]);

  async function runTool(name: string) {
    const tool = tools.find((t) => t.工具名称 === name);
    setBusy(name);
    try {
      // 统一启动入口：链接打开走内置浏览器，其余走 bridge tool.run
      const r = await launchTool(menu, name, navigate, { runType: tool?.启动方式, url: tool?.工具路径 });
      toast.ok(r.message);
      // 仅本机启动才需重载网格（下载回写后路径可能已变）；内置浏览器打开无需刷新
      if (!r.internal) await loadGrid();
    } catch (e) {
      toast.err(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy("");
    }
  }

  // ================= v2.2.5：右键菜单 =================
  const [ctx, setCtx] = useState<(CtxState & { tool: ToolItem }) | null>(null);
  // 画布空白处右键：展开「增加工具」入口
  const [blankCtx, setBlankCtx] = useState<{ x: number; y: number } | null>(null);
  const [runPick, setRunPick] = useState<ToolItem | null>(null);
  const [runSel, setRunSel] = useState<string>(RUN_TYPE_OPTIONS[0]);
  const [navPick, setNavPick] = useState<ToolItem | null>(null);
  const [navSel, setNavSel] = useState<string>("");
  const [delPick, setDelPick] = useState<ToolItem | null>(null);
  const [propsTool, setPropsTool] = useState<ToolItem | null>(null);
  // 工具属性弹窗位置偏移（按住标题栏可拖动；打开时归零）
  const [propsPos, setPropsPos] = useState({ x: 0, y: 0 });

  const errToast = (e: unknown, prefix = "操作失败") =>
    toast.err(`${prefix}：${e instanceof Error ? e.message : String(e)}`);

  function toolCtxItems(t: ToolItem): CtxItem[] {
    const noop = () => {};
    const pinned = pins.has(`${menu}::${t.工具名称}`);
    // v2.3.13：首页导航里的工具本身就在首页，不再显示「加入/移除首页」
    const pinItem: CtxItem | null = nav === "首页"
      ? null
      : pinned
        ? {
            label: "移除首页", icon: "star",
            run: async () => {
              try {
                await sendCommand("home.tools.remove", { menu, name: t.工具名称 });
                toast.ok(`已从「${menu} / 首页」移除「${t.工具名称}」`);
              } catch (e) { errToast(e); }
            },
          }
        : {
            label: "加入首页", icon: "star",
            run: async () => {
              try {
                await sendCommand("home.tools.add", { menu, name: t.工具名称 });
                toast.ok(`「${t.工具名称}」已加入「${menu} / 首页」`);
              } catch (e) { errToast(e); }
            },
          };
    return [
      ...(pinItem ? [pinItem, { label: "", sep: true, run: noop } as CtxItem] : []),
      {
        label: "打开所在文件夹", icon: "folder",
        run: async () => {
          try {
            const r = await sendCommand("tool.open_folder", { menu, name: t.工具名称 });
            toast.ok(`已打开：${String(r.folder ?? "")}`);
          } catch (e) { errToast(e); }
        },
      },
      {
        label: "复制备注", icon: "copy",
        run: async () => {
          const text = t.备注?.trim() || "无备注";
          try {
            await navigator.clipboard.writeText(text);
            toast.ok(`已复制备注：${text}`);
          } catch {
            // WebView2 下剪贴板 API 不可用时，退化为临时 textarea + execCommand
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand("copy"); } catch { /* 忽略 */ }
            document.body.removeChild(ta);
            toast.ok(`已复制备注：${text}`);
          }
        },
      },
      {
        label: "修改所属导航栏", icon: "pencil",
        run: () => {
          const navs = menuInfo?.navigation_bar_name ?? [];
          if (navs.length === 0) {
            toast.info("该菜单下暂无导航栏");
            return;
          }
          setNavSel(nav);
          setNavPick(t);
        },
      },
      { label: "", sep: true, run: noop },
      {
        label: "修改工具名称", icon: "pencil",
        run: async () => {
          const nn = await promptOpen(`修改工具名称（原：${t.工具名称}）`, t.工具名称);
          if (nn === null) return;
          try {
            await sendCommand("tool.update", { menu, name: t.工具名称, new_name: nn });
            toast.ok(`已改名为「${nn}」`);
          } catch (e) { errToast(e); }
        },
      },
      {
        label: "修改工具路径", icon: "pencil",
        run: async () => {
          const np = await promptOpen(`修改工具路径（原：${t.工具路径}）`, t.工具路径);
          if (np === null) return;
          try {
            await sendCommand("tool.update", { menu, name: t.工具名称, new_path: np });
            toast.ok("工具路径已更新");
          } catch (e) { errToast(e); }
        },
      },
      {
        label: "修改运行方式", icon: "pencil",
        run: () => { setRunSel(t.启动方式); setRunPick(t); },
      },
      {
        label: "修改启动命令", icon: "pencil",
        run: async () => {
          const nc = await promptOpen(`修改启动命令（原：${t.工具命令 || "空"}）`, t.工具命令);
          if (nc === null) return;
          try {
            await sendCommand("tool.update", { menu, name: t.工具名称, command: nc });
            toast.ok("启动命令已更新");
          } catch (e) { errToast(e); }
        },
      },
      {
        label: "修改备注", icon: "pencil",
        run: async () => {
          const cur = t.备注 && t.备注 !== "无备注" ? t.备注 : "";
          const nr = await promptOpen(`修改备注（工具：${t.工具名称}）`, cur);
          if (nr === null) return;
          try {
            await sendCommand("tool.update", { menu, name: t.工具名称, remark: nr });
            toast.ok(nr.trim() ? "备注已更新" : "备注已清空（显示为无备注）");
          } catch (e) { errToast(e); }
        },
      },
      {
        label: "修改图标", icon: "pencil",
        run: async () => {
          try {
            const r = await sendCommand("dialog.pick_file", {
              title: "选择工具图标（png/jpg/webp/gif/bmp/ico，≤2MB）",
            }, 600000);
            const p = String(r.path ?? "");
            if (!p) {
              toast.info("已取消选择（图标保持不变）");
              return;
            }
            await sendCommand("tool.update", { menu, name: t.工具名称, icon_source: p });
            toast.ok("图标已更新");
          } catch (e) { errToast(e, "设置图标失败"); }
        },
      },
      ...(t.图标 ? [{
        label: "移除图标", icon: "trash",
        run: async () => {
          try {
            await sendCommand("tool.update", { menu, name: t.工具名称, icon_source: "" });
            toast.ok("已恢复默认图标");
          } catch (e) { errToast(e, "移除图标失败"); }
        },
      } as CtxItem] : []),
      { label: "", sep: true, run: noop },
      {
        label: "删除工具", icon: "trash", danger: true,
        // 不直接删除：统一弹红色确认框（仅移除工作台配置，源文件保留）
        run: () => { setDelPick(t); },
      },
      { label: "属性", icon: "info", run: () => { setPropsPos({ x: 0, y: 0 }); setPropsTool(t); } },
    ];
  }

  async function submitRunType() {
    if (!runPick) return;
    try {
      await sendCommand("tool.update", { menu, name: runPick.工具名称, run_type: runSel });
      toast.ok(`运行方式已改为「${runSel}」`);
    } catch (e) { errToast(e); }
    setRunPick(null);
  }

  /** 修改所属导航栏：tool.update 带 use（后端把工具从原导航数组移到目标导航数组） */
  async function submitNav() {
    if (!navPick || !navSel || navSel === nav) {
      setNavPick(null);
      return;
    }
    try {
      await sendCommand("tool.update", { menu, name: navPick.工具名称, use: navSel });
      toast.ok(`「${navPick.工具名称}」已移动到「${menu} / ${navSel}」`);
      setNavPick(null);
    } catch (e) { errToast(e, "移动失败"); }
  }

  /** 确认删除：仅从 config 移除工具（menu.remove_tool），不触碰磁盘源文件 */
  async function submitDelete() {
    if (!delPick) return;
    const name = delPick.工具名称;
    try {
      await sendCommand("menu.remove_tool", { menu, name });
      toast.ok(`已删除「${name}」（仅移除工作台配置，源文件保留）`);
      setDelPick(null);
    } catch (e) { errToast(e, "删除失败"); }
  }

  // ================= v2.2.5：卡片拖拽排序 =================
  const toolsRef = useRef<ToolItem[]>([]);
  useEffect(() => { toolsRef.current = tools; }, [tools]);
  const dragState = useRef<{ idx: number; x: number; y: number; armed: boolean } | null>(null);
  const [dragIdx, setDragIdx] = useState(-1);
  const clickSuppressed = useRef(false); // 拖拽松手后吞掉随之而来的 click（否则误启动工具）

  function onDragMove(e: PointerEvent) {
    const ds = dragState.current;
    if (!ds) return;
    if (!ds.armed) {
      if (Math.abs(e.clientX - ds.x) + Math.abs(e.clientY - ds.y) < 5) return;
      ds.armed = true;
      setDragIdx(ds.idx);
      document.body.classList.add("tool-grid--dragging");
    }
    // 拖拽中的卡 pointer-events:none → elementFromPoint 命中的是其下方卡片
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const card = el?.closest?.(".tool-btn") as HTMLElement | null;
    const ti = card && card.dataset.idx !== undefined ? Number(card.dataset.idx) : -1;
    if (ti >= 0 && ti !== ds.idx && ti < toolsRef.current.length) {
      const arr = [...toolsRef.current];
      const [moved] = arr.splice(ds.idx, 1);
      arr.splice(ti, 0, moved);
      toolsRef.current = arr;
      ds.idx = ti;
      setTools(arr);
      setDragIdx(ti);
    }
  }

  function onDragUp() {
    window.removeEventListener("pointermove", onDragMove);
    document.body.classList.remove("tool-grid--dragging");
    const ds = dragState.current;
    dragState.current = null;
    setDragIdx(-1);
    if (ds?.armed) {
      clickSuppressed.current = true;
      setTimeout(() => { clickSuppressed.current = false; }, 150);
      void sendCommand("tool.reorder", { menu, nav, order: toolsRef.current.map((t) => t.工具名称) })
        .then(() => toast.ok("排序已保存"))
        .catch((e) => { errToast(e, "保存排序失败"); void loadGrid(); });
    }
  }

  function onCardPointerDown(e: React.PointerEvent, idx: number) {
    if (e.button !== 0 || busy !== "" || filtering) return;
    // 首页里从其它导航「加入首页」的卡片是引用，不属于本导航数组，无法在本导航内排序
    const item = toolsRef.current[idx];
    if (item && isHomePinRef(item)) return;
    dragState.current = { idx, x: e.clientX, y: e.clientY, armed: false };
    window.addEventListener("pointermove", onDragMove);
    window.addEventListener("pointerup", onDragUp, { once: true });
  }

  /** 工具属性弹窗拖拽：按住标题栏移动（点击关闭按钮除外） */
  function startPropsDrag(e: React.PointerEvent) {
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const ox = propsPos.x;
    const oy = propsPos.y;
    const sx = e.clientX;
    const sy = e.clientY;
    const move = (ev: PointerEvent) => {
      setPropsPos({ x: ox + (ev.clientX - sx), y: oy + (ev.clientY - sy) });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  }

  return (
    <div
      className="tool-canvas"
      onContextMenu={(e) => {
        // 卡片与按钮各有自己的右键/点击行为，只有画布空白处才弹「增加工具」
        const t = e.target as HTMLElement;
        if (t.closest(".tool-btn") || t.closest("button") || t.closest(".ctx-menu")) return;
        e.preventDefault();
        setBlankCtx({ x: e.clientX, y: e.clientY });
      }}
    >
      <PageHeader
        breadcrumb={[
          { label: "工作台", onClick: () => navigate("/") },
          { label: menu || "（菜单不存在）" },
        ]}
        icon={<span className="tool-canvas__menu-dot" style={{ background: menuInfo?.menu_color || "#0f6cbd" }} />}
        title={nav}
        description={
          <>
            共 {tools.length} 个工具
            {pinnedHere ? ` · ${pinnedHere} 个已加入首页` : ""}
            {menu ? ` · 菜单「${menu}」` : ""}
          </>
        }
        /* 搜索框放进 PageHeader 的 center 槽（与 Agent / 工作流列表页同款：标题右侧、动作按钮左侧、靠右对齐），
           去掉下方独立的 Toolbar 搜索行，省一行高度 */
        center={
          <>
            <SearchInput
              value={query}
              onValueChange={setQuery}
              placeholder="搜索工具名称或备注"
              aria-label="搜索工具"
            />
            {filtering ? (
              <span className="tool-canvas__count">{filtered.length} / {tools.length} 个工具</span>
            ) : null}
          </>
        }
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw size={14} className={loading ? "spin" : ""} />}
              disabled={loading}
              onClick={() => void loadGrid()}
            >
              刷新
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<Plus size={14} />}
              onClick={() => openSettings({ tab: "tools", menu, nav })}
            >
              添加工具
            </Button>
          </>
        }
      />

      {loading ? (
        <div className="tool-canvas__skeleton">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} height={92} className="tool-canvas__skeleton-card" />
          ))}
        </div>
      ) : err ? (
        <EmptyState
          icon={<Package size={20} />}
          title={String(err).includes("MENU_NOT_FOUND") ? "该菜单不存在" : "工具加载失败"}
          description={
            String(err).includes("MENU_NOT_FOUND")
              ? "该菜单可能已被删除，请到「工作台设置 → 菜单管理」确认。"
              : String(err)
          }
          action={
            <Button size="sm" variant="secondary" onClick={() => void loadGrid()}>
              重试
            </Button>
          }
        />
      ) : tools.length === 0 ? (
        <EmptyState
          icon={<Package size={20} />}
          title="暂无工具"
          description={`「${menu} / ${nav}」下还没有工具，添加后可在此一键启动。`}
          action={
            <Button
              size="sm"
              variant="primary"
              icon={<Plus size={14} />}
              onClick={() => openSettings({ tab: "tools", menu, nav })}
            >
              添加工具
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Package size={20} />}
          title="没有匹配的工具"
          description={`未找到包含「${query.trim()}」的工具名称或备注。`}
          action={
            <Button size="sm" variant="secondary" onClick={() => setQuery("")}>
              清空搜索
            </Button>
          }
        />
      ) : (
        <div className={"tool-grid" + (dragIdx >= 0 ? " is-dragging" : "")}>
          {filtered.map((t, i) => (
            <button
              key={t.工具名称}
              data-idx={i}
              className={
                "tool-btn" +
                (t.active ? "" : " tool-btn--disabled") +
                ((t.启动方式 === "下载链接" || t.启动方式 === "链接打开") ? " tool-btn--link" : "") +
                (isHomePinRef(t) ? " tool-btn--pin-ref" : "") +
                (i === dragIdx ? " tool-btn--dragging" : "")
              }
              title={`${t.启动方式} · ${t.工具路径}${pins.has(`${menu}::${t.工具名称}`) ? "\n★ 已加入首页" : ""}${t.工具使用 ? "\n用途：" + t.工具使用 : ""}${!t.active ? "\n（路径不存在，已置灰）" : ""}\n${filtering ? "搜索中不可排序，清空搜索后可拖动排序" : isHomePinRef(t) ? `来自「${t.工具使用}」，请到该导航内排序` : "按住拖动可排序"}；右键更多操作`}
              onClick={() => {
                if (clickSuppressed.current) return; // 拖拽松手后的那次 click
                if (!t.active || busy !== "") return;
                void runTool(t.工具名称);
              }}
              onPointerDown={(e) => onCardPointerDown(e, i)}
              onContextMenu={(e) => {
                e.preventDefault();
                setCtx({ x: e.clientX, y: e.clientY, target: { kind: "menu", name: t.工具名称 }, tool: t });
              }}
            >
              <span className="tool-btn__top">
                <span className="tool-btn__icon-box">
                  {busy === t.工具名称 ? <Spinner size={16} /> : <ToolIcon name={t.图标} size={18} />}
                </span>
                <span className="tool-btn__badges">
                  {pins.has(`${menu}::${t.工具名称}`) ? (
                    <Star size={12} strokeWidth={2.2} className="tool-btn__pin" aria-label="已加入首页" />
                  ) : null}
                  <Badge tone={t.启动方式 === "链接打开" || t.启动方式 === "下载链接" ? "accent" : "neutral"}>
                    {t.启动方式}
                  </Badge>
                </span>
              </span>
              <span className="tool-btn__name">{t.工具名称}</span>
              <span className="tool-btn__remark">{t.备注?.trim() || "无备注"}</span>
            </button>
          ))}
        </div>
      )}

      {ctx ? (
        <CtxMenu state={ctx} items={toolCtxItems(ctx.tool)} onClose={() => setCtx(null)} />
      ) : null}

      {blankCtx ? (
        <CtxMenu
          state={{ ...blankCtx, target: { kind: "menu", name: "" } }}
          items={[{
            label: "增加工具", icon: "plus",
            run: () => openSettings({ tab: "tools", menu, nav }),
          }]}
          onClose={() => setBlankCtx(null)}
        />
      ) : null}

      {/* 修改运行方式：单选弹窗（5 种启动方式；校验在后端 tool.update） */}
      {runPick ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setRunPick(null); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              修改运行方式「{runPick.工具名称}」
              <button className="prompt-dialog__close" title="取消" onClick={() => setRunPick(null)}><X size={14} /></button>
            </div>
            <div className="tool-radios">
              {RUN_TYPE_OPTIONS.map((rt) => (
                <label key={rt} className={"tool-radio" + (runSel === rt ? " is-active" : "")}>
                  <input type="radio" name="tool-runtype" checked={runSel === rt} onChange={() => setRunSel(rt)} />
                  {rt}
                </label>
              ))}
            </div>
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">命令行打开需用 * 占位；链接类路径需 http(s)</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn primary" onClick={() => void submitRunType()}>确定</button>
                <button className="prompt-dialog__btn" onClick={() => setRunPick(null)}>取消</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* 修改所属导航栏：单选弹窗（列出当前菜单的导航；移动逻辑在后端 tool.update） */}
      {navPick ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setNavPick(null); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              修改所属导航栏「{navPick.工具名称}」
              <button className="prompt-dialog__close" title="取消" onClick={() => setNavPick(null)}><X size={14} /></button>
            </div>
            <div className="tool-radios">
              {(menuInfo?.navigation_bar_name ?? []).map((n) => (
                <label key={n} className={"tool-radio" + (navSel === n ? " is-active" : "")}>
                  <input type="radio" name="tool-nav" checked={navSel === n} onChange={() => setNavSel(n)} />
                  {n}
                  {n === nav ? <span className="prompt-dialog__hint">（当前）</span> : null}
                </label>
              ))}
            </div>
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">相对路径工具移动后会按新导航目录解析，请确认路径仍然有效</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn primary" disabled={!navSel || navSel === nav} onClick={() => void submitNav()}>确定</button>
                <button className="prompt-dialog__btn" onClick={() => setNavPick(null)}>取消</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* 删除工具：统一红色确认（链接/本地工具一致；仅移除配置，不删源文件） */}
      {delPick ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setDelPick(null); }}>
          <div className="prompt-dialog prompt-dialog--danger" role="alertdialog" aria-modal="true">
            <div className="prompt-dialog__title">
              删除工具「{delPick.工具名称}」？
              <button className="prompt-dialog__close" title="取消" onClick={() => setDelPick(null)}><X size={14} /></button>
            </div>
            <p className="prompt-dialog__warn">仅删除工作台中的配置信息，不会删除工具的源文件。确定要删除吗？</p>
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">来源：{delPick.启动方式} · {delPick.工具路径}</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setDelPick(null)}>取消</button>
                <button className="prompt-dialog__btn danger" onClick={() => void submitDelete()}>确认删除</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* 属性：只读展示工具全部字段 */}
      {propsTool ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setPropsTool(null); }}>
          <div
            className="prompt-dialog"
            role="dialog"
            aria-modal="true"
            style={{ transform: `translate(${propsPos.x}px, ${propsPos.y}px)` }}
          >
            <div
              className="prompt-dialog__title"
              style={{ cursor: "move", userSelect: "none" }}
              onPointerDown={startPropsDrag}
            >
              工具属性「{propsTool.工具名称}」
              <button className="prompt-dialog__close" title="关闭" onClick={() => setPropsTool(null)}><X size={14} /></button>
            </div>
            <div className="tool-props">
              <div className="tool-props__row"><span className="tool-props__k">名称</span><span className="tool-props__v">{propsTool.工具名称}</span></div>
              <div className="tool-props__row"><span className="tool-props__k">所属菜单</span><span className="tool-props__v">{menu}</span></div>
              <div className="tool-props__row"><span className="tool-props__k">所属导航</span><span className="tool-props__v">{nav}</span></div>
              <div className="tool-props__row"><span className="tool-props__k">运行方式</span><span className="tool-props__v">{propsTool.启动方式}</span></div>
              <div className="tool-props__row"><span className="tool-props__k">备注</span><span className="tool-props__v tool-props__v--wrap">{propsTool.备注?.trim() || "无备注"}</span></div>
              <div className="tool-props__row"><span className="tool-props__k">工具路径</span><span className="tool-props__v tool-props__v--wrap">{propsTool.工具路径 || "（空）"}</span></div>
              <div className="tool-props__row"><span className="tool-props__k">启动命令</span><span className="tool-props__v tool-props__v--wrap">{propsTool.工具命令 || "（空）"}</span></div>
              <div className="tool-props__row">
                <span className="tool-props__k">路径状态</span>
                <span className={"tool-props__v " + (propsTool.active ? "tool-props__ok" : "tool-props__bad")}>
                  {propsTool.active ? "有效（路径存在 / 链接）" : "无效（路径不存在，已置灰）"}
                </span>
              </div>
            </div>
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">来源：config/config.json</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn primary" onClick={() => setPropsTool(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
