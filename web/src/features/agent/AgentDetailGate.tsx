import { useEffect } from "react";
import { useParams } from "react-router";
import { AgentDetailPage } from "../../pages/AgentsPage";
import { useAgentStatusStore } from "../../store/agentStatus";

/**
 * Agent 详情页路由包装：
 * - 主窗口：直接渲染 AgentDetailPage。若该 Agent 已 detach 为原生子窗口，
 *   AgentDetailPage 内部检测 detachStore 自动进入「工作区全铺 + 设置/对话列让位」形态
 *   （主窗口保留工作区/内置浏览器，子窗口独占档案编辑与对话，无双写冲突）。
 * - 子窗口（?float=1）：本身就是活跃实例，正常渲染全量页面。
 *
 * Agent 状态指示点：进入该 Agent 详情 = 已查看 → 清除「完成未查看」标记
 * （唯一清除点；浮窗/主窗经 localStorage + storage 事件互清，见 agentStatus store）。
 * 仅在详情真正渲染（agentId 非空）时执行一次；agentId 变化时再执行。
 */
export default function AgentDetailGate() {
  const { id = "" } = useParams();
  useEffect(() => {
    if (!id) return;
    useAgentStatusStore.getState().markViewed(id);
  }, [id]);
  return <AgentDetailPage key={id} />;
}
