/**
 * Agent 空闲会话快照缓存（浮窗脱离全路径共用 handoff）。
 *
 * AgentDetailPage 在对话空闲（非发送/非停止/无进行中流式）时写入本缓存；
 * 任意脱离入口（对话头部 Layers 按钮、标签栏拖出 Agent 标签）创建新浮窗时
 * 查缓存取干净快照，经 float.create 的 handoff 字段透传给后端暂存，
 * 新浮窗首帧经 float.handoff 复用，避免重复拉一次 agent.session（冷加载观感）。
 *
 * 约定：
 * - 仅在空闲时写入；一旦出现流式运行立即清掉对应 agent 的条目，
 *   避免把"流式前"的旧消息搬进新浮窗（流式中一律让浮窗走常规加载 + liveRun 续接）。
 * - messages 结构与 agent.session 返回的落盘消息一致（ChatMessage 序列化形态），
 *   后端只做暂存透传，浮窗侧 AgentDetailPage 反序列化后直接进消息区。
 * - 浮窗与主窗口是各自独立的 JS 实例（独立内存），本缓存不跨窗共享，
 *   跨窗传递只走 float.create → 后端暂存 → float.handoff 一条链。
 */

export interface AgentSessionSnapshot {
  agent_id: string;
  /** 快照对应的会话（"main" 或历史命名会话 id），浮窗据此跟随主窗口会话 */
  session_id: string;
  messages: Record<string, unknown>[];
  total: number;
  fetched: number;
  title: string;
  /** 写入时间（ms） */
  ts: number;
}

const cache = new Map<string, AgentSessionSnapshot>();

export function setAgentSessionSnapshot(snap: Omit<AgentSessionSnapshot, "ts">): void {
  cache.set(snap.agent_id, { ...snap, ts: Date.now() });
}

export function getAgentSessionSnapshot(agentId: string): AgentSessionSnapshot | null {
  return cache.get(agentId) ?? null;
}

export function clearAgentSessionSnapshot(agentId: string): void {
  cache.delete(agentId);
}

/** 该 Agent 是否存在"进行中"的流式快照（runs 为 useLiveRun 的 state.runs）→ 有则快照不可直接透传 */
export function hasLiveRunForAgent(
  runs: Record<string, { agent_id?: string; streaming?: boolean; ended?: boolean }>,
  agentId: string,
): boolean {
  return Object.values(runs).some(
    (r) => r.agent_id === agentId && r.streaming === true && r.ended !== true,
  );
}
