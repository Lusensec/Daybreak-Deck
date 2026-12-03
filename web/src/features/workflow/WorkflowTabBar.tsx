import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { GitBranch, LayoutGrid, Loader2, Plus, X } from "lucide-react";
import { useWorkflowStore } from "./store";
import type { WorkflowSummary } from "./store";
import { useWorkflowTabs } from "./tabs";
import { useToast } from "../../components/toast";
import { confirmOpen } from "../../components/ConfirmDialog";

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
  const create = useWorkflowStore((s) => s.create);
  const current = useWorkflowStore((s) => s.current);
  const dirty = useWorkflowStore((s) => s.dirty);

  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("未命名工作流");
  const [busy, setBusy] = useState(false);

  const routeId = useMemo(() => {
    const m = location.pathname.match(/^\/workflows\/([^/]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }, [location.pathname]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((w) => (w.name || "未命名工作流").toLowerCase().includes(q));
  }, [list, query]);

  async function confirmDiscard(): Promise<boolean> {
    if (!dirty || !current) return true;
    const ok = await confirmOpen({
      title: "放弃未保存的修改？",
      message: "当前工作流有未保存的修改，继续操作后这些修改会丢失。",
      danger: true,
      confirmText: "放弃修改",
      cancelText: "继续编辑",
    });
    if (ok) useWorkflowStore.setState({ dirty: false });
    return ok;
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

  async function submitCreate() {
    if (busy) return;
    setBusy(true);
    const wf = await create(newName.trim() || "未命名工作流");
    setBusy(false);
    if (!wf) {
      toast.err("新建工作流失败");
      return;
    }
    useWorkflowTabs.getState().ensure(wf.id, wf.name);
    setPicker(false);
    toast.ok(`已创建工作流「${wf.name}」`);
    navigate(`/workflows/${encodeURIComponent(wf.id)}`);
  }

  return (
    <div className="wf-tabs" role="tablist" aria-label="工作流标签">
      <button
        className={"wf-tab wf-tab--home" + (routeId ? "" : " is-active")}
        onClick={() => void openList()}
        title="全部工作流"
      >
        <LayoutGrid size={13} />
        <span className="wf-tab__label">全部工作流</span>
      </button>

      {tabs.map((t) => {
        const active = !routeId ? false : t.id === routeId;
        return (
          <div
            key={t.id}
            className={"wf-tab wf-tab--item" + (active ? " is-active" : "")}
            role="tab"
            aria-selected={active}
            title={t.name || "未命名工作流"}
            onClick={() => void openWorkflow(t.id, t.name)}
          >
            <GitBranch size={12} />
            <span className="wf-tab__label">{t.name || "未命名工作流"}</span>
            {active && dirty ? <span className="wf-tab__dot" title="有未保存的修改" /> : null}
            <button
              className="wf-tab__close"
              title="关闭标签（不会删除工作流）"
              onClick={(e) => {
                e.stopPropagation();
                void closeOne(t.id);
              }}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}

      <button
        className="wf-tab__add"
        title="打开或新建工作流"
        onClick={() => { setQuery(""); setNewName("未命名工作流"); setPicker(true); }}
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
              <button className="wf-btn primary" disabled={busy} onClick={() => void submitCreate()}>
                {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} 新建
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
