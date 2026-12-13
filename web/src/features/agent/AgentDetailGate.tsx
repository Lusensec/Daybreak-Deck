import { useMemo } from "react";
import { useParams } from "react-router";
import { AgentTabBar } from "./AgentTabBar";
import { useDetachStore } from "../floating/detachStore";
import { closeFloat } from "../floating/floatClient";
import { AgentDetailPage } from "../../pages/AgentsPage";

/**
 * Agent 详情页（带「迁移模型」排他门控）：
 * 该 Agent 已拖出为子窗口（detachStore 标记 native）时，主窗口只渲染占位——
 * 点「收回主窗口」经 closeFloat 销毁子窗口（float.closed 广播清态）后恢复完整页。
 * 保证任意时刻只有一个活跃实例持有档案草稿与聊天发送权（子窗口可全量编辑，主窗口让位）。
 */
export default function AgentDetailGate() {
  const { id = "" } = useParams();
  const inFloat = useMemo(() => new URLSearchParams(window.location.search).get("float") === "1", []);
  const key = id ? `agent::${id}` : "";
  const detached = useDetachStore((s) => key !== "" && key in s.detached);

  if (!inFloat && detached) {
    return (
      <div className="agents-gate">
        <AgentTabBar />
        <div className="agents-gate__body">
          <div className="agents-gate__card">
            <strong>该 Agent 已在子窗口中打开</strong>
            <p>编辑与对话请在子窗口进行；主窗口处于「已脱离」占位，不持有档案草稿，避免双写冲突。</p>
            <button className="wf-btn primary" onClick={() => key && closeFloat(key)}>
              收回主窗口
            </button>
          </div>
        </div>
      </div>
    );
  }
  return <AgentDetailPage key={id} />;
}
