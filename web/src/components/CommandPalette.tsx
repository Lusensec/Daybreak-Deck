import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { BookOpen, Bot, CornerDownRight, FolderOpen, GitBranch, Globe, Home, Search, Settings, Wrench } from "lucide-react";
import { useMenuStore } from "../features/menu/store";
import { useBrowserStore, BROWSER_MENU, BROWSER_HOME_NAME } from "../features/browser/store";
import { useWorkflowTabs, workflowEntryPath } from "../features/workflow/tabs";
import { useAgentTabs, agentEntryPath } from "../features/agent/tabs";
import { confirmLeaveWorkflow } from "../features/workflow/store";
import { launchTool } from "../features/browser/launch";
import { useSettingsModal } from "../store/settingsModal";
import { useToastStore } from "./toast";
import "./CommandPalette.css";

/** 命令面板条目：一次「搜索 → 回车」即执行的动作 */
interface PaletteItem {
  id: string;
  group: "页面" | "菜单栏" | "导航栏" | "工具";
  title: string;
  hint?: string;
  icon: ReactNode;
  run: () => void | Promise<void>;
}

const GROUP_ORDER: PaletteItem["group"][] = ["页面", "菜单栏", "导航栏", "工具"];
const MAX_RESULTS = 60;

/**
 * 全局命令面板（Ctrl+K）：
 *  - 数据全部取自现有 store（菜单 / 工具 / 浏览器标签 / 工作流与 Agent 标签），不新增后端接口；
 *  - 键盘：↑↓ / Home / End 选择，Enter 执行，Esc 关闭；焦点归还打开前的元素；
 *  - 菜单 / 导航 / 工具跳转前统一走 confirmLeaveWorkflow（工作流未保存修改保护）。
 */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const menus = useMenuStore((s) => s.menus);
  const toolsMap = useMenuStore((s) => s.tools);
  const browserTabs = useBrowserStore((s) => s.tabs);
  const browserActiveId = useBrowserStore((s) => s.activeId);
  const workflowTabId = useWorkflowTabs((s) => s.activeId);
  const agentTabId = useAgentTabs((s) => s.activeId);

  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 打开：重置查询并聚焦输入框；关闭：把焦点归还给打开前的元素
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    const prev = document.activeElement as HTMLElement | null;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      prev?.focus?.();
    };
  }, [open]);

  // 选中项始终保持在可视区内（列表较长时）
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>('[data-active="1"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  if (!open) return null;

  const close = () => onClose();

  /** 离开工作流编辑页前先确认未保存修改 */
  async function go(path: string) {
    if (!(await confirmLeaveWorkflow())) return;
    navigate(path);
  }

  /** 打开某菜单（可选指定导航）：与侧栏点击行为一致 */
  async function openMenu(menu: string, nav?: string) {
    if (!(await confirmLeaveWorkflow())) return;
    const st = useMenuStore.getState();
    const target = nav ?? st.navForMenu(menu);
    st.openToolCanvas(menu, target);
    navigate(`/tools/${encodeURIComponent(menu)}/${encodeURIComponent(target)}`);
  }

  const browserTab = browserTabs.find((t) => t.id === browserActiveId) ?? browserTabs[0];
  const browserTo = browserTab
    ? `/browser/${encodeURIComponent(browserTab.menu)}/${encodeURIComponent(browserTab.name)}`
    : `/browser/${encodeURIComponent(BROWSER_MENU)}/${encodeURIComponent(BROWSER_HOME_NAME)}`;

  const items: PaletteItem[] = [
    { id: "page:/", group: "页面", title: "首页", hint: "工作台总览", icon: <Home size={15} />, run: () => go("/") },
    { id: "page:workflows", group: "页面", title: "工作流", hint: "节点编排画布", icon: <GitBranch size={15} />, run: () => go(workflowEntryPath(workflowTabId)) },
    { id: "page:agents", group: "页面", title: "Agent", hint: "全局 Agent 定义与会话", icon: <Bot size={15} />, run: () => go(agentEntryPath(agentTabId)) },
    { id: "page:knowledge", group: "页面", title: "知识库", hint: "知识库管理与文件浏览", icon: <BookOpen size={15} />, run: () => go("/knowledge") },
    { id: "page:browser", group: "页面", title: "浏览器", hint: "内置浏览器", icon: <Globe size={15} />, run: () => go(browserTo) },
    {
      id: "page:settings", group: "页面", title: "工作台设置", hint: "通用 / 菜单 / 工具 / 模型",
      icon: <Settings size={15} />,
      run: () => useSettingsModal.getState().openModal(),
    },
  ];

  for (const m of menus) {
    items.push({
      id: `menu:${m.name}`,
      group: "菜单栏",
      title: m.name,
      hint: `${m.navigation_bar_name.length} 个导航 · ${m.tool_count} 个工具`,
      icon: <FolderOpen size={15} />,
      run: () => openMenu(m.name),
    });
    for (const n of m.navigation_bar_name) {
      items.push({
        id: `nav:${m.name}::${n}`,
        group: "导航栏",
        title: n,
        hint: m.name,
        icon: <CornerDownRight size={15} />,
        run: () => openMenu(m.name, n),
      });
    }
  }

  for (const [menu, list] of Object.entries(toolsMap)) {
    for (const tool of list) {
      items.push({
        id: `tool:${menu}::${tool.name}`,
        group: "工具",
        title: tool.name,
        hint: `${menu} / ${tool.nav}${tool.runType ? ` · ${tool.runType}` : ""}`,
        icon: <Wrench size={15} />,
        run: async () => {
          if (!(await confirmLeaveWorkflow())) return;
          useMenuStore.getState().openToolCanvas(menu, tool.nav);
          const toast = useToastStore.getState();
          try {
            const r = await launchTool(menu, tool.name, navigate, { runType: tool.runType, url: tool.path });
            toast.push("ok", r.message);
          } catch (e) {
            toast.push("err", `启动「${tool.name}」失败：${e instanceof Error ? e.message : String(e)}`);
          }
        },
      });
    }
  }

  // 过滤：标题/提示/分组名任一命中；标题前缀命中优先
  const q = query.trim().toLowerCase();
  const filtered = (q
    ? items.filter((it) =>
        `${it.title} ${it.hint ?? ""} ${it.group}`.toLowerCase().includes(q),
      )
    : items
  )
    .sort((a, b) => {
      if (!q) return 0;
      const ap = a.title.toLowerCase().startsWith(q) ? 0 : 1;
      const bp = b.title.toLowerCase().startsWith(q) ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return a.title.length - b.title.length;
    })
    .slice(0, MAX_RESULTS);

  const index = Math.min(active, Math.max(0, filtered.length - 1));

  function runItem(item: PaletteItem) {
    close();
    void item.run();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (!filtered.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((index + 1) % filtered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((index - 1 + filtered.length) % filtered.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(filtered.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      runItem(filtered[index]);
    }
  }

  // 按组渲染（组顺序固定，空组不渲染）
  const groups = GROUP_ORDER
    .map((group) => ({ group, rows: filtered.filter((it) => it.group === group) }))
    .filter((g) => g.rows.length > 0);

  let flatIndex = -1;

  return createPortal(
    <div className="cmd-mask" onMouseDown={close}>
      <div
        className="cmd"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="cmd__head">
          <Search size={15} className="cmd__head-icon" aria-hidden />
          <input
            ref={inputRef}
            className="cmd__input"
            value={query}
            placeholder="搜索菜单、导航、工具或页面…"
            spellCheck={false}
            role="combobox"
            aria-expanded
            aria-controls="cmd-list"
            aria-autocomplete="list"
            aria-activedescendant={filtered[index] ? `cmd-item-${filtered[index].id}` : undefined}
            onChange={(e) => { setQuery(e.target.value); setActive(0); }}
            onKeyDown={onKeyDown}
          />
          <kbd className="ui-kbd">Esc</kbd>
        </div>

        <div className="cmd__list" id="cmd-list" role="listbox" aria-label="命令结果" ref={listRef}>
          {filtered.length === 0 ? (
            <div className="cmd__empty">没有匹配的菜单、导航或工具</div>
          ) : (
            groups.map(({ group, rows }) => (
              <div className="cmd__group" key={group} role="group" aria-label={group}>
                <div className="cmd__group-title">{group}</div>
                {rows.map((item) => {
                  flatIndex += 1;
                  const i = flatIndex;
                  return (
                    <button
                      key={item.id}
                      id={`cmd-item-${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={i === index}
                      data-active={i === index ? "1" : "0"}
                      className={"cmd__item" + (i === index ? " is-active" : "")}
                      onMouseMove={() => { if (i !== index) setActive(i); }}
                      onClick={() => runItem(item)}
                    >
                      <span className="cmd__item-icon" aria-hidden>{item.icon}</span>
                      <span className="cmd__item-title">{item.title}</span>
                      {item.hint ? <span className="cmd__item-hint">{item.hint}</span> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="cmd__foot">
          <span><kbd className="ui-kbd">↑</kbd><kbd className="ui-kbd">↓</kbd> 选择</span>
          <span><kbd className="ui-kbd">Enter</kbd> 打开</span>
          <span><kbd className="ui-kbd">Esc</kbd> 关闭</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
