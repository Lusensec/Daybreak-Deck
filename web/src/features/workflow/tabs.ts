import { create } from "zustand";

/** 顶部工作流标签（类似浏览器标签页；仅 UI 状态，持久化到 localStorage） */
export interface WorkflowTab {
  id: string;
  name: string;
}

const STORAGE_KEY = "daybreak.workflow.tabs";

interface WorkflowTabsState {
  tabs: WorkflowTab[];
  activeId: string;
  ensure: (id: string, name: string) => void;
  rename: (id: string, name: string) => void;
  close: (id: string) => void;
  setActive: (id: string) => void;
  /** 栏内拖放重排：把 fromId 标签插到 toId 标签的位置（目标右移）；自身/不存在 no-op */
  moveTab: (fromId: string, toId: string) => void;
  /** 关闭除 id 外的全部标签；id 不存在 no-op，激活切到 id */
  closeOthers: (id: string) => void;
  /** 关闭 id 左侧全部标签；id 为第一个或不存在 no-op */
  closeLeft: (id: string) => void;
  /** 关闭 id 右侧全部标签（保留 id）；id 不存在 no-op */
  closeRight: (id: string) => void;
  /** 关闭全部标签，回到空列表 */
  closeAll: () => void;
}

function load(): { tabs: WorkflowTab[]; activeId: string } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { tabs: [], activeId: "" };
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown };
    const tabs = Array.isArray(parsed.tabs)
      ? parsed.tabs
          .filter((t): t is { id: string; name: string } =>
            !!t && typeof (t as { id?: unknown }).id === "string")
          .map((t) => ({ id: String(t.id), name: String(t.name ?? "") }))
      : [];
    const activeId = typeof parsed.activeId === "string" ? parsed.activeId : "";
    return {
      tabs,
      activeId: tabs.some((t) => t.id === activeId) ? activeId : (tabs[0]?.id ?? ""),
    };
  } catch {
    return { tabs: [], activeId: "" };
  }
}

function persist(tabs: WorkflowTab[], activeId: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ tabs, activeId }));
  } catch {
    /* localStorage 不可用时忽略（仅影响下次启动恢复） */
  }
}

export const useWorkflowTabs = create<WorkflowTabsState>((set, get) => {
  const initial = load();
  return {
    tabs: initial.tabs,
    activeId: initial.activeId,

    ensure: (id, name) => {
      if (!id) return;
      const label = name || "未命名工作流";
      const tabs = get().tabs;
      const idx = tabs.findIndex((t) => t.id === id);
      const next = idx >= 0
        ? tabs.map((t) => (t.id === id ? { ...t, name: label } : t))
        : [...tabs, { id, name: label }];
      set({ tabs: next, activeId: id });
      persist(next, id);
    },

    rename: (id, name) => {
      const tabs = get().tabs.map((t) => (t.id === id ? { ...t, name: name || "未命名工作流" } : t));
      set({ tabs });
      persist(tabs, get().activeId);
    },

    close: (id) => {
      const tabs = get().tabs;
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx < 0) return;
      const next = tabs.filter((t) => t.id !== id);
      let activeId = get().activeId;
      if (activeId === id) {
        activeId = next[Math.min(idx, next.length - 1)]?.id ?? "";
      }
      set({ tabs: next, activeId });
      persist(next, activeId);
    },

    setActive: (id) => {
      set({ activeId: id });
      persist(get().tabs, id);
    },

    moveTab: (fromId, toId) => {
      const tabs = get().tabs;
      const from = tabs.findIndex((t) => t.id === fromId);
      const to = tabs.findIndex((t) => t.id === toId);
      if (from < 0 || to < 0 || from === to) return;
      const next = [...tabs];
      const [moved] = next.splice(from, 1);
      // 与动态菜单导航同款插缝：to 为移除前下标，直接在移除后的数组 to 处插入
      next.splice(to, 0, moved);
      set({ tabs: next });
      persist(next, get().activeId);
    },

    closeOthers: (id) => {
      const tabs = get().tabs;
      if (!tabs.some((t) => t.id === id)) return;
      const next = tabs.filter((t) => t.id === id);
      let activeId = get().activeId;
      if (activeId !== id) activeId = id;
      set({ tabs: next, activeId });
      persist(next, activeId);
    },

    closeLeft: (id) => {
      const tabs = get().tabs;
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx <= 0) return; // 第一个标签左边没有可关的
      const next = tabs.filter((_t, i) => i >= idx);
      let activeId = get().activeId;
      if (!next.some((t) => t.id === activeId)) activeId = next[0]?.id ?? "";
      set({ tabs: next, activeId });
      persist(next, activeId);
    },

    closeRight: (id) => {
      const tabs = get().tabs;
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx < 0) return;
      const next = tabs.slice(0, idx + 1);
      let activeId = get().activeId;
      if (!next.some((t) => t.id === activeId)) activeId = id;
      set({ tabs: next, activeId });
      persist(next, activeId);
    },

    closeAll: () => {
      set({ tabs: [], activeId: "" });
      persist([], "");
    },
  };
});

/** 「工作流」入口落点：优先回到上次激活的工作流标签，没有标签（停在列表页）则回列表页 */
export function workflowEntryPath(activeId: string): string {
  return activeId ? `/workflows/${encodeURIComponent(activeId)}` : "/workflows";
}
