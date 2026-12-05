/** 外部 MCP 服务状态：与 bridge 的 mcp.list / mcp.tools RPC 同步。 */
import { create } from "zustand";
import { sendCommand } from "../../services/ws";

export interface McpServer {
  id: string;
  name: string;
  transport: "stdio" | "http" | string;
  description?: string;
  timeout?: number;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** 工具参数默认值：{ 工具名: { 参数名: 值 } } */
  tool_defaults?: Record<string, Record<string, unknown>>;
}

export interface McpTool {
  name: string;
  description?: string;
  input_schema?: Record<string, unknown>;
}

interface McpState {
  servers: McpServer[];
  loaded: boolean;
  loading: boolean;
  tools: Record<string, McpTool[]>;
  toolErrors: Record<string, string>;
  toolsLoading: Record<string, boolean>;
  load: (force?: boolean) => Promise<McpServer[]>;
  getServer: (id: string) => McpServer | undefined;
  loadTools: (id: string, force?: boolean) => Promise<McpTool[]>;
}

export const useMcpStore = create<McpState>((set, get) => ({
  servers: [],
  loaded: false,
  loading: false,
  tools: {},
  toolErrors: {},
  toolsLoading: {},

  async load(force = false) {
    if (get().loading) return get().servers;
    if (get().loaded && !force) return get().servers;
    set({ loading: true });
    try {
      const r = await sendCommand("mcp.list", {});
      const servers = Array.isArray(r.servers) ? (r.servers as McpServer[]) : [];
      set({ servers, loaded: true, loading: false });
      return servers;
    } catch {
      set({ loading: false });
      return get().servers;
    }
  },

  getServer(id) {
    return get().servers.find((s) => s.id === id);
  },

  async loadTools(id, force = false) {
    if (!force && get().tools[id]) return get().tools[id];
    if (get().toolsLoading[id]) return get().tools[id] ?? [];
    set((s) => ({ toolsLoading: { ...s.toolsLoading, [id]: true } }));
    try {
      const r = await sendCommand("mcp.tools", { id });
      const tools = Array.isArray(r.tools) ? (r.tools as McpTool[]) : [];
      set((s) => ({
        tools: { ...s.tools, [id]: tools },
        toolErrors: { ...s.toolErrors, [id]: "" },
        toolsLoading: { ...s.toolsLoading, [id]: false },
      }));
      return tools;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      set((s) => ({
        tools: { ...s.tools, [id]: [] },
        toolErrors: { ...s.toolErrors, [id]: msg },
        toolsLoading: { ...s.toolsLoading, [id]: false },
      }));
      return [];
    }
  },
}));
