import { sendCommand, subscribeEvent } from "../../services/ws";
import { useBrowserStore } from "../browser/store";
import { useDetachStore, FLOAT_W, FLOAT_H } from "./detachStore";

/**
 * v2.3.2：菜单/导航拖出顶栏后的「脱离」入口。
 *
 * 首选后端原生浮动窗口（bridge/float_service.py，独立 OS 窗口）：
 *  - 能真正拖出主窗口，也不会被主窗口内的原生 WebView2 浏览器遮挡；
 *  - 创建成功后 detachStore 只保留「已脱离」态（native=true），不再渲染 HTML 浮层。
 *
 * 原生窗口不可用（dev / 服务形态 / 非 Windows / 创建失败）时，自动回退到旧的 HTML 浮层，
 * 保证开发与降级路径行为不丢。
 */
export interface FloatSpec {
  /** 唯一标识：菜单=菜单名；导航=`${菜单}::${导航}`；浏览器标签=`browser::${tab.id}`；
   *  工作流标签=`workflow::${id}`；Agent 标签=`agent::${id}`；知识库标签=`knowledge::${id}` */
  key: string;
  label: string;
  kind: "menu" | "nav" | "browser" | "workflow" | "agent" | "knowledge";
  menu: string;
  nav: string;
  /** kind=browser 时的目标网页地址 */
  url?: string;
  /** kind=workflow|agent|knowledge 时的目标实体 ID */
  target?: string;
  /** kind=agent 时主窗口当前活跃会话 id（浮窗经 ?session= 跟随，无快照时冷加载也落在同一会话） */
  session?: string;
  /** 松手处相对主窗口视口的 CSS 坐标 */
  x: number;
  y: number;
  width?: number;
  height?: number;
  /** 主窗口脱离时透传给新浮窗的状态快照（如 Agent 会话最近消息），浮窗首帧读取后避免再拉 */
  handoff?: unknown;
}

/** 拖出脱离：返回 true=原生窗口，false=浮层回退 */
export async function detachToFloat(spec: FloatSpec): Promise<boolean> {
  try {
    await sendCommand(
      "float.create",
      {
        key: spec.key,
        label: spec.label,
        kind: spec.kind,
        menu: spec.menu,
        nav: spec.nav,
        x: spec.x,
        y: spec.y,
        width: spec.width ?? FLOAT_W,
        height: spec.height ?? FLOAT_H,
        url: spec.url ?? "",
        target: spec.target ?? "",
        session: spec.session ?? "",
        handoff: spec.handoff ?? null,
      },
      30000,
    );
    useDetachStore.getState().markNative(spec.key);
    return true;
  } catch {
    // 工作流 / Agent / 知识库页面无法用 HTML 浮层承载（它们依赖路由与完整页面布局），
    // 原生子窗口不可用时直接返回 false，由调用方提示，不落回旧浮层。
    if (spec.kind === "workflow" || spec.kind === "agent" || spec.kind === "knowledge") return false;
    // 回退：在松手处开旧的 HTML 浮层（顶边对齐光标，与 v2.3.1 行为一致）
    useDetachStore.getState().open(spec.key, spec.x - FLOAT_W / 2, spec.y);
    return false;
  }
}

/** 收回已脱离的菜单/导航（原生窗口同时请求后端销毁；float.closed 事件会再做一次幂等清理） */
export function closeFloat(key: string): void {
  const d = useDetachStore.getState().detached[key];
  if (d?.native) {
    void sendCommand("float.close", { key }).catch(() => {});
  }
  useDetachStore.getState().close(key);
}

/** 订阅 `float.closed`（用户在浮窗标题栏点 × / OS 关闭窗口）→ 主窗口收回「已脱离」态 */
export function bindFloatEvents(): () => void {
  return subscribeEvent("float.closed", (p) => {
    const key = String((p as { key?: unknown } | null)?.key ?? "");
    if (key) useDetachStore.getState().close(key);
  });
}

/** 主窗口重载后与后端现存浮窗对齐「已脱离」状态（否则重载会显示为未脱离） */
export async function syncFloats(): Promise<void> {
  try {
    const r = await sendCommand("float.list", {});
    for (const k of (r.keys ?? []) as unknown[]) {
      const key = String(k);
      if (key) useDetachStore.getState().markNative(key);
    }
  } catch {
    /* 非窗口形态 / 桥接未就绪 → 忽略 */
  }
}

/** 浮窗挂载时一次性同步主窗口已开的浏览器标签（含 Agent 专属 浏览器::Agent-xxx 会话）。
 *  浮窗是独立 JS 实例：useBrowserStore 不跨窗口共享，没有该快照浮窗内「看不到」主窗口
 *  Agent 正在操作的标签 → 工作区浏览器回退 about:blank，与真实会话错位。
 *  失败静默（非窗口形态 / 命令未注册），不影响浮窗其余功能 */
export async function syncBrowserTabs(): Promise<void> {
  try {
    const r = await sendCommand("browser.tabs.list", {});
    const tabs = (r.tabs ?? []) as Array<{ id: string; url: string }>;
    useBrowserStore.getState().importTabs(tabs);
  } catch {
    /* 忽略：主窗口尚未开过任何标签 / 桥接未就绪 */
  }
}
