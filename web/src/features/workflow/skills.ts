/** 本地 Agent Skill 状态：与 bridge 的 skill.list RPC 同步。 */
import { create } from "zustand";
import { sendCommand } from "../../services/ws";

export interface SkillMarketInfo {
  slug: string;
  namespace: string;
  version: string;
  source: string;
  homepage: string;
  publisher: string;
  requires_api_key: boolean;
  installed_at: string;
}

export interface SkillMeta {
  id: string;
  name: string;
  description: string;
  version: string;
  category: string;
  author: string;
  updated_at?: string;
  file_count?: number;
  market?: SkillMarketInfo | null;
}

export interface SkillDetail extends SkillMeta {
  content: string;
  files: string[];
}

/** SkillHub 社区条目（后端 skill.market.* 返回）。 */
export interface MarketSkill {
  id: string;
  slug: string;
  namespace: string;
  name: string;
  description: string;
  version: string;
  category: string;
  author: string;
  icon: string;
  installs: number;
  stars: number;
  source: string;
  namespace_label: string;
  requires_api_key: boolean;
  homepage: string;
}

export type MarketTab = "hot" | "trending" | "featured" | "newest";

export interface MarketInstallPayload {
  slug: string;
  namespace?: string;
  version?: string;
  force?: boolean;
  name?: string;
  summary?: string;
  author?: string;
  homepage?: string;
  requires_api_key?: boolean;
}

export async function listSkillMarket(tab: MarketTab): Promise<MarketSkill[]> {
  const r = await sendCommand("skill.market.list", { tab });
  return Array.isArray(r.skills) ? (r.skills as MarketSkill[]) : [];
}

export async function searchSkillMarket(q: string, limit = 30): Promise<MarketSkill[]> {
  const r = await sendCommand("skill.market.search", { q, limit });
  return Array.isArray(r.skills) ? (r.skills as MarketSkill[]) : [];
}

export async function installSkillMarket(payload: MarketInstallPayload): Promise<SkillDetail | undefined> {
  const body: Record<string, unknown> = { ...payload };
  const r = await sendCommand("skill.market.install", body, 180000);
  return r.skill as SkillDetail | undefined;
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
