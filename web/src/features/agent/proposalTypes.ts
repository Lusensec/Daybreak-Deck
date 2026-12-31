/** 建议单相关类型：由 features/workflow/agent/types.ts 拷贝（Agent 侧独立持有，
 *  画布 Agent 面板删除后此处为唯一来源） */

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

/** Agent 运行模式：只读 / 手动审批 / 自动执行（画布通道 canvas_mode 同域） */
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
