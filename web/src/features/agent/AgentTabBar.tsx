import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { Loader2, Plus, X } from "lucide-react";
import { sendCommand } from "../../services/ws";
import { useToast } from "../../components/toast";
import { useAgentTabs, type AgentTab } from "./tabs";
import { DetachableTab, type DetachableTabStatus } from "../floating/DetachableTab";
import { useAgentStatus } from "../../store/agentStatus";
import { CtxMenu, type CtxItem, type CtxState } from "../../components/DynamicMenuNav";

interface AgentSummary {
  id: string;
  name: string;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 单个 Agent 标签：按该 Agent 的状态（运行中/完成未查看/失败未查看）显示状态点，
 *  未激活且有点时顶替关闭按钮（防误关）；激活或无状态时保持 × 可关闭 */
function AgentTabItem({ tab, active, barRef, onOpen, onClose, onCtx }: {
  tab: AgentTab;
  active: boolean;
  barRef: RefObject<HTMLElement | null>;
  onOpen: () => void;
  onClose: () => void;
  /** 标签右键：打开「关闭/关闭左侧/关闭其他/关闭右侧/全部关闭」菜单 */
  onCtx: (e: React.MouseEvent) => void;
}) {
  const { running, unviewed } = useAgentStatus();
  const unv = unviewed.get(tab.id);
  const status: DetachableTabStatus | null = running.has(tab.id)
    ? "running"
    : unv ? (unv.ok ? "ok" : "err") : null;
  return (
    <DetachableTab
      kind="agent"
      targetId={tab.id}
      name={tab.name}
      active={active}
      barRef={barRef}
      status={status}
      onOpen={onOpen}
      onClose={onClose}
      onContextMenu={onCtx}
      reorderable
      onReorder={(targetKey) =>
        useAgentTabs.getState().moveTab(tab.id, targetKey.replace(/^agent::/, ""))}
    />
  );
}

/** Agent 顶部标签栏：固定「全部 Agent」+ 已打开 Agent 标签（与工作流标签栏一致） */
export function AgentTabBar() {
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const tabs = useAgentTabs((s) => s.tabs);
  const closeTabState = useAgentTabs((s) => s.close);
  const setActive = useAgentTabs((s) => s.setActive);

  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("未命名 Agent");
  const [busy, setBusy] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  /** 标签右键菜单（关闭/关闭左侧/关闭其他/关闭右侧/全部关闭）：记录坐标 + 目标标签 id */
  const [tabCtx, setTabCtx] = useState<CtxState | null>(null);

  const routeId = useMemo(() => {
    const m = location.pathname.match(/^\/agents\/([^/]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }, [location.pathname]);

  useEffect(() => {
    let canceled = false;
    void (async () => {
      try {
        const r = await sendCommand("agent.list", {});
        if (canceled) return;
        setAgents((Array.isArray(r.agents) ? r.agents : [])
          .map((raw) => {
            const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            return { id: String(item.id ?? ""), name: String(item.name ?? "") };
          })
          .filter((item) => item.id));
      } catch {
        if (!canceled) setAgents([]);
      }
    })();
    return () => { canceled = true; };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter((a) => (a.name || "未命名 Agent").toLowerCase().includes(q));
  }, [agents, query]);

  function openList() {
    setActive("");
    navigate("/agents");
  }

  function openAgent(id: string, name: string) {
    if (routeId === id) return;
    useAgentTabs.getState().ensure(id, name);
    navigate(`/agents/${encodeURIComponent(id)}`);
  }

  function closeOne(id: string) {
    const before = useAgentTabs.getState().tabs;
    const remaining = before.filter((t) => t.id !== id);
    closeTabState(id);
    if (routeId === id) {
      const next = remaining[remaining.length - 1];
      navigate(next ? `/agents/${encodeURIComponent(next.id)}` : "/agents");
    }
  }

  /** 批量关闭后路由兜底：当前路由的 Agent 若已不在打开的标签里 → 跳到激活标签或列表页 */
  function reconcileRoute() {
    if (!routeId) return;
    const st = useAgentTabs.getState();
    if (st.tabs.some((t) => t.id === routeId)) return;
    navigate(st.activeId ? `/agents/${encodeURIComponent(st.activeId)}` : "/agents");
  }

  /** 标签右键菜单项（按当前标签栏实时计算，左侧首标签的「关闭左侧」置灰） */
  function tabCtxMenuItems(id: string): CtxItem[] {
    const isLeftmost = tabs.findIndex((t) => t.id === id) === 0;
    const st = useAgentTabs.getState();
    return [
      { label: "关闭", icon: "trash", run: () => { closeOne(id); } },
      { label: "", sep: true },
      { label: "关闭左侧", icon: "panel-left", disabled: isLeftmost, run: () => { st.closeLeft(id); reconcileRoute(); } },
      { label: "关闭其他", icon: "trash", run: () => { st.closeOthers(id); reconcileRoute(); } },
      { label: "关闭右侧", icon: "panel-left", run: () => { st.closeRight(id); reconcileRoute(); } },
      { label: "全部关闭", icon: "trash", run: () => { st.closeAll(); navigate("/agents"); } },
    ];
  }

  async function submitCreate() {
    if (busy) return;
    setBusy(true);
    try {
      const r = await sendCommand("agent.create", {
        name: newName.trim() || "未命名 Agent",
      });
      const raw = (r.agent && typeof r.agent === "object" ? r.agent : {}) as Record<string, unknown>;
      const id = String(raw.id ?? "");
      const name = String(raw.name ?? "") || "未命名 Agent";
      if (!id) throw new Error("创建结果缺少 Agent ID");
      useAgentTabs.getState().ensure(id, name);
      setPicker(false);
      toast.ok(`已创建 Agent「${name}」`);
      navigate(`/agents/${encodeURIComponent(id)}`);
    } catch (e) {
      toast.err(`新建 Agent 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wf-tabs" role="tablist" aria-label="Agent 标签" ref={barRef}>
      <button
        className={"wf-tab wf-tab--home" + (routeId ? "" : " is-active")}
        onClick={openList}
        title="全部 Agent"
        role="tab"
        aria-selected={!routeId}
      >
        <span className="wf-tab__label">全部 Agent</span>
      </button>

      {tabs.map((t) => (
        <AgentTabItem
          key={t.id}
          tab={t}
          active={!routeId ? false : t.id === routeId}
          barRef={barRef}
          onOpen={() => openAgent(t.id, t.name)}
          onClose={() => closeOne(t.id)}
          onCtx={(e) => {
            e.preventDefault();
            setTabCtx({ x: e.clientX, y: e.clientY, target: { kind: "tab", name: t.id } });
          }}
        />
      ))}

      <button
        className="wf-tab__add"
        title="打开或新建 Agent"
        onClick={() => { setQuery(""); setNewName("未命名 Agent"); setPicker(true); }}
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
              <strong>打开 Agent</strong>
              <button className="wf-picker__close" title="关闭" onClick={() => setPicker(false)}>
                <X size={14} />
              </button>
            </header>
            <input
              className="wf-picker__search"
              autoFocus
              value={query}
              placeholder="搜索 Agent 名称…"
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="wf-picker__list">
              {filtered.length === 0 ? (
                <div className="wf-picker__empty">没有匹配的 Agent</div>
              ) : filtered.map((a) => (
                <button
                  key={a.id}
                  className="wf-picker__item"
                  onClick={() => {
                    setPicker(false);
                    openAgent(a.id, a.name);
                  }}
                >
                  <span className="wf-picker__name">{a.name || "未命名 Agent"}</span>
                  <span className="wf-picker__meta">Agent</span>
                </button>
              ))}
            </div>
            <div className="wf-picker__new">
              <input
                value={newName}
                spellCheck={false}
                placeholder="新 Agent 名称"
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
