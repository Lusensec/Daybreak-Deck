import { create } from "zustand";

/** 内置浏览器固定菜单名（路由 /browser/:menu/:name 的第一段） */
export const BROWSER_MENU = "浏览器";

/** 浏览器首页标签（固定在标签行首位，不可关闭） */
export const BROWSER_HOME_NAME = "首页";
export const BROWSER_HOME_URL = "https://cn.bing.com/";
export const BROWSER_HOME_ID = `${BROWSER_MENU}::${BROWSER_HOME_NAME}`;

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
  openTab: (menu: string, name: string, url: string, returnTo?: string, profileSuffix?: string) => BrowserTab;
  /** 确保标签存在（不存在则创建），但不改变当前激活标签；供 Agent 专属标签后台使用 */
  ensureTab: (menu: string, name: string, url: string, profileSuffix?: string) => BrowserTab;
  openUrlTab: (url: string, profileSuffix?: string) => BrowserTab;
  /** 外部快照补建标签（browser.tabs.list）：补齐缺失标签 + 回写已知 URL，不改变激活态；
   *  供浮窗（独立 JS 实例）挂载时同步主窗口已开的标签（含 Agent 专属 浏览器::Agent-xxx） */
  importTabs: (items: Array<{ id: string; url: string }>) => void;
  closeTab: (id: string) => { remaining: number; nextId: string };
  /** 批量关闭（右键菜单）：剔除首页标签与不存在的 id；若激活标签在关闭集合内，
   *  切到原位置最靠后的被关标签的下一个剩余标签（没有则前一个），全空则 ""；未关则保持 */
  closeMany: (ids: string[]) => { closed: string[] };
  /** 切换某标签绑定的 profile：销毁旧标签（同 URL 以新/原 profile 后缀重建），激活重建结果；
   *  原生模式下旧宿主随之释放，attach 副作用按新 tab_id 创建指向新 user data folder 的宿主 → 登录态隔离生效 */
  switchTabProfile: (id: string, profileSuffix?: string) => BrowserTab | null;
  setActive: (id: string) => void;
  /** 更新固定「首页」标签的地址（来自通用设置 browser_home_url） */
  setHomeUrl: (url: string) => void;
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

/** 追加 profile 后缀：仅对新建标签生效（已含「·」的 id 不重复追加；shared/空 不传） */
function applyProfileSuffix(id: string, profileSuffix?: string): string {
  if (!profileSuffix) return id;
  if (id.includes("·")) return id;
  return `${id}·${profileSuffix}`;
}

/** 规范化用户/工具填写的地址：补全协议，空值返回空串 */
export function normalizeUrl(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (/^(https?|file|about|data|mailto|ftp):/i.test(s)) return s;
  if (s.startsWith("//")) return `https:${s}`;
  // 本地调试地址默认 http，其它默认 https
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
  return `https://${s}`;
}

/** 浏览器首页标签：固定在标签行首位，不可关闭 */
function makeHomeTab(): BrowserTab {
  return {
    id: BROWSER_HOME_ID,
    menu: BROWSER_MENU,
    name: BROWSER_HOME_NAME,
    url: BROWSER_HOME_URL,
    history: [BROWSER_HOME_URL],
    hIndex: 0,
  };
}

export const useBrowserStore = create<BrowserState>((set, get) => ({
  tabs: [makeHomeTab()],
  activeId: "",
  returnTo: "",

  openTab: (menu, name, url, returnTo, profileSuffix) => {
    url = normalizeUrl(url);
    // 空参数会生成 id 为 "::" 的幽灵标签（顶栏入口指向 /browser/ 且无法关闭对应页面），直接拒绝
    if (!menu || !name || !url) throw new Error("浏览器标签缺少菜单、工具名或 URL");
    const st = get();
    const id = applyProfileSuffix(makeTabId(menu, name), profileSuffix);
    const existing = st.tabs.find((t) => t.id === id);
    // 去重：已存在只激活，不重复添加；若上次停在 about:blank，用工具配置地址恢复
    if (existing) {
      if (!existing.url || existing.url === "about:blank") {
        const history = [url];
        const tabs = st.tabs.map((t) =>
          t.id === id ? { ...t, url, history, hIndex: 0 } : t,
        );
        set({ tabs, activeId: id });
        return { ...existing, url, history, hIndex: 0 };
      }
      if (st.activeId !== id) set({ activeId: id });
      return existing;
    }
    const tab: BrowserTab = { id, menu, name, url, history: [url], hIndex: 0 };
    // 首个标签：记录返回路径（传入优先；否则取当前路径，已在浏览器页则回首页）
    // 首页标签常驻，判定「首个标签」需排除首页标签
    let nextReturnTo = st.returnTo;
    const hasToolTab = st.tabs.some((t) => t.id !== BROWSER_HOME_ID);
    if (!hasToolTab) {
      const fallback = window.location.pathname;
      nextReturnTo = returnTo ?? (fallback.startsWith("/browser") ? "/" : fallback);
    }
    set({ tabs: [...st.tabs, tab], activeId: id, returnTo: nextReturnTo });
    return tab;
  },

  /** 确保标签存在但不改变激活态：Agent 专属标签只在后台同步页面，不抢占用户正在看的标签 */
  ensureTab: (menu, name, url, profileSuffix) => {
    url = normalizeUrl(url);
    if (!menu || !name || !url) throw new Error("浏览器标签缺少菜单、工具名或 URL");
    const st = get();
    const id = applyProfileSuffix(makeTabId(menu, name), profileSuffix);
    const existing = st.tabs.find((t) => t.id === id);
    if (existing) return existing;
    const tab: BrowserTab = { id, menu, name, url, history: [url], hIndex: 0 };
    set({ tabs: [...st.tabs, tab] });
    return tab;
  },

  /** 用当前窗口的新标签页打开任意链接（不绑定具体工具；外部打开走 shell.open_url） */
  openUrlTab: (url, profileSuffix) => {
    url = normalizeUrl(url);
    if (!url) throw new Error("新标签页缺少链接地址");
    const st = get();
    const used = new Set(
      st.tabs.filter((t) => t.menu === BROWSER_MENU).map((t) => t.name),
    );
    let n = 1;
    while (used.has(`新标签页 ${n}`)) n += 1;
    const name = `新标签页 ${n}`;
    const id = applyProfileSuffix(makeTabId(BROWSER_MENU, name), profileSuffix);
    const tab: BrowserTab = {
      id,
      menu: BROWSER_MENU,
      name,
      url,
      history: [url],
      hIndex: 0,
    };
    let nextReturnTo = st.returnTo;
    // 首页标签常驻，判定「首个标签」需排除首页标签
    const hasToolTab = st.tabs.some((t) => t.id !== BROWSER_HOME_ID);
    if (!hasToolTab) {
      const fallback = window.location.pathname;
      nextReturnTo = fallback.startsWith("/browser") ? "/" : fallback;
    }
    set({ tabs: [...st.tabs, tab], activeId: tab.id, returnTo: nextReturnTo });
    return tab;
  },

  closeTab: (id) => {
    const st = get();
    // 首页标签固定在首位，不可关闭
    if (id === BROWSER_HOME_ID) return { remaining: st.tabs.length, nextId: st.activeId };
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

  closeMany: (ids) => {
    const st = get();
    // 剔除首页标签（常驻不可关）与当前不存在的 id
    const closed = st.tabs
      .filter((t) => t.id !== BROWSER_HOME_ID && ids.includes(t.id))
      .map((t) => t.id);
    if (closed.length === 0) return { closed: [] };
    const closedSet = new Set(closed);
    const tabs = st.tabs.filter((t) => !closedSet.has(t.id));
    // 激活标签未被关 → 仅移除标签，激活态不变
    if (!closedSet.has(st.activeId)) {
      set({ tabs });
      return { closed };
    }
    // 激活标签被关 → 找其原位置的下一个剩余标签，没有则前一个；全空则 ""
    let nextId = "";
    const idx = st.tabs.findIndex((t) => t.id === st.activeId);
    if (idx >= 0) {
      for (let i = idx + 1; i < st.tabs.length; i += 1) {
        if (!closedSet.has(st.tabs[i].id)) { nextId = st.tabs[i].id; break; }
      }
      for (let j = idx - 1; !nextId && j >= 0; j -= 1) {
        if (!closedSet.has(st.tabs[j].id)) { nextId = st.tabs[j].id; break; }
      }
    }
    set({ tabs, activeId: nextId });
    return { closed };
  },

  setActive: (id) => set({ activeId: id }),

  /** 外部快照补建（不抢激活态）：浮窗等独立 JS 实例挂载时同步主窗口已开标签 */
  importTabs: (items) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const st = get();
    let tabs = st.tabs;
    let changed = false;
    for (const item of items) {
      const id = String(item?.id ?? "");
      const rawUrl = String(item?.url ?? "");
      if (!id || id === BROWSER_HOME_ID) continue;
      const url = rawUrl ? normalizeUrl(rawUrl) : "";
      const existing = tabs.find((t) => t.id === id);
      if (existing) {
        // 已存在：仅回写更新 URL（保持本地激活/历史不动）
        if (url && existing.url !== url && existing.url !== "about:blank") {
          tabs = tabs.map((t) => (t.id === id ? { ...t, url } : t));
          changed = true;
        }
        continue;
      }
      // 解析 tab id：菜单::名称[·profile]（名称内可能含「·」→ 只切第一个分隔点）
      const sep = id.indexOf("::");
      const menu = sep > 0 ? id.slice(0, sep) : BROWSER_MENU;
      const rest = sep > 0 ? id.slice(sep + 2) : id;
      const dot = rest.indexOf("·");
      const name = dot > 0 ? rest.slice(0, dot) : rest;
      const finalUrl = url || "about:blank";
      tabs = [...tabs, { id, menu, name, url: finalUrl, history: [finalUrl], hIndex: 0 }];
      changed = true;
    }
    if (changed) set({ tabs });
  },


  /** 切换标签的 profile 绑定：以同 menu/name/url 的新后缀身份重建并激活，随后关闭旧标签
   *  （首页标签受常驻规则不可关闭则保留）；原生模式下 attach 副作用按新 tab_id 创建宿主，
   *  后端据此路由到对应 user data folder → 登录态随 profile 切换真正隔离 */
  switchTabProfile: (id, profileSuffix) => {
    const st = get();
    const tab = st.tabs.find((t) => t.id === id);
    if (!tab) return null;
    const nextId = profileSuffix
      ? applyProfileSuffix(makeTabId(tab.menu, tab.name), profileSuffix)
      : makeTabId(tab.menu, tab.name);
    if (nextId === id) return tab;
    // 目标身份已存在（该工具此前已在同 profile 下开过）→ openTab 去重激活即可
    const next = st.openTab(tab.menu, tab.name, tab.url, st.returnTo, profileSuffix);
    st.closeTab(id);
    return next;
  },

  setHomeUrl: (url) => {
    if (!url) return;
    set((st) => ({
      tabs: st.tabs.map((t) =>
        t.id === BROWSER_HOME_ID && t.url !== url
          // 首页地址变更 = 一次全新打开：清空该标签的应用内历史
          ? { ...t, url, history: [url], hIndex: 0 }
          : t,
      ),
    }));
  },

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
