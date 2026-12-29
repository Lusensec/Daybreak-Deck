/** 固定入口（工作流/Agent/知识库/浏览器）的打开状态管理。
 *  「工作流」为首页锚点，永远不可关闭；其余 4 个可关闭/重开。
 *  localStorage 持久化（与 useAgentTabs / useKnowledgeTabs 同款手写模式），刷新后保留开关状态。 */
import { create } from "zustand";

export type FixedTabKey = "home" | "workflows" | "agents" | "knowledge" | "browser";

export const FIXED_TAB_ORDER: FixedTabKey[] = ["home", "workflows", "agents", "knowledge", "browser"];

const HOME_KEY: FixedTabKey = "workflows"; // 首页锚点，永远保留

const STORAGE_KEY = "daybreak.fixedTabs";

/** 读取持久化的打开状态；非法/缺失时回退为全部打开，锚点强制在列 */
function loadOpen(): FixedTabKey[] {
  const valid = new Set<string>(FIXED_TAB_ORDER);
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [...FIXED_TAB_ORDER];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...FIXED_TAB_ORDER];
    const open = parsed.filter((k): k is FixedTabKey => typeof k === "string" && valid.has(k));
    if (!open.includes(HOME_KEY)) open.push(HOME_KEY);
    // 新加的入口 key 可能不在旧存档里：不影响（openTab 按需重开），保持原样
    return open;
  } catch {
    return [...FIXED_TAB_ORDER];
  }
}

function saveOpen(open: FixedTabKey[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(open));
  } catch {
    /* localStorage 不可用时忽略（仅影响下次启动恢复） */
  }
}

interface FixedTabsState {
  open: FixedTabKey[];
  openTab: (key: FixedTabKey) => void;
  closeTab: (key: FixedTabKey) => void;
  closeOthers: (key: FixedTabKey) => void;
  closeLeft: (key: FixedTabKey) => void;
  closeRight: (key: FixedTabKey) => void;
  closeAll: () => void;
}

export const useFixedTabs = create<FixedTabsState>((set, get) => ({
  open: loadOpen(),

  openTab: (key) =>
    set((s) => {
      if (s.open.includes(key)) return {};
      const next = FIXED_TAB_ORDER.filter((k) => s.open.includes(k) || k === key);
      saveOpen(next);
      return { open: next };
    }),

  closeTab: (key) => {
    if (key === HOME_KEY) return; // 首页不可关
    const next = get().open.filter((k) => k !== key);
    saveOpen(next);
    set({ open: next });
  },

  closeOthers: (key) => {
    const next = get().open.filter((k) => k === key || k === HOME_KEY);
    saveOpen(next);
    set({ open: next });
  },

  closeLeft: (key) => {
    if (key === HOME_KEY) return; // 工作流在最左，左边无标签
    const idx = FIXED_TAB_ORDER.indexOf(key);
    const next = get().open.filter((k) => FIXED_TAB_ORDER.indexOf(k) >= idx || k === HOME_KEY);
    saveOpen(next);
    set({ open: next });
  },

  closeRight: (key) => {
    const idx = FIXED_TAB_ORDER.indexOf(key);
    const next = get().open.filter((k) => FIXED_TAB_ORDER.indexOf(k) <= idx || k === HOME_KEY);
    saveOpen(next);
    set({ open: next });
  },

  closeAll: () => {
    const next = [HOME_KEY];
    saveOpen(next);
    set({ open: next });
  },
}));
