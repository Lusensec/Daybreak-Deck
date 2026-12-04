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
  };
});

/** 「工作流」入口落点：优先回到上次激活的工作流标签，没有标签（停在列表页）则回列表页 */
export function workflowEntryPath(activeId: string): string {
  return activeId ? `/workflows/${encodeURIComponent(activeId)}` : "/workflows";
}
