/** 工作流画布 UI 偏好：底部工具栏位置、缩略图、网格吸附、节点详情框与 Agent 面板宽度。
 *
 * 仅保存在浏览器本地，不进入工作流数据；刷新或重新打开后恢复。
 */
export type WorkflowUiPrefs = {
  toolbarOffset: { x: number; y: number };
  showMiniMap: boolean;
  snap: boolean;
  propsWidth: number;
  agentWidth: number;
};

const STORAGE_KEY = "daybreak.workflow.ui.v1";
export const PROPS_WIDTH_DEFAULT = 320;
export const PROPS_WIDTH_MIN = 268;
export const PROPS_WIDTH_MAX = 620;
export const AGENT_WIDTH_DEFAULT = 380;
export const AGENT_WIDTH_MIN = 320;
export const AGENT_WIDTH_MAX = 760;

const DEFAULT_PREFS: WorkflowUiPrefs = {
  toolbarOffset: { x: 0, y: 0 },
  showMiniMap: false,
  snap: false,
  propsWidth: PROPS_WIDTH_DEFAULT,
  agentWidth: AGENT_WIDTH_DEFAULT,
};

function defaults(): WorkflowUiPrefs {
  return { ...DEFAULT_PREFS, toolbarOffset: { ...DEFAULT_PREFS.toolbarOffset } };
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function clampPropsWidth(value: number): number {
  return Math.min(PROPS_WIDTH_MAX, Math.max(PROPS_WIDTH_MIN, value));
}

export function clampAgentWidth(value: number): number {
  return Math.min(AGENT_WIDTH_MAX, Math.max(AGENT_WIDTH_MIN, value));
}

export function readWorkflowUiPrefs(): WorkflowUiPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults();
    const data = JSON.parse(raw) as Partial<WorkflowUiPrefs> | null;
    if (!data || typeof data !== "object") return defaults();
    const offset = data.toolbarOffset as { x?: unknown; y?: unknown } | undefined;
    return {
      toolbarOffset: { x: num(offset?.x), y: num(offset?.y) },
      showMiniMap: data.showMiniMap === true,
      snap: data.snap === true,
      propsWidth: data.propsWidth == null
        ? PROPS_WIDTH_DEFAULT
        : clampPropsWidth(num(data.propsWidth)),
      agentWidth: data.agentWidth == null
        ? AGENT_WIDTH_DEFAULT
        : clampAgentWidth(num(data.agentWidth)),
    };
  } catch {
    return defaults();
  }
}

export function writeWorkflowUiPrefs(prefs: WorkflowUiPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式或存储不可用时忽略，仅影响下次恢复 */
  }
}

/** 局部更新偏好，避免工具栏、缩略图等写入互相覆盖 */
export function updateWorkflowUiPrefs(patch: Partial<WorkflowUiPrefs>): WorkflowUiPrefs {
  const next = { ...readWorkflowUiPrefs(), ...patch };
  if (patch.propsWidth != null) next.propsWidth = clampPropsWidth(next.propsWidth);
  if (patch.agentWidth != null) next.agentWidth = clampAgentWidth(next.agentWidth);
  writeWorkflowUiPrefs(next);
  return next;
}

/* ------------------------------------------------------------------ *
 * 按工作流的浮层面板位置：详情框 / Agent 框的拖拽坐标。
 * 与上面的全局偏好分开存（每个工作流一套布局），刷新/重开恢复。
 * ------------------------------------------------------------------ */

export type WorkflowPanelLayout = {
  propsOffset: { x: number; y: number };
  agentOffset: { x: number; y: number };
};

const LAYOUT_KEY = "daybreak.workflow.layouts.v1";
type LayoutStore = Record<string, Partial<WorkflowPanelLayout>>;

function readLayoutStore(): LayoutStore {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? (data as LayoutStore) : {};
  } catch {
    return {};
  }
}

function writeLayoutStore(store: LayoutStore): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(store));
  } catch {
    /* 隐私模式 / 存储不可用时忽略，仅影响下次恢复 */
  }
}

function cleanOffset(v: unknown): { x: number; y: number } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const { x, y } = v as { x?: unknown; y?: unknown };
  if (x == null && y == null) return undefined;
  const nx = Number(x);
  const ny = Number(y);
  return {
    x: Number.isFinite(nx) ? nx : 0,
    y: Number.isFinite(ny) ? ny : 0,
  };
}

const ZERO = { x: 0, y: 0 };

/** 读取某工作流的面板位置；未存过或字段缺失回退 {0,0}。 */
export function readWorkflowLayout(wid: string): WorkflowPanelLayout {
  const entry = readLayoutStore()[String(wid)] ?? {};
  return {
    propsOffset: cleanOffset(entry.propsOffset) ?? ZERO,
    agentOffset: cleanOffset(entry.agentOffset) ?? ZERO,
  };
}

/** 局部更新某工作流的面板位置（只写传入的字段，避免互相覆盖）。 */
export function updateWorkflowLayout(wid: string, patch: Partial<WorkflowPanelLayout>): void {
  const store = readLayoutStore();
  const key = String(wid);
  const entry: Partial<WorkflowPanelLayout> = store[key] ?? {};
  if (patch.propsOffset) entry.propsOffset = cleanOffset(patch.propsOffset) ?? ZERO;
  if (patch.agentOffset) entry.agentOffset = cleanOffset(patch.agentOffset) ?? ZERO;
  store[key] = entry;
  writeLayoutStore(store);
}

/** 面板已按 offset 应用后，若越出画布则平移回（纯计算，不改 DOM）。

 *  假定 panelEl 的 transform 已包含当前 offset，测量其实际 rect 与画布对比。
 */
export function clampPanelOffset(
  offset: { x: number; y: number },
  panelEl: HTMLElement | null,
  canvasEl: HTMLElement | null,
): { x: number; y: number } {
  if (!panelEl || !canvasEl) return offset;
  const p = panelEl.getBoundingClientRect();
  const c = canvasEl.getBoundingClientRect();
  let dx = 0;
  let dy = 0;
  if (p.left < c.left) dx = c.left - p.left;
  else if (p.right > c.right) dx = c.right - p.right;
  if (p.top < c.top) dy = c.top - p.top;
  else if (p.bottom > c.bottom) dy = c.bottom - p.bottom;
  if (dx === 0 && dy === 0) return offset;
  return { x: offset.x + dx, y: offset.y + dy };
}
