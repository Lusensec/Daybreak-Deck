import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background, BackgroundVariant, ReactFlow, type Edge, type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  Eye, Loader2, RefreshCw, ShieldCheck, Undo2, Workflow as WorkflowIcon, Zap,
} from "lucide-react";
import { BridgeCommandError, sendCommand, subscribeEvent } from "../../services/ws";
import { useToast } from "../../components/toast";
import { nodeTypes } from "../workflow/nodes";
import type { FlowNode } from "../workflow/nodes";
import { normalizeWorkflow } from "../workflow/store";
import type { Workflow } from "../workflow/store";
// 纯函数 toFlowNodes / toFlowEdges 由 WorkflowPage 导出（含 group 相对坐标换算与 start/end 兜底），逻辑不动
import { toFlowNodes, toFlowEdges } from "../../pages/WorkflowPage";
import { AgentProposalCard } from "./AgentProposalCard";
import type { AgentProposal, AgentMode as CanvasMode } from "./proposalTypes";
import "./AgentWorkflowView.css";

/** 画布模式（canvas_mode）：只读 / 手动审批（建议单） / 自动执行 */
export type { CanvasMode };

const CANVAS_MODES: Array<{
  value: CanvasMode;
  label: string;
  desc: string;
  icon: typeof Eye;
}> = [
  { value: "read", label: "只读", desc: "只分析，不生成修改建议", icon: Eye },
  { value: "manual", label: "手动", desc: "生成建议单，确认后应用", icon: ShieldCheck },
  { value: "auto", label: "自动", desc: "校验通过自动应用，可撤销", icon: Zap },
];

interface DraftInfo {
  /** 该工作流的 draft 会话键（apply/undo 需携带，与 Agent 会话派生一致） */
  sessionId: string;
  /** 当前 draft 的建议单（无则 null） */
  proposal: AgentProposal | null;
  /** 是否可撤销上一次 Agent 应用 */
  canUndo: boolean;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Agent 工作区「工作流」视图：只读渲染 Agent 绑定的工作流画布。
 * - 未绑定：空态引导去设置区绑定；绑定已删除的工作流：失效态
 * - 初载 workflow.get + workflow.changed / agent.chat.done 触发刷新（300ms 防抖）
 * - 画布只读（禁拖动 / 连线 / 选择），大画布关 minimap 与归因
 * - 模式 read/manual/auto 由父级持久化（idePrefs.canvasMode）：
 *   manual 展示 draft 建议单（AgentProposalCard + 应用/撤销），auto 提示自动执行，read 隐藏建议区
 */
export function AgentWorkflowView({
  agentId, workflowId, canvasMode, onCanvasModeChange, onBindClick,
}: {
  agentId: string;
  /** Agent 档案绑定的工作流 id（"" = 未绑定） */
  workflowId: string;
  canvasMode: CanvasMode;
  onCanvasModeChange: (mode: CanvasMode) => void;
  /** 空态「去绑定」回调：父级展开设置区并提示 */
  onBindClick: () => void;
}) {
  const toast = useToast();
  const [wf, setWf] = useState<Workflow | null>(null);
  const [wfState, setWfState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [wfError, setWfError] = useState("");
  const [draft, setDraft] = useState<DraftInfo | null>(null);
  const [busy, setBusy] = useState<"apply" | "undo" | null>(null);
  const [appliedId, setAppliedId] = useState("");
  const [undoneId, setUndoneId] = useState("");
  const [dismissedId, setDismissedId] = useState("");
  const aliveRef = useRef(true);
  /** 是否已有画布文档：增量刷新（workflow.changed）保留旧画布不闪 loading，仅首次显示加载态 */
  const hasDocRef = useRef(false);
  const instRef = useRef<ReactFlowInstance<FlowNode, Edge> | null>(null);
  const prevWidRef = useRef("");

  useEffect(() => () => { aliveRef.current = false; }, []);

  // 绑定工作流切换：清空上一工作流的文档 / draft / 操作标记，避免残留
  useEffect(() => {
    hasDocRef.current = false;
    setWf(null);
    setWfState("loading");
    setWfError("");
    setDraft(null);
    setAppliedId("");
    setUndoneId("");
    setDismissedId("");
  }, [workflowId]);

  /** 拉取工作流文档（不存在 → 失效态） */
  const loadWorkflow = useCallback(async () => {
    if (!workflowId) return;
    if (!hasDocRef.current) setWfState("loading");
    try {
      const r = await sendCommand("workflow.get", { id: workflowId }, 30000);
      if (!aliveRef.current) return;
      hasDocRef.current = true;
      setWf(normalizeWorkflow(r.workflow as Workflow));
      setWfState("ready");
      setWfError("");
    } catch (e) {
      if (!aliveRef.current) return;
      if (e instanceof BridgeCommandError && e.code === "WORKFLOW_NOT_FOUND") {
        hasDocRef.current = false;
        setWf(null);
        setWfState("missing");
      } else {
        setWfState("error");
        setWfError(errText(e));
      }
    }
  }, [workflowId]);

  /** 拉取该工作流当前 draft 的建议单与撤销可用性（RPC 缺失/无会话时静默按无建议处理）。
   *  注：main.py 注册的入参键为 id（与 apply/undo 一致），非契约初稿的 workflow_id */
  const loadDraft = useCallback(async () => {
    if (!workflowId) return;
    try {
      const r = await sendCommand("workflow.agent.draft", { id: workflowId }, 30000);
      if (!aliveRef.current) return;
      setDraft({
        sessionId: String(r.session_id ?? ""),
        proposal: r.proposal && typeof r.proposal === "object" ? r.proposal as AgentProposal : null,
        canUndo: r.can_undo === true,
      });
    } catch {
      if (!aliveRef.current) return;
      setDraft(null);
    }
  }, [workflowId]);

  // 初载 + 画布变化（workflow.changed）/ 对话收尾（agent.chat.done 可能出新建议单或自动应用）
  // 触发刷新；300ms 防抖合并高频事件
  useEffect(() => {
    if (!workflowId) return;
    void loadWorkflow();
    void loadDraft();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void loadWorkflow();
        void loadDraft();
      }, 300);
    };
    const uChanged = subscribeEvent("workflow.changed", (p) => {
      if (String(p.id ?? "") !== workflowId) return;
      schedule();
    });
    const uDone = subscribeEvent("agent.chat.done", (p) => {
      if (String(p.agent_id ?? "") !== agentId) return;
      schedule();
    });
    return () => {
      if (timer) clearTimeout(timer);
      uChanged();
      uDone();
    };
  }, [workflowId, agentId, loadWorkflow, loadDraft]);

  const flowNodes = useMemo(() => (wf ? toFlowNodes(wf.nodes) : []), [wf]);
  const flowEdges = useMemo(() => (wf ? toFlowEdges(wf.edges) : []), [wf]);

  // 绑定工作流切换后重新适配视口（首挂由 fitView prop 处理）
  useEffect(() => {
    if (prevWidRef.current !== "") instRef.current?.fitView({ padding: 0.15, duration: 200 });
    prevWidRef.current = workflowId;
  }, [workflowId]);

  const proposal = draft?.proposal ?? null;
  // 「放弃」仅隐藏该建议单（服务端 draft 仍在，重新生成新建议单后会再出现）
  const visibleProposal = proposal && proposal.id !== dismissedId ? proposal : null;
  const canUndo = Boolean(draft?.canUndo);

  /** 应用建议单：带工作流当前 revision 做乐观并发校验 */
  async function applyProposal() {
    if (!proposal || !wf || busy) return;
    setBusy("apply");
    try {
      await sendCommand("workflow.agent.apply", {
        id: workflowId,
        session_id: draft?.sessionId ?? "",
        proposal_id: proposal.id,
        expected_revision: wf.revision,
      }, 60000);
      setAppliedId(proposal.id);
      toast.ok("已应用修改建议");
      await loadWorkflow();
      await loadDraft();
    } catch (e) {
      toast.err(`应用失败：${errText(e)}`);
    } finally {
      setBusy(null);
    }
  }

  /** 撤销上一次 Agent 应用（快照恢复） */
  async function undoLast() {
    if (!wf || busy) return;
    setBusy("undo");
    try {
      await sendCommand("workflow.agent.undo", {
        id: workflowId,
        session_id: draft?.sessionId ?? "",
        expected_revision: wf.revision,
      }, 60000);
      setUndoneId(appliedId);
      setAppliedId("");
      toast.ok("已撤销上一次修改");
      await loadWorkflow();
      await loadDraft();
    } catch (e) {
      toast.err(`撤销失败：${errText(e)}`);
    } finally {
      setBusy(null);
    }
  }

  if (!workflowId) {
    return (
      <div className="agent-wfview">
        <div className="agent-wfview__empty">
          <WorkflowIcon size={22} />
          <div>该 Agent 未绑定工作流</div>
          <button type="button" className="wf-btn wf-btn--sm" onClick={onBindClick}>
            去绑定
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="agent-wfview">
      {/* 工具条：画布模式 segmented（存 idePrefs.canvasMode）+ 撤销 / 刷新 */}
      <div className="agent-wfview__bar">
        <div className="agent-wfview__modes" title="画布模式：Agent 对话时 canvas 工具对该工作流的行为">
          {CANVAS_MODES.map((m) => {
            const Icon = m.icon;
            const active = canvasMode === m.value;
            return (
              <button
                key={m.value}
                type="button"
                className={"agent-wfview__mode" + (active ? " is-active" : "")}
                title={m.desc}
                onClick={() => onCanvasModeChange(m.value)}
              >
                <Icon size={11} />
                <span>{m.label}</span>
              </button>
            );
          })}
        </div>
        <div className="agent-wfview__bar-actions">
          {canUndo && canvasMode !== "read" ? (
            <button
              type="button"
              className="agent-wfview__undo"
              disabled={busy !== null}
              onClick={() => void undoLast()}
            >
              {busy === "undo" ? <Loader2 size={12} className="spin" /> : <Undo2 size={12} />}
              撤销
            </button>
          ) : null}
          <button
            type="button"
            className="agent-wfview__refresh"
            title="刷新画布"
            disabled={wfState === "loading"}
            onClick={() => { void loadWorkflow(); void loadDraft(); }}
          >
            <RefreshCw size={12} className={wfState === "loading" ? "spin" : ""} />
          </button>
        </div>
      </div>

      <div className="agent-wfview__canvas">
        {wfState === "missing" ? (
          <div className="agent-wfview__empty">
            <WorkflowIcon size={22} />
            <div>已失效的工作流，重选后恢复</div>
            <button type="button" className="wf-btn wf-btn--sm" onClick={onBindClick}>
              重新绑定
            </button>
          </div>
        ) : wfState === "error" ? (
          <div className="agent-wfview__state agent-wfview__state--error">
            <div>{wfError}</div>
            <button type="button" className="agent-wfview__retry" onClick={() => void loadWorkflow()}>
              重试
            </button>
          </div>
        ) : wfState === "loading" ? (
          <div className="agent-wfview__state">
            <Loader2 size={14} className="spin" />
            <span>正在加载画布…</span>
          </div>
        ) : (
          <>
            <div className="agent-wfview__flow">
              <ReactFlow
                nodes={flowNodes}
                edges={flowEdges}
                nodeTypes={nodeTypes}
                fitView
                fitViewOptions={{ padding: 0.15 }}
                onInit={(inst) => { instRef.current = inst; }}
                nodesDraggable={false}
                nodesConnectable={false}
                elementsSelectable={false}
                deleteKeyCode={null}
                minZoom={0.08}
                maxZoom={2}
                proOptions={{ hideAttribution: true }}
              >
                <Background variant={BackgroundVariant.Dots} gap={18} size={1.6} />
              </ReactFlow>
            </div>
            {/* 画布区右上角：工作流名 + 节点数 */}
            <div className="agent-wfview__meta">
              {wf?.name || "未命名工作流"} · {flowNodes.length} 节点
            </div>
            {/* auto 模式：提示条（校验通过自动应用，可撤销） */}
            {canvasMode === "auto" ? (
              <div className={"agent-wfview__autobar" + (draft?.proposal?.auto_apply_error ? " is-error" : "")}>
                {draft?.proposal?.auto_apply_error
                  ? `自动执行未完成：${draft.proposal.auto_apply_error}`
                  : "自动执行：校验通过自动应用"}
                {canUndo ? (
                  <button type="button" className="agent-wfview__autobar-undo" disabled={busy !== null} onClick={() => void undoLast()}>
                    <Undo2 size={11} /> 撤销
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* manual 模式：画布下方展示当前 draft 建议单 */}
      {canvasMode === "manual" ? (
        <div className="agent-wfview__proposal">
          {visibleProposal ? (
            <AgentProposalCard
              proposal={visibleProposal}
              busy={busy !== null}
              canApply={!busy}
              applied={appliedId === visibleProposal.id}
              undone={undoneId === visibleProposal.id}
              currentRevision={wf?.revision}
              onApply={() => void applyProposal()}
              onUndo={() => void undoLast()}
              onDismiss={() => setDismissedId(visibleProposal.id)}
            />
          ) : (
            <div className="agent-wfview__proposal-empty">
              暂无建议单：在对话中让 Agent 修改画布（canvas 工具），生成建议后在此确认应用
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
