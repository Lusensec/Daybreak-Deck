import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { Loader2, Plus, X } from "lucide-react";
import { useWorkflowStore, confirmLeaveWorkflow } from "./store";
import type { WorkflowSummary } from "./store";
import { useWorkflowTabs, type WorkflowTab } from "./tabs";
import { useToast } from "../../components/toast";
import { DetachableTab, type DetachableTabStatus } from "../floating/DetachableTab";
import { useWorkflowStatus } from "../../store/workflowStatus";
import { CtxMenu, type CtxItem, type CtxState } from "../../components/DynamicMenuNav";

/** 单个工作流标签：按该工作流状态（运行中/完成未查看/失败未查看）显示三色点，
 *  未激活且有点时顶替关闭按钮（防误关，只能点击查看）；激活或无状态时保持 × 可关闭 */
function WorkflowTabItem({ tab, active, barRef, onOpen, onClose, onDetached, onCtx }: {
  tab: WorkflowTab;
  active: boolean;
  barRef: RefObject<HTMLElement | null>;
  onOpen: () => void;
  onClose: () => void;
  onDetached?: () => void;
  /** 标签右键：打开「关闭/关闭左侧/关闭其他/关闭右侧/全部关闭」菜单 */
  onCtx: (e: React.MouseEvent) => void;
}) {
  const { running, unviewed } = useWorkflowStatus();
  const unv = unviewed.get(tab.id);
  const status: DetachableTabStatus | null = running.has(tab.id)
    ? "running"
    : unv ? (unv.ok ? "ok" : "err") : null;
  return (
    <DetachableTab
      kind="workflow"
      targetId={tab.id}
      name={tab.name}
      active={active}
      barRef={barRef}
      status={status}
      onOpen={onOpen}
      onClose={onClose}
      onDetached={onDetached}
      onContextMenu={onCtx}
      reorderable
      onReorder={(targetKey) =>
        useWorkflowTabs.getState().moveTab(tab.id, targetKey.replace(/^workflow::/, ""))}
    />
  );
}

/** 工作流顶部标签栏：固定「全部工作流」+ 已打开工作流标签（类似浏览器标签页） */
export function WorkflowTabBar() {
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const tabs = useWorkflowTabs((s) => s.tabs);
  const closeTabState = useWorkflowTabs((s) => s.close);
  const setActive = useWorkflowTabs((s) => s.setActive);

  const list = useWorkflowStore((s) => s.list);
  const loadList = useWorkflowStore((s) => s.loadList);
  const loadGroups = useWorkflowStore((s) => s.loadGroups);
  const create = useWorkflowStore((s) => s.create);
  /** 创建即分组：快速新建也可选分组（创建后经 moveWorkflowToGroup 移入，与列表页弹窗一致） */
  const groups = useWorkflowStore((s) => s.groups);
  const moveWorkflowToGroup = useWorkflowStore((s) => s.moveWorkflowToGroup);
  const current = useWorkflowStore((s) => s.current);
  const dirty = useWorkflowStore((s) => s.dirty);

  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("未命名工作流");
  /** 快速新建的分组选择（"" = 未分组，默认） */
  const [newGroup, setNewGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  /** 标签右键菜单（关闭/关闭左侧/关闭其他/关闭右侧/全部关闭）：记录坐标 + 目标标签 id */
  const [tabCtx, setTabCtx] = useState<CtxState | null>(null);

  const routeId = useMemo(() => {
    const m = location.pathname.match(/^\/workflows\/([^/]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }, [location.pathname]);

  useEffect(() => {
    void loadList();
    // 分组注册表：快速新建的分组下拉需要（列表页已加载时此处为幂等拉取）
    void loadGroups();
  }, [loadList, loadGroups]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((w) => (w.name || "未命名工作流").toLowerCase().includes(q));
  }, [list, query]);

  async function confirmDiscard(): Promise<boolean> {
    if (!dirty || !current) return true;
    return confirmLeaveWorkflow();
  }

  async function openList() {
    if (routeId && !(await confirmDiscard())) return;
    setActive("");
    navigate("/workflows");
  }

  async function openWorkflow(id: string, name: string) {
    if (routeId === id) return;
    if (!(await confirmDiscard())) return;
    useWorkflowTabs.getState().ensure(id, name);
    navigate(`/workflows/${encodeURIComponent(id)}`);
  }

  async function closeOne(id: string) {
    if (id === current?.id && dirty) {
      if (!(await confirmDiscard())) return;
    }
    const before = useWorkflowTabs.getState().tabs;
    const remaining = before.filter((t) => t.id !== id);
    closeTabState(id);
    if (routeId === id) {
      const next = remaining[remaining.length - 1];
      navigate(next ? `/workflows/${encodeURIComponent(next.id)}` : "/workflows");
    }
  }

  /** 批量关闭后路由兜底：当前路由的工作流若已不在打开的标签里 → 跳到激活标签或列表页 */
  function reconcileRoute() {
    if (!routeId) return;
    const st = useWorkflowTabs.getState();
    if (st.tabs.some((t) => t.id === routeId)) return;
    navigate(st.activeId ? `/workflows/${encodeURIComponent(st.activeId)}` : "/workflows");
  }

  /** 标签右键菜单项（按当前标签栏实时计算，左侧首标签的「关闭左侧」置灰） */
  function tabCtxMenuItems(id: string): CtxItem[] {
    const isLeftmost = tabs.findIndex((t) => t.id === id) === 0;
    const st = useWorkflowTabs.getState();
    return [
      { label: "关闭", icon: "trash", run: () => { void closeOne(id); } },
      { label: "", sep: true },
      { label: "关闭左侧", icon: "panel-left", disabled: isLeftmost, run: () => { st.closeLeft(id); reconcileRoute(); } },
      { label: "关闭其他", icon: "trash", run: () => { st.closeOthers(id); reconcileRoute(); } },
      { label: "关闭右侧", icon: "panel-left", run: () => { st.closeRight(id); reconcileRoute(); } },
      { label: "全部关闭", icon: "trash", run: () => { st.closeAll(); navigate("/workflows"); } },
    ];
  }

  async function submitCreate() {
    if (busy) return;
    setBusy(true);
    const wf = await create(newName.trim() || "未命名工作流");
    setBusy(false);
    if (!wf) {
      // 失败详情由 errors → 右上角 toast 统一提示；仅无错误对象时兜底
      if (useWorkflowStore.getState().errors.length === 0) toast.err("新建工作流失败");
      return;
    }
    useWorkflowTabs.getState().ensure(wf.id, wf.name);
    setPicker(false);
    toast.ok(`已创建工作流「${wf.name}」`);
    const gid = newGroup; // 先捕获：下方清理状态不影响本帧已选值
    setNewGroup("");
    if (gid) {
      // 创建即分组：复用 moveWorkflowToGroup 的 save 通道；失败不影响创建本身
      const ok = await moveWorkflowToGroup(wf.id, gid);
      const gname = groups.find((g) => g.id === gid)?.name ?? gid;
      if (ok) toast.ok(`已移入分组「${gname}」`);
      else toast.err(`移入分组「${gname}」失败，请在列表页手动移入`);
    }
    navigate(`/workflows/${encodeURIComponent(wf.id)}`);
  }

  return (
    <div className="wf-tabs" role="tablist" aria-label="工作流标签" ref={barRef}>
      <button
        className={"wf-tab wf-tab--home" + (routeId ? "" : " is-active")}
        onClick={() => void openList()}
        title="全部工作流"
        role="tab"
        aria-selected={!routeId}
      >
        <span className="wf-tab__label">全部工作流</span>
      </button>

      {tabs.map((t) => (
        <WorkflowTabItem
          key={t.id}
          tab={t}
          active={!routeId ? false : t.id === routeId}
          barRef={barRef}
          onOpen={() => void openWorkflow(t.id, t.name)}
          onClose={() => void closeOne(t.id)}
          onDetached={() => {
            // 单实例编辑：把当前工作流拖出后，主窗口离开该编辑页（未保存时保留，避免丢改动）
            if (routeId !== t.id) return;
            if (dirty) {
              toast.info("主窗口有未保存修改：子窗口已打开，主窗口保留编辑");
              return;
            }
            navigate("/workflows");
          }}
          onCtx={(e) => {
            e.preventDefault();
            setTabCtx({ x: e.clientX, y: e.clientY, target: { kind: "tab", name: t.id } });
          }}
        />
      ))}

      <button
        className="wf-tab__add"
        title="打开或新建工作流"
        onClick={() => { setQuery(""); setNewName("未命名工作流"); setNewGroup(""); setPicker(true); }}
      >
        <Plus size={14} />
      </button>

      {picker ? (
        <div
          className="wf-picker-mask"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setPicker(false); }}
        >
          <div className="wf-picker" role="dialog" aria-modal="true">
            <header className="wf-picker__head">
              <strong>打开工作流</strong>
              <button className="wf-picker__close" title="关闭" onClick={() => setPicker(false)}>
                <X size={14} />
              </button>
            </header>
            <input
              className="wf-picker__search"
              autoFocus
              value={query}
              placeholder="搜索工作流名称…"
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="wf-picker__list">
              {filtered.length === 0 ? (
                <div className="wf-picker__empty">没有匹配的工作流</div>
              ) : filtered.map((w: WorkflowSummary) => (
                <button
                  key={w.id}
                  className="wf-picker__item"
                  onClick={() => {
                    setPicker(false);
                    void openWorkflow(w.id, w.name);
                  }}
                >
                  <span className="wf-picker__name">{w.name || "未命名工作流"}</span>
                  <span className="wf-picker__meta">{w.node_count} 个节点</span>
                </button>
              ))}
            </div>
            <div className="wf-picker__new">
              <input
                value={newName}
                spellCheck={false}
                placeholder="新工作流名称"
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void submitCreate(); }}
              />
              {/* 创建即分组：默认「未分组」，选中分组时创建后自动移入 */}
              <select
                className="wf-picker__group"
                value={newGroup}
                title="创建后所属分组（默认未分组）"
                onChange={(e) => setNewGroup(e.target.value)}
              >
                <option value="">未分组</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
              <button className="wf-btn primary" disabled={busy} onClick={() => void submitCreate()}>
                {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} 新建
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {tabCtx ? createPortal(
        <CtxMenu
          state={tabCtx}
          items={tabCtxMenuItems(tabCtx.target.name)}
          onClose={() => setTabCtx(null)}
        />,
        document.body,
      ) : null}
    </div>
  );
}
