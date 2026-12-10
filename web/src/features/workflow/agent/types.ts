export interface ProposalStats {
  added_nodes: number;
  updated_nodes: number;
  removed_nodes: number;
  added_edges: number;
  removed_edges: number;
  variables_changed: boolean;
}

export interface ProposalDiff {
  changes: string[];
  stats: ProposalStats;
  added_nodes: string[];
  updated_nodes: string[];
  removed_nodes: string[];
  added_edges: string[][];
  removed_edges: string[][];
}

/** Agent 运行模式：只读 / 手动审批 / 自动执行 */
export type AgentMode = "read" | "manual" | "auto";

export interface AgentProposal {
  id: string;
  summary: string;
  base_revision: number;
  can_apply: boolean;
  errors: string[];
  diff: ProposalDiff;
  applied?: boolean;
  stale?: boolean;
  /** 后端自动执行成功 */
  auto_applied?: boolean;
  /** 自动执行失败原因 */
  auto_apply_error?: string;
}

/** 运行过程项：思考块（可展开正文） */
export interface AgentThinkingItem {
  key: string;
  kind: "thinking";
  round: number;
  text: string;
  finished: boolean;
}

/** 运行过程项：工具行（可展开参数/结果） */
export interface AgentToolItem {
  key: string;
  kind: "tool";
  round: number;
  name: string;
  status: "running" | "done" | "error";
  args?: string;
  result?: string;
  error?: string;
}

export type AgentTimelineItem = AgentThinkingItem | AgentToolItem;

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  /** 用户消息携带的附件文件名（仅用于展示） */
  attachmentNames?: string[];
  proposal?: AgentProposal;
  /** 运行过程（思考 / 工具），结束后仍保留在消息中供回看 */
  timeline?: AgentTimelineItem[];
  /** 各过程项的展开状态（key 为过程项 key） */
  expanded?: Record<string, boolean>;
}
