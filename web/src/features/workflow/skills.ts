/** 本地 Agent Skill 状态：与 bridge 的 skill.list RPC 同步。 */
import { create } from "zustand";
import { sendCommand } from "../../services/ws";

export interface SkillMeta {
  id: string;
  name: string;
  description: string;
  version: string;
  category: string;
  author: string;
  updated_at?: string;
  file_count?: number;
}

export interface SkillDetail extends SkillMeta {
  content: string;
  files: string[];
}

interface SkillState {
  skills: SkillMeta[];
  loaded: boolean;
  loading: boolean;
  load: (force?: boolean) => Promise<SkillMeta[]>;
  getSkill: (id: string) => SkillMeta | undefined;
}

export const useSkillStore = create<SkillState>((set, get) => ({
  skills: [],
  loaded: false,
  loading: false,

  async load(force = false) {
    if (get().loading) return get().skills;
    if (get().loaded && !force) return get().skills;
    set({ loading: true });
    try {
      const r = await sendCommand("skill.list", {});
      const skills = Array.isArray(r.skills) ? (r.skills as SkillMeta[]) : [];
      set({ skills, loaded: true, loading: false });
      return skills;
    } catch {
      set({ loading: false });
      return get().skills;
    }
  },

  getSkill(id) {
    return get().skills.find((s) => s.id === id);
  },
}));
