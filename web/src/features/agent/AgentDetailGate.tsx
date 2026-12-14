import { useParams } from "react-router";
import { AgentDetailPage } from "../../pages/AgentsPage";

/**
 * Agent 详情页路由包装：
 * - 主窗口：直接渲染 AgentDetailPage。若该 Agent 已 detach 为原生子窗口，
 *   AgentDetailPage 内部检测 detachStore 自动进入「工作区全铺 + 设置/对话列让位」形态
 *   （主窗口保留工作区/内置浏览器，子窗口独占档案编辑与对话，无双写冲突）。
 * - 子窗口（?float=1）：本身就是活跃实例，正常渲染全量页面。
 */
export default function AgentDetailGate() {
  const { id = "" } = useParams();
  return <AgentDetailPage key={id} />;
}
