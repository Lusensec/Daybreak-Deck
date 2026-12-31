import { useState } from "react";
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, FileText, Loader2, Undo2,
} from "lucide-react";
import type { AgentProposal } from "./proposalTypes";
import "./AgentProposalCard.css";

/** 修改建议卡（迁移自 features/workflow/agent，Agent 工作区「工作流」视图复用）：
 *  纯展示 + 回调，零 workflow-store 依赖（proposal / 应用撤销状态由调用方经 props 传入） */
export function AgentProposalCard({
  proposal,
  busy,
  canApply,
  applied,
  undone,
  currentRevision,
  onApply,
  onUndo,
  onDismiss,
}: {
  proposal: AgentProposal;
  busy: boolean;
  canApply: boolean;
  applied: boolean;
  undone: boolean;
  currentRevision?: number;
  onApply: () => void;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const stale = !applied && !undone && (
    proposal.stale
    || (typeof currentRevision === "number" && proposal.base_revision !== currentRevision)
  );
  const stats = proposal.diff?.stats;
  const chips = [
    stats?.added_nodes ? `+${stats.added_nodes} 节点` : "",
    stats?.updated_nodes ? `~${stats.updated_nodes} 修改` : "",
    stats?.removed_nodes ? `-${stats.removed_nodes} 删除` : "",
    stats?.added_edges ? `+${stats.added_edges} 连线` : "",
    stats?.removed_edges ? `-${stats.removed_edges} 连线` : "",
    stats?.variables_changed ? "变量更新" : "",
  ].filter(Boolean);
  const blocked = stale || proposal.errors.length > 0 || !proposal.can_apply;
  const autoApplied = applied && Boolean(proposal.auto_applied);

  return (
    <div className={
      "wf-agent-proposal"
      + (applied ? " is-applied" : "")
      + (autoApplied ? " is-auto-applied" : "")
    }>
      <div className="wf-agent-proposal__head">
        <span className="wf-agent-proposal__icon"><FileText size={14} /></span>
        <div className="wf-agent-proposal__title">
          <strong>修改建议</strong>
          <p>{proposal.summary}</p>
        </div>
        {applied ? (
          <span className={"wf-agent-proposal__status" + (autoApplied ? " is-auto" : "")}>
            {autoApplied ? "已自动应用" : "已应用"}
          </span>
        ) : null}
        {undone ? <span className="wf-agent-proposal__status muted">已撤销</span> : null}
      </div>

      {chips.length > 0 ? (
        <div className="wf-agent-proposal__stats">
          {chips.map((chip) => <span key={chip}>{chip}</span>)}
        </div>
      ) : (
        <p className="wf-agent-proposal__empty">结构没有变化</p>
      )}

      {stale ? (
        <div className="wf-agent-proposal__warn">
          <AlertTriangle size={13} /> 画布已更新，这份建议已过期，请重新生成。
        </div>
      ) : null}

      {proposal.auto_apply_error ? (
        <div className="wf-agent-proposal__warn">
          <AlertTriangle size={13} /> 自动执行未完成：{proposal.auto_apply_error}
        </div>
      ) : null}

      {proposal.errors.length > 0 ? (
        <div className="wf-agent-proposal__errors">
          <AlertTriangle size={13} />
          <div>
            <strong>应用前需要修复：</strong>
            <ul>
              {proposal.errors.slice(0, 8).map((error) => <li key={error}>{error}</li>)}
            </ul>
          </div>
        </div>
      ) : null}

      {proposal.diff?.changes?.length > 0 ? (
        <>
          <button
            className="wf-agent-proposal__toggle"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            查看变更（{proposal.diff.changes.length}）
          </button>
          {expanded ? (
            <ul className="wf-agent-proposal__changes">
              {proposal.diff.changes.map((change, index) => (
                <li key={`${change}-${index}`}>{change}</li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}

      <div className="wf-agent-proposal__actions">
        {applied ? (
          <button className="wf-agent-proposal__btn" disabled={busy} onClick={onUndo}>
            {busy ? <Loader2 size={13} className="spin" /> : <Undo2 size={13} />}
            撤销本次修改
          </button>
        ) : (
          <>
            <button className="wf-agent-proposal__btn" disabled={busy} onClick={onDismiss}>
              放弃
            </button>
            <button
              className="wf-agent-proposal__btn primary"
              disabled={busy || blocked || !canApply}
              onClick={onApply}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
              应用修改
            </button>
          </>
        )}
      </div>

      {!canApply && !applied && !undone ? (
        <p className="wf-agent-proposal__hint">请先保存当前画布修改，再应用 Agent 建议。</p>
      ) : null}
    </div>
  );
}
