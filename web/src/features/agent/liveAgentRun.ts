import { create } from "zustand";

/** 应用级跟踪"进行中的全局 Agent 对话"（按 Agent 各一条）。
 *  存于模块级 store，跨路由/组件卸载存活：从 Agent 页切到别的菜单再回来时，
 *  页面可据此把 request_id 接回，重新订阅 SSE 的 agent.chat.* 事件。
 *  终结（agent.chat.done / agent.chat.error）由 AppShell 的常驻处理器清除。 */
interface InFlight {
  request_id: string;
}

interface LiveAgentRunState {
  byAgent: Record<string, InFlight>;
  mark: (agent_id: string, request_id: string) => void;
  clear: (agent_id: string, request_id: string) => void;
}

export const useLiveAgentRun = create<LiveAgentRunState>((set) => ({
  byAgent: {},
  mark: (agent_id, request_id) =>
    set((s) => ({ byAgent: { ...s.byAgent, [agent_id]: { request_id } } })),
  clear: (agent_id, request_id) =>
    set((s) => {
      if (s.byAgent[agent_id]?.request_id !== request_id) return s;
      const byAgent = { ...s.byAgent };
      delete byAgent[agent_id];
      return { byAgent };
    }),
}));
