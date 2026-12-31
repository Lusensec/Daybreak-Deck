import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { Loader2, Plus, X } from "lucide-react";
import { useToast } from "../../components/toast";
import { useKnowledgeStore } from "../workflow/knowledge";
import { useKnowledgeTabs } from "./tabs";
import { DetachableTab } from "../floating/DetachableTab";
import { CtxMenu, type CtxItem, type CtxState } from "../../components/DynamicMenuNav";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 知识库顶部标签栏：固定「全部知识库」+ 已打开知识库标签（与 Agent 标签栏一致） */
export function KnowledgeTabBar() {
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const bases = useKnowledgeStore((s) => s.bases);
  const load = useKnowledgeStore((s) => s.load);
  const tabs = useKnowledgeTabs((s) => s.tabs);
  const closeTabState = useKnowledgeTabs((s) => s.close);
  const setActive = useKnowledgeTabs((s) => s.setActive);

  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("未命名知识库");
  const [busy, setBusy] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  /** 标签右键菜单（关闭/关闭左侧/关闭其他/关闭右侧/全部关闭）：记录坐标 + 目标标签 id */
  const [tabCtx, setTabCtx] = useState<CtxState | null>(null);

  const routeId = useMemo(() => {
    const m = location.pathname.match(/^\/knowledge\/([^/]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }, [location.pathname]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return bases;
    return bases.filter((b) => (b.name || "未命名知识库").toLowerCase().includes(q));
  }, [bases, query]);

  // 子窗口（?float=1）是「该知识库专属窗口」：标签栏无导航价值（Agent 标签栏同款先例），直接不渲染
  if (new URLSearchParams(window.location.search).has("float")) return null;

  function openList() {
    setActive("");
    navigate("/knowledge");
  }

  function openBase(id: string, name: string) {
    if (routeId === id) return;
    useKnowledgeTabs.getState().ensure(id, name);
    navigate(`/knowledge/${encodeURIComponent(id)}`);
  }

  function closeOne(id: string) {
    const before = useKnowledgeTabs.getState().tabs;
    const remaining = before.filter((t) => t.id !== id);
    closeTabState(id);
    if (routeId === id) {
      const next = remaining[remaining.length - 1];
      navigate(next ? `/knowledge/${encodeURIComponent(next.id)}` : "/knowledge");
    }
  }

  /** 批量关闭后路由兜底：当前路由的知识库若已不在打开的标签里 → 跳到激活标签或列表页 */
  function reconcileRoute() {
    if (!routeId) return;
    const st = useKnowledgeTabs.getState();
    if (st.tabs.some((t) => t.id === routeId)) return;
    navigate(st.activeId ? `/knowledge/${encodeURIComponent(st.activeId)}` : "/knowledge");
  }

  /** 标签右键菜单项（按当前标签栏实时计算，左侧首标签的「关闭左侧」置灰） */
  function tabCtxMenuItems(id: string): CtxItem[] {
    const isLeftmost = tabs.findIndex((t) => t.id === id) === 0;
    const st = useKnowledgeTabs.getState();
    return [
      { label: "关闭", icon: "trash", run: () => { closeOne(id); } },
      { label: "", sep: true },
      { label: "关闭左侧", icon: "panel-left", disabled: isLeftmost, run: () => { st.closeLeft(id); reconcileRoute(); } },
      { label: "关闭其他", icon: "trash", run: () => { st.closeOthers(id); reconcileRoute(); } },
      { label: "关闭右侧", icon: "panel-left", run: () => { st.closeRight(id); reconcileRoute(); } },
      { label: "全部关闭", icon: "trash", run: () => { st.closeAll(); navigate("/knowledge"); } },
    ];
  }

  async function submitCreate() {
    if (busy) return;
    setBusy(true);
    try {
      const name = newName.trim() || "未命名知识库";
      const base = await useKnowledgeStore.getState().create(name);
      const id = base?.id ?? "";
      if (!id) throw new Error("创建结果缺少知识库 ID");
      const label = base?.name || name;
      useKnowledgeTabs.getState().ensure(id, label);
      setPicker(false);
      toast.ok(`已创建知识库「${label}」`);
      navigate(`/knowledge/${encodeURIComponent(id)}`);
    } catch (e) {
      toast.err(`新建知识库失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wf-tabs" role="tablist" aria-label="知识库标签" ref={barRef}>
      <button
        className={"wf-tab wf-tab--home" + (routeId ? "" : " is-active")}
        onClick={openList}
        title="全部知识库"
        role="tab"
        aria-selected={!routeId}
      >
        <span className="wf-tab__label">全部知识库</span>
      </button>

      {tabs.map((t) => {
        const active = !!routeId && t.id === routeId;
        return (
          <DetachableTab
            key={t.id}
            kind="knowledge"
            targetId={t.id}
            name={t.name}
            active={active}
            barRef={barRef}
            onOpen={() => openBase(t.id, t.name)}
            onClose={() => closeOne(t.id)}
            reorderable
            onReorder={(targetKey) =>
              useKnowledgeTabs.getState().moveTab(t.id, targetKey.replace(/^knowledge::/, ""))}
            onContextMenu={(e) => {
              e.preventDefault();
              setTabCtx({ x: e.clientX, y: e.clientY, target: { kind: "tab", name: t.id } });
            }}
          />
        );
      })}

      <button
        className="wf-tab__add"
        title="打开或新建知识库"
        onClick={() => { setQuery(""); setNewName("未命名知识库"); setPicker(true); }}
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
              <strong>打开知识库</strong>
              <button className="wf-picker__close" title="关闭" onClick={() => setPicker(false)}>
                <X size={14} />
              </button>
            </header>
            <input
              className="wf-picker__search"
              autoFocus
              value={query}
              placeholder="搜索知识库名称…"
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="wf-picker__list">
              {filtered.length === 0 ? (
                <div className="wf-picker__empty">没有匹配的知识库</div>
              ) : filtered.map((b) => (
                <button
                  key={b.id}
                  className="wf-picker__item"
                  onClick={() => {
                    setPicker(false);
                    openBase(b.id, b.name || "未命名知识库");
                  }}
                >
                  <span className="wf-picker__name">{b.name || "未命名知识库"}</span>
                  <span className="wf-picker__meta">知识库</span>
                </button>
              ))}
            </div>
            <div className="wf-picker__new">
              <input
                value={newName}
                spellCheck={false}
                placeholder="新知识库名称"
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
