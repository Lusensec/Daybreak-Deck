/** 知识库状态：与 bridge 的 knowledge.list / save / delete RPC 同步。 */
import { create } from "zustand";
import { sendCommand, subscribeEvent } from "../../services/ws";

export interface KnowledgeBase {
  id: string;
  name: string;
  path: string;
  type: "folder" | "file" | string;
  description?: string;
  /** 本地副本（导入到 data/knowledge）：true 时删除可一并清除副本 */
  local?: boolean;
  /** 所属分组（knowledge.group.*） */
  folder_id?: string;
  /** 文件数量（列表卡片展示用） */
  file_count?: number;
  /** 最近更新时间 */
  updated_at?: string;
}

export interface KnowledgeGroup {
  id: string;
  name: string;
  color: string;
  order: number;
  count?: number;
}

interface KnowledgeState {
  bases: KnowledgeBase[];
  loaded: boolean;
  loading: boolean;
  groups: KnowledgeGroup[];
  groupsLoaded: boolean;
  load: (force?: boolean) => Promise<KnowledgeBase[]>;
  getBase: (id: string) => KnowledgeBase | undefined;
  /** 新建空知识库（data/knowledge 下建本地副本目录） */
  create: (name: string, description?: string, folderId?: string) => Promise<KnowledgeBase | null>;
  /** 往已存在的本地知识库追加导入 文件/文件夹/zip（合并，同名覆盖） */
  importInto: (id: string, source: string) => Promise<{ base: KnowledgeBase | null; files: number }>;
  /** 把编辑后的内容写回知识库内文本文件（仅本地库，防越界） */
  saveFile: (id: string, path: string, content: string) => Promise<{ ok: boolean; chars: number }>;
  /** 加载分组列表 */
  loadGroups: (force?: boolean) => Promise<KnowledgeGroup[]>;
  createGroup: (name: string, color?: string) => Promise<KnowledgeGroup | null>;
  renameGroup: (id: string, name: string) => Promise<void>;
  setGroupColor: (id: string, color: string) => Promise<void>;
  reorderGroups: (order: string[]) => Promise<void>;
  deleteGroup: (id: string) => Promise<void>;
  /** 把知识库移动到指定分组（folderId 为空表示未分组） */
  moveToGroup: (id: string, folderId: string) => Promise<void>;
}

function normalizeGroup(raw: unknown): KnowledgeGroup | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const id = String(item.id ?? "");
  if (!id) return null;
  const count = Number(item.count);
  return {
    id,
    name: String(item.name ?? ""),
    color: String(item.color ?? ""),
    order: Number.isFinite(Number(item.order)) ? Number(item.order) : 0,
    ...(item.count === undefined || !Number.isFinite(count) ? {} : { count }),
  };
}

export const useKnowledgeStore = create<KnowledgeState>((set, get) => ({
  bases: [],
  loaded: false,
  loading: false,
  groups: [],
  groupsLoaded: false,

  async load(force = false) {
    if (!force && get().loading) return get().bases;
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

  async create(name, description = "", folderId = "") {
    const r = await sendCommand("knowledge.create", {
      name,
      description,
      folder_id: folderId,
    });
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

  async loadGroups(force = false) {
    if (!force && get().groupsLoaded) return get().groups;
    try {
      const r = await sendCommand("knowledge.group.list", {});
      const raw = Array.isArray(r.groups) ? r.groups : [];
      const groups = raw
        .map(normalizeGroup)
        .filter((g): g is KnowledgeGroup => g !== null);
      set({ groups, groupsLoaded: true });
      return groups;
    } catch {
      return get().groups;
    }
  },

  async createGroup(name, color = "") {
    const r = await sendCommand("knowledge.group.create", { name, color });
    const raw = r.group && typeof r.group === "object" ? r.group : null;
    const group = normalizeGroup(raw);
    await get().loadGroups(true);
    return group;
  },

  async renameGroup(id, name) {
    await sendCommand("knowledge.group.rename", { id, name });
    await get().loadGroups(true);
  },

  async setGroupColor(id, color) {
    await sendCommand("knowledge.group.color", { id, color });
    await get().loadGroups(true);
  },

  async reorderGroups(order) {
    await sendCommand("knowledge.group.reorder", { order });
    await get().loadGroups(true);
  },

  async deleteGroup(id) {
    await sendCommand("knowledge.group.delete", { id });
    await get().loadGroups(true);
    await get().load(true);
  },

  async moveToGroup(id, folderId) {
    await sendCommand("knowledge.move", { id, folder_id: folderId });
    await get().load(true);
    await get().loadGroups(true);
  },
}));

subscribeEvent("knowledge.changed", () => { void useKnowledgeStore.getState().load(true); });
subscribeEvent("knowledge.group.changed", () => { void useKnowledgeStore.getState().loadGroups(true); });
