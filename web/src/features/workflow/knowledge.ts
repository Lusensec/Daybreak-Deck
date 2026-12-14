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
  /** 往已存在的本地知识库追加导入 文件/文件夹/zip（合并，同名覆盖） */
  importInto: (id: string, source: string) => Promise<{ base: KnowledgeBase | null; files: number }>;
  /** 把编辑后的内容写回知识库内文本文件（仅本地库，防越界） */
  saveFile: (id: string, path: string, content: string) => Promise<{ ok: boolean; chars: number }>;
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

  async importInto(id, source) {
    const r = await sendCommand("knowledge.import_into", { id, source });
    const base = r.base && typeof r.base === "object" ? (r.base as KnowledgeBase) : null;
    await get().load(true);
    return { base, files: Number(r.files) || 0 };
  },

  async saveFile(id, path, content) {
    const r = await sendCommand("knowledge.save_file", { id, path, content });
    return { ok: r.ok === true, chars: Number(r.chars) || 0 };
  },
}));
