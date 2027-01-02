import { create } from "zustand";
import { sendCommand, subscribeEvent, genId } from "../../services/ws";
import { confirmChoice } from "../../components/ConfirmDialog";

/** 工作流节点类型（与 bridge/workflow_service.py 的数据模型一致） */
export type WorkflowNodeType =
  | "plugin"
  | "agent"
  | "workflow"
  | "start" | "end" | "tool" | "command" | "http" | "delay"
  | "llm" | "image_ai" | "video_ai" | "audio_ai"
  | "code" | "if" | "error" | "loop" | "batch" | "aggregate" | "async_task" | "fanout"
  | "note"
  | "group"
  | "browser_open" | "browser_wait" | "browser_click" | "browser_input"
  | "browser_extract" | "browser_js" | "browser_screenshot";

export interface WorkflowNode {
  id: string;
  type: string;
  x: number;
  y: number;
  data: Record<string, unknown>;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export interface WorkflowViewport {
  x: number;
  y: number;
  zoom: number;
}

/** 工作流变量：全局变量与画布局部变量共用结构 */
export interface WorkflowVariable {
  name: string;
  type: string;
  value: string;
  description?: string;
}

export interface Workflow {
  version: number;
  /** 文档版本号：每次写入 +1，用于保存时的乐观并发校验 */
  revision: number;
  id: string;
  name: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  viewport: WorkflowViewport;
  /** 画布局部变量（旧工作流缺省时按空数组处理） */
  variables?: WorkflowVariable[];
  /** 分组归属："" = 未分组 */
  folder_id?: string;
  created_at?: string;
  updated_at?: string;
}

export type WorkflowSaveState = "idle" | "saving" | "saved" | "error";

/** 自动保存与手动保存共用串行队列：避免旧快照后完成覆盖新快照 */
let _saveChain: Promise<unknown> = Promise.resolve();

function enqueueSave<T>(task: () => Promise<T>): Promise<T> {
  const next = _saveChain.then(task, task);
  _saveChain = next.then(() => undefined, () => undefined);
  return next;
}

function timeLabel(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** workflow.list 的列表项 */
export interface WorkflowSummary {
  id: string;
  name: string;
  node_count: number;
  /** 分组归属："" = 未分组，否则为分组 id */
  folder_id: string;
  updated_at: string;
}

/** 工作流分组（方案 B）：彩色方块 + 名称 + 数量角标 */
export interface WorkflowGroup {
  id: string;
  name: string;
  color: string;
  order: number;
  count: number;
}

/** 运行/节点状态（与后端 workflow_service.py 一致） */
export type RunStatus =
  | "pending" | "running" | "success" | "failed" | "skipped" | "cancelled";

/** 运行产物：节点输出中的本地文件已归档到 data/runs/<工作流>/<运行>/<节点>/ */
export interface RunArtifact {
  name: string;
  path: string;
  dir: string;
  source: string;
  size: number;
}

/** 单个节点的运行态 */
export interface NodeRunState {
  status: RunStatus;
  input: unknown;
  output: unknown;
  error: unknown;
  logs: string[];
  startedAt?: string;
  finishedAt?: string;
  artifacts: RunArtifact[];
  logPath?: string;
}

/** 运行日志时间线条目 */
export interface RunLogEntry {
  id: string;
  at: string;
  nodeId?: string;
  nodeType?: string;
  nodeStatus?: string;
  level: "info" | "error";
  message: string;
}

/** workflow.status 返回的运行快照 */
export interface WorkflowRunSnapshot {
  run_id: string;
  workflow_id: string;
  status: string;
  started_at?: string;
  finished_at?: string | null;
  nodes?: Record<string, {
    id: string;
    type: string;
    status: string;
    input?: unknown;
    output?: unknown;
    error?: unknown;
    logs?: string[];
    started_at?: string | null;
    finished_at?: string | null;
    artifacts?: unknown;
    log_path?: unknown;
  }>;
  variables?: Record<string, unknown>;
  /** 第二层：暂停状态（paused=true 表示暂停请求生效/已到达暂停闸门） */
  paused?: boolean;
  pause_target?: string | null;
  /** 操作日志（开始/暂停/恢复/取消/结束） */
  operation_log?: Array<Record<string, unknown>>;
  /** 运行时扇出聚合（fanout_id -> 子任务状态与结果汇总） */
  fanouts?: Record<string, {
    fanout_id: string;
    node_id: string;
    mode: string;
    status: string;
    total: number;
    concurrency: number;
    summary?: Record<string, number>;
    children?: Array<Record<string, unknown>>;
  }>;
}

export const RUN_STATUS_LABEL: Record<string, string> = {
  pending: "等待",
  running: "运行中",
  success: "成功",
  failed: "失败",
  skipped: "已跳过",
  cancelled: "已取消",
};

const RUN_STATUSES: string[] = ["pending", "running", "success", "failed", "skipped", "cancelled"];

function normalizeRunStatus(value: unknown, fallback: RunStatus = "pending"): RunStatus {
  const s = String(value ?? "");
  return RUN_STATUSES.includes(s) ? (s as RunStatus) : fallback;
}

function toNodeRunState(raw: {
  status?: unknown;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  logs?: unknown;
  started_at?: unknown;
  finished_at?: unknown;
  artifacts?: unknown;
  log_path?: unknown;
}): NodeRunState {
  return {
    status: normalizeRunStatus(raw.status),
    input: raw.input ?? null,
    output: raw.output ?? null,
    error: raw.error ?? null,
    logs: Array.isArray(raw.logs) ? raw.logs.map(String) : [],
    startedAt: typeof raw.started_at === "string" ? raw.started_at : undefined,
    finishedAt: typeof raw.finished_at === "string" ? raw.finished_at : undefined,
    artifacts: normalizeArtifacts(raw.artifacts),
    logPath: typeof raw.log_path === "string" && raw.log_path ? raw.log_path : undefined,
  };
}

function normalizeArtifacts(value: unknown): RunArtifact[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item) => ({
      name: String(item.name ?? ""),
      path: String(item.path ?? ""),
      dir: String(item.dir ?? ""),
      source: String(item.source ?? ""),
      size: Number(item.size) || 0,
    }))
    .filter((item) => !!item.path);
}

function makeRunLog(
  message: string,
  extra: Partial<Omit<RunLogEntry, "id" | "message">> = {},
): RunLogEntry {
  return {
    id: genId(),
    at: extra.at || new Date().toISOString(),
    level: extra.level ?? "info",
    message,
    nodeId: extra.nodeId,
    nodeType: extra.nodeType,
    nodeStatus: extra.nodeStatus,
  };
}

function runErrorText(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const o = error as Record<string, unknown>;
    const code = typeof o.code === "string" ? o.code : "";
    const message = typeof o.message === "string" ? o.message : "";
    if (code || message) return [code, message].filter(Boolean).join(" · ");
    try { return JSON.stringify(error); } catch { return String(error); }
  }
  return String(error);
}

/** 节点快照每次携带全量 logs：只取上次之后的增量，避免重复刷屏 */
function appendedLines(prev: string[], next: string[]): string[] {
  let i = 0;
  while (i < prev.length && i < next.length && prev[i] === next[i]) i += 1;
  return next.slice(i);
}

function buildRunState(run: WorkflowRunSnapshot): {
  nodeStates: Record<string, NodeRunState>;
  runLogs: RunLogEntry[];
} {
  const nodeStates: Record<string, NodeRunState> = {};
  const runLogs: RunLogEntry[] = [];
  const startedAt = run.started_at || "";
  const total = Object.keys(run.nodes ?? {}).length;
  runLogs.push(makeRunLog(
    `运行开始${total > 0 ? `（共 ${total} 个节点）` : ""}`,
    { at: startedAt, nodeStatus: "running" },
  ));
  for (const [nodeId, raw] of Object.entries(run.nodes ?? {})) {
    const state = toNodeRunState(raw);
    nodeStates[nodeId] = state;
    const level = state.status === "failed" || state.status === "cancelled" ? "error" : "info";
    for (const line of state.logs) {
      if (!line.trim()) continue;
      runLogs.push(makeRunLog(line, {
        at: state.startedAt || startedAt,
        nodeId,
        nodeType: raw.type,
        nodeStatus: state.status,
        level,
      }));
    }
  }
  if (run.finished_at) {
    const status = normalizeRunStatus(run.status, "failed");
    runLogs.push(makeRunLog(`运行结束：${RUN_STATUS_LABEL[status]}`, {
      at: run.finished_at,
      nodeStatus: status,
      level: status === "success" ? "info" : "error",
    }));
  }
  return { nodeStates, runLogs };
}

/** 事件 → 状态：只处理当前工作流；防重入/旧运行事件串扰 */
function handleRunStarted(payload: Record<string, unknown>): void {
  const st = useWorkflowStore.getState();
  const workflowId = String(payload.workflow_id ?? "");
  if (!st.current || workflowId !== st.current.id) return;
  const runId = String(payload.run_id ?? "");
  if (st.runId && runId && runId !== st.runId) return;
  const total = Number(payload.total ?? 0);
  useWorkflowStore.setState({
    runId: runId || st.runId,
    runStatus: "running",
    running: true,
    paused: false,
    nodeStates: {},
    openRunPanels: {},
    runLogs: [makeRunLog(
      `运行开始${total > 0 ? `（共 ${total} 个节点）` : ""}`,
      { nodeStatus: "running" },
    )],
  });
}

function handleRunPaused(payload: Record<string, unknown>): void {
  const st = useWorkflowStore.getState();
  const workflowId = String(payload.workflow_id ?? "");
  if (!st.current || workflowId !== st.current.id) return;
  const runId = String(payload.run_id ?? "");
  if (st.runId && runId && runId !== st.runId) return;
  if (st.runStatus !== "running" && st.runStatus !== "") return;
  useWorkflowStore.setState({ paused: true });
}

function handleRunResumed(payload: Record<string, unknown>): void {
  const st = useWorkflowStore.getState();
  const workflowId = String(payload.workflow_id ?? "");
  if (!st.current || workflowId !== st.current.id) return;
  const runId = String(payload.run_id ?? "");
  if (st.runId && runId && runId !== st.runId) return;
  useWorkflowStore.setState({ paused: false });
}

function handleNodeUpdated(payload: Record<string, unknown>): void {
  const st = useWorkflowStore.getState();
  const workflowId = String(payload.workflow_id ?? "");
  if (!st.current || workflowId !== st.current.id) return;
  const runId = String(payload.run_id ?? "");
  if (st.runId && runId && runId !== st.runId) return;
  const raw = payload.node;
  if (!raw || typeof raw !== "object") return;
  const node = raw as {
    id?: unknown; type?: unknown; status?: unknown;
    input?: unknown; output?: unknown; error?: unknown; logs?: unknown;
    started_at?: unknown; finished_at?: unknown;
  };
  const nodeId = String(node.id ?? "");
  if (!nodeId) return;
  const prev = st.nodeStates[nodeId];
  const next = toNodeRunState(node);
  const level = next.status === "failed" || next.status === "cancelled" ? "error" : "info";
  const logs = appendedLines(prev?.logs ?? [], next.logs)
    .filter((line) => line.trim())
    .map((line) => makeRunLog(line, {
      nodeId,
      nodeType: String(node.type ?? ""),
      nodeStatus: next.status,
      level,
    }));
  const terminal = st.runStatus === "success"
    || st.runStatus === "failed"
    || st.runStatus === "cancelled";
  useWorkflowStore.setState({
    runId: st.runId || runId,
    runStatus: terminal ? st.runStatus : "running",
    running: terminal ? st.running : true,
    nodeStates: { ...st.nodeStates, [nodeId]: next },
    runLogs: [...st.runLogs, ...logs].slice(-2000),
  });
}

function handleRunFinished(payload: Record<string, unknown>): void {
  const st = useWorkflowStore.getState();
  const workflowId = String(payload.workflow_id ?? "");
  if (!st.current || workflowId !== st.current.id) return;
  const runId = String(payload.run_id ?? "");
  if (st.runId && runId && runId !== st.runId) return;
  const status = normalizeRunStatus(payload.status, "failed");
  const error = payload.error;
  const errorText = runErrorText(error);
  const errObj = error && typeof error === "object" ? error as Record<string, unknown> : null;
  const nodeId = errObj && typeof errObj.node_id === "string" ? errObj.node_id : undefined;
  const message = errorText
    ? `运行结束：${RUN_STATUS_LABEL[status]} · ${errorText}`
    : `运行结束：${RUN_STATUS_LABEL[status]}`;
  useWorkflowStore.setState({
    runId: runId || st.runId,
    runStatus: status,
    running: false,
    paused: false,
    runLogs: [...st.runLogs, makeRunLog(message, {
      nodeId,
      nodeStatus: status,
      level: status === "success" ? "info" : "error",
    })].slice(-2000),
  });
}

interface WorkflowStore {
  list: WorkflowSummary[];
  /** 分组注册表（方案 B）；未分组 = folder_id 为空 */
  groups: WorkflowGroup[];
  current: Workflow | null;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  /** 自动保存状态（工具栏展示；saving 时不禁用运行按钮） */
  saveState: WorkflowSaveState;
  lastSavedAt: string;
  saveError: string;
  /** 修改版本号：保存期间有新修改时，成功后仍保留 dirty */
  revision: number;
  /** 外部更新重载计数：变化时编辑页重新挂载并读取最新画布 */
  reloadToken: number;
  /** 外部文档同步计数：变化时编辑器就地同步 nodes/edges，不重挂 */
  syncToken: number;
  /** 非空表示检测到并发修改，需要用户选择载入最新或覆盖 */
  conflict: string;
  /** 最近一次操作/校验的错误（列表页与编辑页共用展示） */
  errors: string[];
  /** 当前/最近一次运行 */
  runId: string | null;
  runStatus: RunStatus | "";
  nodeStates: Record<string, NodeRunState>;
  runLogs: RunLogEntry[];
  running: boolean;
  /** 运行暂停态：true = 已请求暂停/正在暂停闸门等待恢复 */
  paused: boolean;
  /** 各节点运行详情框展开态（跨节点 z-index 联动；瞬时 UI 状态，不持久化） */
  openRunPanels: Record<string, boolean>;

  loadList: () => Promise<void>;
  /** 加载分组注册表（workflow.group.list） */
  loadGroups: () => Promise<void>;
  /** 新建分组（含颜色） */
  createGroup: (name: string, color?: string) => Promise<boolean>;
  /** 重命名 / 改色 / 删除分组（删除仅把成员移回未分组，不删工作流） */
  renameGroup: (id: string, name: string) => Promise<boolean>;
  setGroupColor: (id: string, color: string) => Promise<boolean>;
  deleteGroup: (id: string) => Promise<boolean>;
  /** 按给定 id 顺序重排分组（走 workflow.group.reorder；失败回滚本地顺序） */
  reorderGroups: (orderedIds: string[]) => Promise<boolean>;
  /** 把工作流移入某分组（"" = 未分组），走 workflow.get → workflow.save */
  moveWorkflowToGroup: (id: string, gid: string) => Promise<boolean>;
  open: (id: string) => Promise<Workflow | null>;
  create: (name: string) => Promise<Workflow | null>;
  rename: (id: string, name: string) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  /** 保存当前工作流（可合并画布最新 nodes/edges/viewport/name/variables）；
   *  force=true 时跳过 revision 校验，用当前画布覆盖外部修改 */
  saveCurrent: (
    patch?: Partial<Pick<Workflow, "name" | "nodes" | "edges" | "viewport" | "variables">>,
    opts?: { force?: boolean },
  ) => Promise<boolean>;
  /** 静默自动保存：不广播、不刷新列表，允许编辑中间态 */
  autoSaveCurrent: (patch?: Partial<Pick<Workflow, "name" | "nodes" | "edges" | "viewport" | "variables">>) => Promise<boolean>;
  /** 丢弃本地编辑并载入磁盘上的最新版本（重新挂载编辑器） */
  reloadCurrent: () => Promise<boolean>;
  /** 拉取磁盘最新版本但不重挂编辑器，由编辑器按 revision 增量同步 */
  refreshCurrent: () => Promise<boolean>;
  /** 直接应用一份服务端返回的工作流文档（Agent 应用/撤销后使用） */
  applyWorkflowDocument: (workflow: Workflow) => void;
  clearConflict: () => void;
  /** 等待排队中的保存全部完成（不发起新保存） */
  waitForSaveIdle: () => Promise<void>;
  /** 调用后端图校验（check_tools=true；工具引用失效也会被指出） */
  validateCurrent: (workflow?: Workflow) => Promise<string[]>;
  /** 启动运行：先清空上一轮状态，返回是否成功拿到 run 任务；inputs 为开始节点运行参数 */
  startRun: (id: string, inputs?: Record<string, string>) => Promise<boolean>;
  /** 请求停止当前运行（实际结束以 workflow.run.finished 为准） */
  stopRun: () => Promise<void>;
  /** 请求暂停当前运行（在下一个节点边界/暂停闸门生效） */
  pauseRun: () => Promise<void>;
  /** 恢复已暂停的运行 */
  resumeRun: () => Promise<void>;
  /** 页面加载/切换工作流时恢复最近一次运行状态 */
  loadLatestRun: (id: string) => Promise<void>;
  setCurrent: (workflow: Workflow | null) => void;
  markDirty: () => void;
  /** 展开/收起某节点的运行详情框（跨节点 z-index 联动用） */
  toggleRunPanel: (nodeId: string) => void;
  setRunPanelOpen: (nodeId: string, open: boolean) => void;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function errorCode(e: unknown): string {
  if (!e || typeof e !== "object") return "";
  return String((e as { code?: unknown }).code ?? "");
}

const CONFLICT_MESSAGE =
  "工作流已在其他窗口或 Agent 中被修改。请载入最新版本，或用当前画布覆盖。";

/** 自己写入后预期的 revision：用于识别并忽略自己的 workflow.changed 事件 */
let _selfWriteRevision: number | null = null;

/** 后端数据归一化：缺字段时补默认值，避免画布拿到 undefined 崩溃 */
export function normalizeWorkflow(raw: Workflow): Workflow {
  return {
    version: Number(raw?.version ?? 1),
    revision: Math.max(1, Number(raw?.revision ?? 1) || 1),
    id: String(raw?.id ?? ""),
    name: String(raw?.name ?? ""),
    nodes: (Array.isArray(raw?.nodes) ? raw.nodes : []).map((n) => ({
      id: String(n.id ?? ""),
      type: String(n.type ?? ""),
      x: Number(n.x ?? 0),
      y: Number(n.y ?? 0),
      data: (n.data && typeof n.data === "object" ? n.data : {}) as Record<string, unknown>,
    })),
    edges: (Array.isArray(raw?.edges) ? raw.edges : []).map((e, i) => {
      const source = String(e.source ?? "");
      const target = String(e.target ?? "");
      const sourceHandle = e.sourceHandle == null ? undefined : String(e.sourceHandle);
      const targetHandle = e.targetHandle == null ? undefined : String(e.targetHandle);
      return {
        // 兼容旧数据：缺 id 时生成稳定且唯一的边 id，避免重复 key
        id: String(e.id ?? "") || `${source}->${target}:${sourceHandle ?? ""}:${i}`,
        source,
        target,
        sourceHandle,
        targetHandle,
      };
    }),
    viewport: {
      x: Number(raw?.viewport?.x ?? 0),
      y: Number(raw?.viewport?.y ?? 0),
      zoom: Number(raw?.viewport?.zoom ?? 1),
    },
    variables: (Array.isArray(raw?.variables) ? raw.variables : [])
      .filter((v): v is WorkflowVariable => !!v && typeof v === "object")
      .map((v) => ({
        name: String(v.name ?? ""),
        type: String(v.type ?? "string") || "string",
        value: String(v.value ?? ""),
        description: String(v.description ?? ""),
      })),
    created_at: raw?.created_at,
    updated_at: raw?.updated_at,
  };
}

export const useWorkflowStore = create<WorkflowStore>((set, get) => ({
  list: [],
  groups: [],
  current: null,
  loading: false,
  saving: false,
  dirty: false,
  saveState: "idle",
  lastSavedAt: "",
  saveError: "",
  revision: 0,
  reloadToken: 0,
  syncToken: 0,
  conflict: "",
  errors: [],
  runId: null,
  runStatus: "",
  nodeStates: {},
  runLogs: [],
  running: false,
  paused: false,
  openRunPanels: {},

  loadList: async () => {
    set({ loading: true });
    try {
      const r = await sendCommand("workflow.list", {});
      const list = (Array.isArray(r.workflows) ? r.workflows : []) as WorkflowSummary[];
      set({ list, loading: false });
    } catch (e) {
      set({ loading: false, errors: [`加载工作流列表失败：${errorText(e)}`] });
    }
  },

  loadGroups: async () => {
    try {
      const r = await sendCommand("workflow.group.list", {});
      const raw = (Array.isArray(r.groups) ? r.groups : []) as Partial<WorkflowGroup>[];
      const groups = raw.map((g) => ({
        id: String(g.id ?? ""),
        name: String(g.name ?? ""),
        color: String(g.color ?? ""),
        order: Number(g.order) || 0,
        count: Number(g.count) || 0,
      })).filter((g) => g.id);
      set({ groups });
    } catch {
      set({ groups: [] });
    }
  },

  createGroup: async (name, color = "") => {
    try {
      await sendCommand("workflow.group.create", { name, color });
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  renameGroup: async (id, name) => {
    try {
      await sendCommand("workflow.group.rename", { id, name });
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  setGroupColor: async (id, color) => {
    try {
      await sendCommand("workflow.group.color", { id, color });
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  reorderGroups: async (orderedIds) => {
    const prev = get().groups;
    const pos = new Map(orderedIds.map((id, i) => [id, i]));
    const optimistic = [...prev].sort(
      (a, b) => (pos.get(a.id) ?? orderedIds.length) - (pos.get(b.id) ?? orderedIds.length),
    );
    set({ groups: optimistic });
    try {
      await sendCommand("workflow.group.reorder", { order: orderedIds });
      await get().loadGroups();
      return true;
    } catch (e) {
      set({ groups: prev, errors: [`分组排序失败：${errorText(e)}`] });
      return false;
    }
  },

  deleteGroup: async (id) => {
    try {
      await sendCommand("workflow.group.delete", { id });
      // 成员已移回未分组：本地同步 folder_id 并重载列表 + 分组
      const list = get().list.map((w) => (w.folder_id === id ? { ...w, folder_id: "" } : w));
      set({ list });
      await Promise.all([get().loadGroups(), get().loadList()]);
      return true;
    } catch {
      return false;
    }
  },

  moveWorkflowToGroup: async (id, gid) => {
    try {
      const r = await sendCommand("workflow.get", { id });
      const wf = normalizeWorkflow(r.workflow as Workflow);
      await sendCommand("workflow.save", {
        workflow: { ...wf, folder_id: gid },
        expected_revision: wf.revision,
      });
      const list = get().list.map((w) => (w.id === id ? { ...w, folder_id: gid } : w));
      set({ list });
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  open: async (id) => {
    set({ errors: [] });
    try {
      const r = await sendCommand("workflow.get", { id });
      const wf = normalizeWorkflow(r.workflow as Workflow);
      set({
        current: wf, dirty: false, revision: 0, saveState: "idle",
        lastSavedAt: "", saveError: "", conflict: "",
        reloadToken: get().reloadToken + 1,
      });
      return wf;
    } catch (e) {
      set({ current: null, errors: [`打开工作流失败：${errorText(e)}`] });
      return null;
    }
  },

  create: async (name) => {
    try {
      const r = await sendCommand("workflow.create", { name: name.trim() });
      const wf = normalizeWorkflow(r.workflow as Workflow);
      set({
        current: wf, dirty: false, revision: 0, saveState: "idle",
        lastSavedAt: "", saveError: "", errors: [], conflict: "",
        reloadToken: get().reloadToken + 1,
      });
      await get().loadList();
      return wf;
    } catch (e) {
      set({ errors: [`新建工作流失败：${errorText(e)}`] });
      return null;
    }
  },

  rename: async (id, name) => {
    try {
      const cur = get().current;
      if (cur && cur.id === id) _selfWriteRevision = (cur.revision || 1) + 1;
      const r = await sendCommand("workflow.rename", { id, name: name.trim() });
      _selfWriteRevision = null;
      if (cur && cur.id === id) {
        set({
          current: {
            ...cur,
            name: name.trim(),
            revision: Math.max(1, Number(r.revision ?? cur.revision) || 1),
          },
        });
      }
      await get().loadList();
      return true;
    } catch (e) {
      set({ errors: [`重命名失败：${errorText(e)}`] });
      return false;
    }
  },

  remove: async (id) => {
    try {
      await sendCommand("workflow.delete", { id });
      if (get().current?.id === id) {
        set({
          current: null, dirty: false, revision: 0, saveState: "idle",
          lastSavedAt: "", saveError: "", conflict: "",
        });
      }
      await get().loadList();
      return true;
    } catch (e) {
      set({ errors: [`删除失败：${errorText(e)}`] });
      return false;
    }
  },

  saveCurrent: (patch, opts) => {
    const cur = get().current;
    if (!cur) return Promise.resolve(false);
    const wid = cur.id;
    const rev = get().revision;
    const workflow: Workflow = { ...cur, ...(patch ?? {}) };
    set({ saving: true, saveState: "saving", errors: [], saveError: "", conflict: "" });
    return enqueueSave(async () => {
      // 期望版本在真正执行时读取：前一笔保存成功后 revision 已更新；
      // 若期间被外部写入，store 不会更新 revision，CAS 会如实报冲突。
      if (get().conflict && !opts?.force) {
        set({ saving: false, saveState: "error" });
        return false;
      }
      set({ saving: true, saveState: "saving", saveError: "" });
      try {
        const expected = opts?.force ? undefined : get().current?.revision;
        _selfWriteRevision = typeof expected === "number" ? expected + 1 : null;
        const r = await sendCommand("workflow.save", {
          workflow,
          expected_revision: expected,
        });
        _selfWriteRevision = null;
        const saved = normalizeWorkflow(r.workflow as Workflow);
        const now = get();
        if (now.current?.id === wid) {
          set({
            current: saved,
            dirty: now.revision !== rev,
            saving: false,
            saveState: "saved",
            lastSavedAt: timeLabel(),
            saveError: "",
            conflict: "",
          });
        } else {
          set({ saving: false });
        }
        await get().loadList();
        return true;
      } catch (e) {
        _selfWriteRevision = null;
        const msg = `保存失败：${errorText(e)}`;
        const conflict = errorCode(e) === "WORKFLOW_CONFLICT" ? CONFLICT_MESSAGE : "";
        set({
          saving: false,
          saveState: "error",
          saveError: msg,
          errors: [msg],
          ...(conflict ? { conflict } : {}),
        });
        return false;
      }
    });
  },

  autoSaveCurrent: (patch) => {
    const cur = get().current;
    if (!cur) return Promise.resolve(false);
    // 已进入冲突状态：停止自动重试，等用户选择载入最新或覆盖
    if (get().conflict) return Promise.resolve(false);
    const wid = cur.id;
    const rev = get().revision;
    const workflow: Workflow = { ...cur, ...(patch ?? {}) };
    return enqueueSave(async () => {
      if (get().conflict) return false;
      set({ saveState: "saving", saveError: "" });
      try {
        const r = await sendCommand("workflow.autosave", {
          workflow,
          expected_revision: get().current?.revision,
        });
        const now = get();
        const curNow = now.current;
        if (curNow && curNow.id === wid) {
          set({
            current: {
              ...curNow,
              updated_at: String(r.updated_at ?? curNow.updated_at ?? ""),
              revision: Math.max(1, Number(r.revision ?? curNow.revision) || 1),
            },
            dirty: now.revision !== rev,
            saveState: "saved",
            lastSavedAt: timeLabel(),
            saveError: "",
          });
        }
        return true;
      } catch (e) {
        const now = get();
        const msg = errorText(e);
        const conflict = errorCode(e) === "WORKFLOW_CONFLICT" ? CONFLICT_MESSAGE : "";
        if (now.current?.id === wid) {
          set({
            saveState: "error",
            saveError: msg,
            ...(conflict ? { conflict } : {}),
          });
        }
        return false;
      }
    });
  },

  reloadCurrent: async () => {
    const cur = get().current;
    if (!cur) return false;
    try {
      const r = await sendCommand("workflow.get", { id: cur.id });
      const wf = normalizeWorkflow(r.workflow as Workflow);
      set({
        current: wf,
        dirty: false,
        revision: 0,
        saveState: "idle",
        lastSavedAt: "",
        saveError: "",
        conflict: "",
        reloadToken: get().reloadToken + 1,
      });
      return true;
    } catch (e) {
      set({ errors: [`重新载入失败：${errorText(e)}`] });
      return false;
    }
  },

  refreshCurrent: async () => {
    const cur = get().current;
    if (!cur) return false;
    try {
      const r = await sendCommand("workflow.get", { id: cur.id });
      const wf = normalizeWorkflow(r.workflow as Workflow);
      if (get().current?.id !== cur.id) return false;
      get().applyWorkflowDocument(wf);
      return true;
    } catch (e) {
      set({ errors: [`同步最新版本失败：${errorText(e)}`] });
      return false;
    }
  },

  applyWorkflowDocument: (workflow) => set({
    current: workflow,
    dirty: false,
    revision: 0,
    saveState: "saved",
    lastSavedAt: timeLabel(),
    saveError: "",
    conflict: "",
    // 只通知编辑器就地同步，不触发重新挂载
    syncToken: get().syncToken + 1,
  }),

  clearConflict: () => set({ conflict: "" }),

  waitForSaveIdle: async () => {
    let tail = _saveChain;
    await tail.catch(() => undefined);
    while (tail !== _saveChain) {
      tail = _saveChain;
      await tail.catch(() => undefined);
    }
  },

  validateCurrent: async (workflow) => {
    const target = workflow ?? get().current;
    if (!target) return ["当前没有打开的工作流"];
    try {
      const r = await sendCommand("workflow.validate", { workflow: target });
      // 校验结果由调用方以右上角 toast 详情展示，不写入 errors（避免画布顶部再出现红色面板）
      return (Array.isArray(r.errors) ? r.errors : []).map(String);
    } catch (e) {
      return [`校验失败：${errorText(e)}`];
    }
  },

  startRun: async (id, inputs) => {
    if (get().running) return false;
    // 运行开始清空上一轮状态；节点默认回到等待
    set({
      runId: null,
      runStatus: "running",
      nodeStates: {},
      openRunPanels: {},
      runLogs: [],
      running: true,
      paused: false,
      errors: [],
    });
    try {
      const r = await sendCommand("workflow.run", { id, inputs: inputs ?? {} });
      const runId = String(r.run_id ?? "");
      if (runId) set({ runId });
      return true;
    } catch (e) {
      const msg = `启动运行失败：${errorText(e)}`;
      set({
        running: false,
        runStatus: "failed",
        errors: [msg],
        runLogs: [...get().runLogs, makeRunLog(msg, {
          level: "error",
          nodeStatus: "failed",
        })],
      });
      return false;
    }
  },

  stopRun: async () => {
    const { runId, running } = get();
    if (!runId || !running) return;
    try {
      await sendCommand("workflow.cancel", { run_id: runId });
      set({
        runLogs: [...get().runLogs, makeRunLog("已请求停止运行", {
          nodeStatus: "cancelled",
        })],
      });
    } catch (e) {
      set({ errors: [`停止运行失败：${errorText(e)}`] });
    }
  },

  pauseRun: async () => {
    const { runId, running, paused } = get();
    if (!runId || !running || paused) return;
    try {
      await sendCommand("workflow.pause", { run_id: runId });
      set({
        paused: true,
        runLogs: [...get().runLogs, makeRunLog("已请求暂停运行（当前节点结束后暂停）", {
          nodeStatus: "running",
        })].slice(-2000),
      });
    } catch (e) {
      set({ errors: [`暂停运行失败：${errorText(e)}`] });
    }
  },

  resumeRun: async () => {
    const { runId, running, paused } = get();
    if (!runId || !running || !paused) return;
    try {
      await sendCommand("workflow.resume", { run_id: runId });
      set({
        paused: false,
        runLogs: [...get().runLogs, makeRunLog("已恢复运行", {
          nodeStatus: "running",
        })].slice(-2000),
      });
    } catch (e) {
      set({ errors: [`恢复运行失败：${errorText(e)}`] });
    }
  },

  loadLatestRun: async (id) => {
    const before = get();
    if (!before.current || before.current.id !== id) return;
    // 切换工作流时先清掉上一份状态：旧工作流可能仍在后台运行，但不能显示在新页面上
    set({ runId: null, runStatus: "", nodeStates: {}, openRunPanels: {}, runLogs: [], running: false, paused: false });
    try {
      const r = await sendCommand("workflow.status", { id });
      const st = get();
      // 期间已经开始新运行 / 切换了工作流：不要用旧快照覆盖
      if (st.running) return;
      if (!st.current || st.current.id !== id) return;
      const run = (r.run ?? null) as WorkflowRunSnapshot | null;
      if (!run) {
        // 等待期间已经收到运行事件：保留实时状态
        if (st.runId) return;
        set({ runId: null, runStatus: "", nodeStates: {}, openRunPanels: {}, runLogs: [], running: false, paused: false });
        return;
      }
      const runId = String(run.run_id ?? "");
      if (st.runId && runId && st.runId !== runId) return;
      // 同一运行已通过事件进入终态：避免用较早的快照回退状态
      const terminal = st.runStatus === "success"
        || st.runStatus === "failed"
        || st.runStatus === "cancelled";
      if (st.runId === runId && terminal) return;
      const { nodeStates, runLogs } = buildRunState(run);
      const status = normalizeRunStatus(run.status, "failed");
      set({
        runId,
        runStatus: status,
        nodeStates,
        openRunPanels: {},
        runLogs,
        running: status === "running",
        paused: status === "running" && Boolean(run.paused),
      });
    } catch (e) {
      set({ errors: [`加载运行状态失败：${errorText(e)}`] });
    }
  },

  setCurrent: (workflow) => set({
    current: workflow, dirty: false, revision: 0, saveState: "idle",
    lastSavedAt: "", saveError: "", conflict: "",
    reloadToken: get().reloadToken + 1,
  }),

  markDirty: () => set((s) => ({ dirty: true, revision: s.revision + 1 })),

  toggleRunPanel: (nodeId) =>
    set((s) => ({ openRunPanels: { ...s.openRunPanels, [nodeId]: !s.openRunPanels[nodeId] } })),
  setRunPanelOpen: (nodeId, open) =>
    set((s) => ({ openRunPanels: { ...s.openRunPanels, [nodeId]: open } })),
}));

/** 编辑页注册的「用画布最新状态保存」实现：画布节点/连线在编辑页本地 state，
 *  store 里的 current 可能落后，离开确认的「保存跳转」必须走这里。 */
let _canvasSaver: (() => Promise<boolean>) | null = null;
/** 编辑页注册的静默自动保存实现：离开前先尝试落盘，成功则不再打断用户 */
let _canvasAutoSaver: (() => Promise<boolean>) | null = null;

/** 编辑页挂载时注册、卸载时传 null 注销 */
export function setWorkflowCanvasSaver(fn: (() => Promise<boolean>) | null): void {
  _canvasSaver = fn;
}

/** 注册静默自动保存器（离开守卫优先使用） */
export function setWorkflowCanvasAutoSaver(fn: (() => Promise<boolean>) | null): void {
  _canvasAutoSaver = fn;
}

/** 编辑页挂载时注册的「更新画布节点 data」实现：供 note 卡片就地编辑 / 换色使用。
 *  画布 nodes 在编辑页本地 state，note 卡片无法直接拿到 setNodes，故走此注册器。 */
let _nodeDataUpdater: ((nodeId: string, patch: Record<string, unknown>) => void) | null = null;

/** 注册节点数据更新器（画布挂载时调用；卸载时传 null 注销） */
export function setWorkflowNodeDataUpdater(
  fn: ((nodeId: string, patch: Record<string, unknown>) => void) | null,
): void {
  _nodeDataUpdater = fn;
}

/** 调用已注册的节点数据更新器（无注册器时为 no-op） */
export function patchWorkflowNodeData(nodeId: string, patch: Record<string, unknown>): void {
  if (_nodeDataUpdater) _nodeDataUpdater(nodeId, patch);
}

/**
 * 离开工作流前的未保存修改守卫：
 *  - 无修改：等待排队中的自动保存完成后直接离开；
 *  - 有修改：先尝试静默自动保存，成功则直接离开；
 *  - 自动保存失败时才弹确认框：
 *    「继续编辑」停留、「放弃修改」清除 dirty、「保存跳转」严格保存后跳转。
 * 顶栏/侧栏/动态菜单等所有离开工作流编辑页的入口在跳转前都调用它。
 */
export async function confirmLeaveWorkflow(): Promise<boolean> {
  const { dirty, current } = useWorkflowStore.getState();
  if (!current) return true;
  if (!dirty) {
    await useWorkflowStore.getState().waitForSaveIdle();
    return true;
  }
  if (_canvasAutoSaver) {
    const ok = await _canvasAutoSaver();
    if (ok && !useWorkflowStore.getState().dirty) return true;
  }
  const choice = await confirmChoice({
    title: "放弃未保存的修改？",
    message: "当前工作流有未保存的修改，继续操作后这些修改会丢失。",
    danger: true,
    confirmText: "放弃修改",
    cancelText: "继续编辑",
    saveText: "保存跳转",
  });
  if (choice === "cancel") return false;
  if (choice === "save") {
    // 画布 nodes/edges 在编辑页本地 state，必须由编辑页注册的保存器取最新值
    const saved = _canvasSaver ? await _canvasSaver() : await useWorkflowStore.getState().saveCurrent();
    return saved;
  }
  useWorkflowStore.setState({ dirty: false });
  return true;
}

let _workflowBound = false;

/** 订阅 workflow.changed：刷新列表，并处理其他窗口 / Agent 对当前工作流的写入。
 *  - 当前画布干净：自动载入最新版本（编辑页按 reloadToken 重新挂载）；
 *  - 当前画布有未保存修改：只标记冲突，由用户选择载入最新或覆盖。
 */
export function bindWorkflowEvents(): () => void {
  if (_workflowBound) return () => {};
  _workflowBound = true;
  const unsubscribe = subscribeEvent("workflow.changed", (payload) => {
    void useWorkflowStore.getState().loadList();

    const p = (payload ?? {}) as Record<string, unknown>;
    const id = String(p.id ?? "");
    const incoming = Number(p.revision ?? 0);
    const st = useWorkflowStore.getState();
    if (!st.current || st.current.id !== id) return;
    // 自己保存后 store 已更新到同一 revision，事件不会再次触发重载
    if (!incoming || incoming <= (st.current.revision || 1)) return;
    // 自己的保存可能在 ack 之前就收到广播：按预期 revision 识别并忽略，避免误报冲突
    if (_selfWriteRevision !== null && incoming === _selfWriteRevision) {
      _selfWriteRevision = null;
      return;
    }

    // 只有本地有未保存修改时才需要用户决策；否则直接载入最新版本
    if (st.dirty) {
      if (!st.conflict) useWorkflowStore.setState({ conflict: CONFLICT_MESSAGE });
      return;
    }

    void (async () => {
      await useWorkflowStore.getState().waitForSaveIdle();
      const after = useWorkflowStore.getState();
      if (!after.current || after.current.id !== id) return;
      if (after.dirty) {
        if (!after.conflict) useWorkflowStore.setState({ conflict: CONFLICT_MESSAGE });
        return;
      }
      // 不重挂编辑器：Agent 面板与聊天记录保持，画布按 revision 增量同步
      await useWorkflowStore.getState().refreshCurrent();
    })();
  });
  return () => {
    unsubscribe();
    _workflowBound = false;
  };
}

let _runBound = false;

/** 订阅运行事件（仅当前工作流生效；编辑页挂载时调用，返回解绑函数） */
export function bindWorkflowRunEvents(): () => void {
  if (_runBound) return () => {};
  _runBound = true;
  const unsubscribers = [
    subscribeEvent("workflow.run.started", (p) => {
      handleRunStarted((p ?? {}) as Record<string, unknown>);
    }),
    subscribeEvent("workflow.node.updated", (p) => {
      handleNodeUpdated((p ?? {}) as Record<string, unknown>);
    }),
    subscribeEvent("workflow.run.paused", (p) => {
      handleRunPaused((p ?? {}) as Record<string, unknown>);
    }),
    subscribeEvent("workflow.run.resumed", (p) => {
      handleRunResumed((p ?? {}) as Record<string, unknown>);
    }),
    subscribeEvent("workflow.run.finished", (p) => {
      handleRunFinished((p ?? {}) as Record<string, unknown>);
    }),
  ];
  return () => {
    unsubscribers.forEach((off) => off());
    _runBound = false;
  };
}
