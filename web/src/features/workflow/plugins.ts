/** 本地插件库状态：与 bridge 的 plugin.list RPC 同步。 */
import { create } from "zustand";
import { sendCommand } from "../../services/ws";

export interface PluginIO {
  name: string;
  label?: string;
  type?: string;
  required?: boolean;
  default?: unknown;
  options?: unknown[];
  description?: string;
}

export interface PluginTool {
  name: string;
  label?: string;
  description?: string;
  timeout?: number;
  inputs?: PluginIO[];
  outputs?: PluginIO[];
}

export interface PluginMeta {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  category: string;
  icon_path: string;
  runtime: "python" | "http" | string;
  tools: PluginTool[];
  /** 插件级工具默认参数：{ 工具名: { 字段名: 值 } } */
  defaults?: Record<string, Record<string, unknown>>;
  updated_at?: string;
}

interface PluginState {
  plugins: PluginMeta[];
  loaded: boolean;
  loading: boolean;
  load: (force?: boolean) => Promise<PluginMeta[]>;
  getPlugin: (id: string) => PluginMeta | undefined;
  getTool: (id: string, tool: string) => PluginTool | undefined;
}

export const usePluginStore = create<PluginState>((set, get) => ({
  plugins: [],
  loaded: false,
  loading: false,

  async load(force = false) {
    if (get().loading) return get().plugins;
    if (get().loaded && !force) return get().plugins;
    set({ loading: true });
    try {
      const r = await sendCommand("plugin.list", {});
      const plugins = Array.isArray(r.plugins) ? (r.plugins as PluginMeta[]) : [];
      set({ plugins, loaded: true, loading: false });
      return plugins;
    } catch {
      set({ loading: false });
      return get().plugins;
    }
  },

  getPlugin(id) {
    return get().plugins.find((p) => p.id === id);
  },

  getTool(id, tool) {
    return get().getPlugin(id)?.tools.find((t) => t.name === tool);
  },
}));

/** 插件工具的输出类型表：{ 字段名: 类型 }，供变量选择器与媒体预览使用 */
export function outputTypesOf(tool?: PluginTool): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of tool?.outputs ?? []) {
    if (item?.name) out[item.name] = item.type || "string";
  }
  return out;
}

/** 插件工具的输入类型表：{ 字段名: 类型 }，供节点详情展示 */
export function inputTypesOf(tool?: PluginTool): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of tool?.inputs ?? []) {
    if (item?.name) out[item.name] = item.type || "string";
  }
  return out;
}

/** 插件工具的默认输入值：{ 字段名: 默认值 } */
export function defaultInputsOf(tool?: PluginTool): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of tool?.inputs ?? []) {
    if (!item?.name) continue;
    if (item.default !== undefined) out[item.name] = item.default;
    else out[item.name] = item.type === "boolean" ? false : "";
  }
  return out;
}

/** 插件级默认参数：{ 字段名: 值 } */
export function savedDefaultsOf(
  plugin?: PluginMeta, tool?: PluginTool,
): Record<string, unknown> {
  const values = plugin?.defaults?.[tool?.name ?? ""];
  return values && typeof values === "object" ? values : {};
}

/** 创建插件节点时的初始输入：清单默认值 + 插件级默认参数（后者优先） */
export function mergedInputsOf(
  plugin?: PluginMeta, tool?: PluginTool,
): Record<string, unknown> {
  return { ...defaultInputsOf(tool), ...savedDefaultsOf(plugin, tool) };
}
