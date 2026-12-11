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

/** MCP 社区市场条目（后端 mcp.market.* 返回，源：mcpmarket.cn）。 */
export interface McpMarketItem {
  id: string;
  name: string;
  alias: string;
  description: string;
  categories: string[];
  hosted: boolean;
  featured: boolean;
  by: string;
  stars: number;
  stars_trend: number;
  created_at: string;
  logo: string;
  github_url: string;
  url: string;
  /** 详情接口才有： */
  auth_type?: string;
  quality_level?: string;
  detail_content?: string;
  tools?: { name: string; description?: string }[];
  mcp_url?: { streamable_http_url?: string; sse_url?: string };
  headers?: Record<string, string>;
  http_url?: string;
  addable?: boolean;
  server_id?: string;
  installed?: boolean;
}

/** 市场榜单 tab：中文分类名直传 mcpmarket.cn，"all" 表示全部。 */
export const MCP_MARKET_TABS: [string, string][] = [
  ["精选", "精选"],
  ["最火", "最火"],
  ["托管", "托管"],
  ["新上", "新上"],
  ["all", "全部"],
];

export async function listMcpMarket(tab: string, page = 1): Promise<McpMarketItem[]> {
  const r = await sendCommand("mcp.market.list", { tab, page });
  return Array.isArray(r.items) ? (r.items as McpMarketItem[]) : [];
}

export async function searchMcpMarket(q: string, limit = 30): Promise<McpMarketItem[]> {
  const r = await sendCommand("mcp.market.search", { q, limit });
  return Array.isArray(r.items) ? (r.items as McpMarketItem[]) : [];
}

export async function getMcpMarketItem(id: string): Promise<McpMarketItem> {
  const r = await sendCommand("mcp.market.item", { id });
  return (r.item ?? {}) as McpMarketItem;
}

export async function addMcpMarket(id: string, force = false): Promise<{ server?: McpServer; item?: { name?: string } }> {
  const r = await sendCommand("mcp.market.add", { id, force }, 60000);
  return { server: r.server as McpServer | undefined, item: r.item as { name?: string } | undefined };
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
