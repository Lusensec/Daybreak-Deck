/** 工作流画布 UI 偏好：底部工具栏位置、缩略图、网格吸附。
 *
 * 仅保存在浏览器本地，不进入工作流数据；刷新或重新打开后恢复。
 */
export type WorkflowUiPrefs = {
  toolbarOffset: { x: number; y: number };
  showMiniMap: boolean;
  snap: boolean;
};

const STORAGE_KEY = "daybreak.workflow.ui.v1";

const DEFAULT_PREFS: WorkflowUiPrefs = {
  toolbarOffset: { x: 0, y: 0 },
  showMiniMap: false,
  snap: false,
};

function defaults(): WorkflowUiPrefs {
  return { ...DEFAULT_PREFS, toolbarOffset: { ...DEFAULT_PREFS.toolbarOffset } };
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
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
