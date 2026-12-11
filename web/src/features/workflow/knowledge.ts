/** 知识库状态：与 bridge 的 knowledge.list / save / delete RPC 同步。 */
import { create } from "zustand";
import { sendCommand } from "../../services/ws";

export interface KnowledgeBase {
  id: string;
  name: string;
  path: string;
  type: "folder" | "file" | string;
  description?: string;
  /** 本地副本（导入到 data/knowledge）：true 时删除可一并清除副本 */
  local?: boolean;
}

interface KnowledgeState {
  bases: KnowledgeBase[];
  loaded: boolean;
  loading: boolean;
  load: (force?: boolean) => Promise<KnowledgeBase[]>;
  getBase: (id: string) => KnowledgeBase | undefined;
  /** 新建空知识库（data/knowledge 下建本地副本目录） */
  create: (name: string, description?: string) => Promise<KnowledgeBase | null>;
  /** 导入文件 / 文件夹 / zip：仅复制文本文件到 data/knowledge，源文件可删除 */
  importFrom: (name: string, source: string, description?: string) => Promise<{ base: KnowledgeBase | null; files: number }>;
}

export const useKnowledgeStore = create<KnowledgeState>((set, get) => ({
  bases: [],
  loaded: false,
  loading: false,

  async load(force = false) {
    if (get().loading) return get().bases;
    if (get().loaded && !force) return get().bases;
    set({ loading: true });
    try {
      const r = await sendCommand("knowledge.list", {});
      const bases = Array.isArray(r.bases) ? (r.bases as KnowledgeBase[]) : [];
      set({ bases, loaded: true, loading: false });
      return bases;
    } catch {
      set({ loading: false });
      return get().bases;
    }
  },

  getBase(id) {
    return get().bases.find((b) => b.id === id);
  },

  async create(name, description = "") {
    const r = await sendCommand("knowledge.create", { name, description });
    const base = r.base && typeof r.base === "object" ? (r.base as KnowledgeBase) : null;
    await get().load(true);
    return base;
  },

  async importFrom(name, source, description = "") {
    const r = await sendCommand("knowledge.import", { name, source, description });
    const base = r.base && typeof r.base === "object" ? (r.base as KnowledgeBase) : null;
    await get().load(true);
    return { base, files: Number(r.files) || 0 };
  },
}));
