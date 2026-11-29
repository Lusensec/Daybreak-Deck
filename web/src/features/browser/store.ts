import { create } from "zustand";

/** 内置浏览器固定菜单名（路由 /browser/:menu/:name 的第一段） */
export const BROWSER_MENU = "浏览器";

/** 内置浏览器标签页 */
export interface BrowserTab {
  id: string;      // `${menu}::${name}`
  menu: string;
  name: string;
  url: string;
  history: string[];   // 地址栏访问历史（仅记录应用内发起的 URL 跳转）
  hIndex: number;      // 当前处于 history 的下标（后退/前进用）
}

interface BrowserState {
  tabs: BrowserTab[];
  activeId: string;   // "" 表示无激活标签
  returnTo: string;   // 打开第一个标签之前的应用内路径（用于关闭最后一个标签后返回）
  openTab: (menu: string, name: string, url: string, returnTo?: string) => BrowserTab;
  openUrlTab: (url: string) => BrowserTab;
  closeTab: (id: string) => { remaining: number; nextId: string };
  setActive: (id: string) => void;
  /** 地址栏跳转：只改 URL，标签身份（menu/name）不变 */
  updateTabUrl: (id: string, url: string) => void;
  /** 页面自行跳转（网页内点击链接等）后回写真实 URL：只更新地址，不写入应用内历史 */
  syncTabUrl: (id: string, url: string) => void;
  /** 后退 / 前进：delta = -1 / +1（越界不变） */
  goHistory: (id: string, delta: number) => void;
}

/** 标签 id：菜单名不含连续双下划线，工具名在菜单内唯一 → 拼接不会冲突 */
function makeTabId(menu: string, name: string): string {
  return `${menu}::${name}`;
}

export const useBrowserStore = create<BrowserState>((set, get) => ({
  tabs: [],
  activeId: "",
  returnTo: "",

  openTab: (menu, name, url, returnTo) => {
    // 空参数会生成 id 为 "::" 的幽灵标签（顶栏入口指向 /browser/ 且无法关闭对应页面），直接拒绝
    if (!menu || !name || !url) throw new Error("浏览器标签缺少菜单、工具名或 URL");
    const st = get();
    const id = makeTabId(menu, name);
    const existing = st.tabs.find((t) => t.id === id);
    // 去重：已存在只激活，不重复添加
    if (existing) {
      if (st.activeId !== id) set({ activeId: id });
      return existing;
    }
    const tab: BrowserTab = { id, menu, name, url, history: [url], hIndex: 0 };
    // 首个标签：记录返回路径（传入优先；否则取当前路径，已在浏览器页则回首页）
    let nextReturnTo = st.returnTo;
    if (st.tabs.length === 0) {
      const fallback = window.location.pathname;
      nextReturnTo = returnTo ?? (fallback.startsWith("/browser") ? "/" : fallback);
    }
    set({ tabs: [...st.tabs, tab], activeId: id, returnTo: nextReturnTo });
    return tab;
  },

  /** 用当前窗口的新标签页打开任意链接（不绑定具体工具；外部打开走 shell.open_url） */
  openUrlTab: (url) => {
    if (!url) throw new Error("新标签页缺少链接地址");
    const st = get();
    const used = new Set(
      st.tabs.filter((t) => t.menu === BROWSER_MENU).map((t) => t.name),
    );
    let n = 1;
    while (used.has(`新标签页 ${n}`)) n += 1;
    const name = `新标签页 ${n}`;
    const tab: BrowserTab = {
      id: makeTabId(BROWSER_MENU, name),
      menu: BROWSER_MENU,
      name,
      url,
      history: [url],
      hIndex: 0,
    };
    let nextReturnTo = st.returnTo;
    if (st.tabs.length === 0) {
      const fallback = window.location.pathname;
      nextReturnTo = fallback.startsWith("/browser") ? "/" : fallback;
    }
    set({ tabs: [...st.tabs, tab], activeId: tab.id, returnTo: nextReturnTo });
    return tab;
  },

  closeTab: (id) => {
    const st = get();
    const idx = st.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return { remaining: st.tabs.length, nextId: st.activeId };

    const tabs = st.tabs.filter((t) => t.id !== id);
    if (tabs.length === 0) {
      set({ tabs: [], activeId: "" });
      return { remaining: 0, nextId: "" };
    }
    // 关闭的不是激活标签 → 激活态不变
    if (st.activeId !== id) {
      set({ tabs });
      return { remaining: tabs.length, nextId: st.activeId };
    }
    // 关闭的是激活标签 → 优先后一个，否则前一个
    const nextId = (tabs[idx] ?? tabs[idx - 1]).id;
    set({ tabs, activeId: nextId });
    return { remaining: tabs.length, nextId };
  },

  setActive: (id) => set({ activeId: id }),

  updateTabUrl: (id, url) => {
    if (!id || !url) return;
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== id || t.url === url) return t;
        // 新跳转截断「前进」分支，再追加历史
        const history = [...t.history.slice(0, t.hIndex + 1), url];
        return { ...t, url, history, hIndex: history.length - 1 };
      }),
    }));
  },

  syncTabUrl: (id, url) => {
    if (!id || !url) return;
    set((st) => ({
      tabs: st.tabs.map((t) => (t.id === id && t.url !== url ? { ...t, url } : t)),
    }));
  },

  goHistory: (id, delta) => {
    if (!id || !delta) return;
    set((st) => ({
      tabs: st.tabs.map((t) => {
        if (t.id !== id) return t;
        const idx = Math.min(t.history.length - 1, Math.max(0, t.hIndex + delta));
        if (idx === t.hIndex) return t;
        return { ...t, hIndex: idx, url: t.history[idx] };
      }),
    }));
  },
}));
