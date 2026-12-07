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

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  /** 用户消息携带的附件文件名（仅用于展示） */
  attachmentNames?: string[];
  proposal?: AgentProposal;
}
