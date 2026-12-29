import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import {
  BookOpen,
  Bot,
  ChevronRight,
  FolderOpen,
  GitBranch,
  Globe,
  LayoutDashboard,
  RefreshCw,
  Settings,
} from "lucide-react";
import { sendCommand, useConnStore } from "../services/ws";
import { useSettingsModal } from "../store/settingsModal";
import { useMenuStore } from "../features/menu/store";
import { useBrowserStore, BROWSER_MENU, BROWSER_HOME_NAME } from "../features/browser/store";
import { useWorkflowTabs, workflowEntryPath } from "../features/workflow/tabs";
import { useAgentTabs, agentEntryPath } from "../features/agent/tabs";
import { Badge, Button, Card, EmptyState, PageHeader, Skeleton } from "../ui";
import "./HomePage.css";

/** 首页：工作台总览（桥接状态 / 菜单与工具规模）+ 我的菜单 + 快捷入口。
 *  数据全部来自现有 store（menu.list / app.env），不新增后端接口。 */

interface Shortcut {
  key: string;
  title: string;
  desc: string;
  icon: React.ComponentType<{ size?: number | string }>;
  go: () => void;
}

export function HomePage() {
  const conn = useConnStore((s) => s.status);
  const openSettingsModal = useSettingsModal((s) => s.openModal);
  const navigate = useNavigate();
  const menus = useMenuStore((s) => s.menus);
  const menuLoading = useMenuStore((s) => s.loading);
  const refreshMenus = useMenuStore((s) => s.refresh);
  const online = conn === "online";

  // 固定入口路由（与侧栏一致：工作流 / Agent 回到上次停留页；浏览器指向激活标签）
  const workflowTabId = useWorkflowTabs((s) => s.activeId);
  const agentTabId = useAgentTabs((s) => s.activeId);
  const browserTabs = useBrowserStore((s) => s.tabs);
  const browserActiveId = useBrowserStore((s) => s.activeId);
  const browserTab = browserTabs.find((t) => t.id === browserActiveId) ?? browserTabs[0];
  const browserTo = browserTab
    ? `/browser/${encodeURIComponent(browserTab.menu)}/${encodeURIComponent(browserTab.name)}`
    : `/browser/${encodeURIComponent(BROWSER_MENU)}/${encodeURIComponent(BROWSER_HOME_NAME)}`;

  // 版本号：取后端单一来源 app.env.version（失败静默）
  const [version, setVersion] = useState("");
  useEffect(() => {
    sendCommand("app.env", {})
      .then((r) => {
        const raw = (r as { version?: unknown }).version;
        if (typeof raw !== "string") return;
        const v = raw.replace(/^[vV]/, "").trim();
        if (v) setVersion(v);
      })
      .catch(() => {});
  }, []);

  const navCount = menus.reduce((n, m) => n + m.navigation_bar_name.length, 0);
  const toolCount = menus.reduce((n, m) => n + m.tool_count, 0);

  /** 点菜单卡 → 进入该菜单首个导航的工具画布 */
  function openMenu(name: string, navs: string[]) {
    const st = useMenuStore.getState();
    st.pinMenu(name);
    const nav = navs[0] ?? "首页";
    st.openToolCanvas(name, nav);
    navigate(`/tools/${encodeURIComponent(name)}/${encodeURIComponent(nav)}`);
  }

  const shortcuts: Shortcut[] = [
    { key: "workflows", title: "工作流", desc: "节点编排与画布", icon: GitBranch, go: () => navigate(workflowEntryPath(workflowTabId)) },
    { key: "agents", title: "Agent", desc: "定义库与独立会话", icon: Bot, go: () => navigate(agentEntryPath(agentTabId)) },
    { key: "knowledge", title: "知识库", desc: "知识库管理与文件浏览", icon: BookOpen, go: () => navigate("/knowledge") },
    { key: "browser", title: "浏览器", desc: "内置浏览器标签页", icon: Globe, go: () => navigate(browserTo) },
    { key: "settings", title: "工作台设置", desc: "菜单 / 导航 / 工具 / 快捷键", icon: Settings, go: () => openSettingsModal() },
  ];

  const connText = online
    ? "已连接"
    : conn === "reconnecting"
      ? "重连中"
      : conn === "connecting"
        ? "连接中"
        : "未连接";

  return (
    <div className="home">
      <PageHeader
        icon={<LayoutDashboard size={18} />}
        title="工作台总览"
        description={
          <>
            全部菜单、工具与固定入口一览{version ? <span className="home-ver">v{version}</span> : null}
          </>
        }
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw size={14} className={menuLoading ? "home-spin" : ""} />}
              disabled={menuLoading || !online}
              onClick={() => void refreshMenus()}
            >
              刷新
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<Settings size={14} />}
              onClick={() => openSettingsModal()}
            >
              工作台设置
            </Button>
          </>
        }
      />

      {/* 状态概览：桥接连接 + 菜单 / 导航 / 工具规模 */}
      <div className="home-stats">
        <Card padding="sm" className="home-stat">
          <span className="home-stat__label">桥接状态</span>
          <span className="home-stat__value">
            <Badge tone={online ? "success" : "danger"}>{connText}</Badge>
          </span>
        </Card>
        <Card padding="sm" className="home-stat">
          <span className="home-stat__label">菜单栏</span>
          <span className="home-stat__value">{menus.length}</span>
        </Card>
        <Card padding="sm" className="home-stat">
          <span className="home-stat__label">导航栏</span>
          <span className="home-stat__value">{navCount}</span>
        </Card>
        <Card padding="sm" className="home-stat">
          <span className="home-stat__label">工具</span>
          <span className="home-stat__value">{toolCount}</span>
        </Card>
      </div>

      {/* 我的菜单：config.json 数据驱动，点卡片进入工具画布 */}
      <Card padding="none" className="home-section">
        <div className="home-section__head">
          <span className="home-section__title">
            <FolderOpen size={15} /> 我的菜单
          </span>
          <span className="home-section__hint">来自 config/config.json，点击卡片进入工具画布</span>
        </div>

        {menuLoading && menus.length === 0 ? (
          <div className="home-menus">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} height={60} className="home-menu-skeleton" />
            ))}
          </div>
        ) : menus.length === 0 ? (
          <EmptyState
            icon={<FolderOpen size={20} />}
            title={online ? "暂无自定义菜单" : "菜单列表暂不可用"}
            description={
              online
                ? "在「工作台设置 → 菜单管理」中添加菜单栏，之后会显示在这里。"
                : "桥接服务未连接，连接后可加载菜单与工具列表。"
            }
            action={
              <Button size="sm" variant="secondary" onClick={() => openSettingsModal({ tab: "menus" })}>
                打开菜单管理
              </Button>
            }
          />
        ) : (
          <div className="home-menus">
            {menus.map((m) => (
              <button
                key={m.name}
                type="button"
                className="home-menu-card"
                onClick={() => openMenu(m.name, m.navigation_bar_name)}
                title={m.navigation_bar_name.join(" / ") || "该菜单暂无导航栏"}
              >
                <span className="home-menu-card__icon">
                  <FolderOpen size={16} />
                </span>
                <span className="home-menu-card__body">
                  <span className="home-menu-card__name">
                    <span
                      className="home-menu-card__dot"
                      style={{ background: m.menu_color || "#0f6cbd" }}
                      aria-hidden
                    />
                    {m.name}
                  </span>
                  <span className="home-menu-card__meta">
                    {m.navigation_bar_name.length} 个导航 · {m.tool_count} 个工具
                  </span>
                </span>
                <ChevronRight size={14} className="home-menu-card__caret" aria-hidden />
              </button>
            ))}
          </div>
        )}
      </Card>

      {/* 快捷入口：固定功能页 */}
      <Card padding="none" className="home-section">
        <div className="home-section__head">
          <span className="home-section__title">快捷入口</span>
        </div>
        <div className="home-shortcuts">
          {shortcuts.map((s) => {
            const Icon = s.icon;
            return (
              <button
                key={s.key}
                type="button"
                className="home-shortcut"
                onClick={s.go}
                title={s.desc}
              >
                <span className="home-shortcut__icon"><Icon size={16} /></span>
                <span className="home-shortcut__text">
                  <span className="home-shortcut__title">{s.title}</span>
                  <span className="home-shortcut__desc">{s.desc}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Card>
    </div>
  );
}
