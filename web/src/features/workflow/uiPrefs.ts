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
