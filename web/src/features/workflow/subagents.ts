/** 子 Agent 配置：与 bridge 的 subagent.list 同步，服务端变更后自动刷新。 */
import { create } from "zustand";
import { sendCommand, subscribeEvent } from "../../services/ws";

export interface SubagentConfig {
  id: string;
  name: string;
  description: string;
  system_prompt: string;
  prompt: string;
  model: string;
  base_url: string;
  api_key: string;
  temperature: number | null;
  max_input_tokens: number | null;
  max_tokens: number | null;
  reasoning_effort: string;
  max_steps: number;
  timeout: number;
  /** inherit：继承主 Agent 工具（自动排除 subagent:）；custom：使用 tools 白名单 */
  tools_mode: "inherit" | "custom" | string;
  tools: string[];
  tool_params: Record<string, Record<string, unknown>>;
  knowledge: string[];
  knowledge_bases: string[];
  skills: string[];
  workspace: string;
  /** 绑定的全局 Agent（agentref）：非空时执行走该全局 Agent 的独立会话/工作区 */
  ref_agent?: string;
}

interface SubagentState {
  subagents: SubagentConfig[];
  loaded: boolean;
  loading: boolean;
  load: (force?: boolean) => Promise<SubagentConfig[]>;
  getSubagent: (id: string) => SubagentConfig | undefined;
}

export const useSubagentStore = create<SubagentState>((set, get) => ({
  subagents: [],
  loaded: false,
  loading: false,

  async load(force = false) {
    if (get().loading) return get().subagents;
    if (get().loaded && !force) return get().subagents;
    set({ loading: true });
    try {
      const r = await sendCommand("subagent.list", {});
      const subagents = Array.isArray(r.subagents)
        ? (r.subagents as SubagentConfig[])
        : [];
      set({ subagents, loaded: true, loading: false });
      return subagents;
    } catch {
      set({ loading: false });
      return get().subagents;
    }
  },

  getSubagent(id) {
    return get().subagents.find((s) => s.id === id);
  },
}));

// 管理弹框保存/删除后由后端广播，所有 Agent 节点同步刷新
let _subscribed = false;
if (!_subscribed) {
  _subscribed = true;
  subscribeEvent("subagent.changed", () => {
    void useSubagentStore.getState().load(true);
  });
}
