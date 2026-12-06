import { create } from "zustand";
import { sendCommand, subscribeEvent } from "../../services/ws";
import { confirmChoice } from "../../components/ConfirmDialog";

/** 工作流节点类型（与 bridge/workflow_service.py 的数据模型一致） */
export type WorkflowNodeType =
  | "plugin"
  | "agent"
  | "workflow"
  | "start" | "end" | "tool" | "command" | "http" | "delay"
  | "llm" | "image_ai" | "video_ai" | "audio_ai"
  | "code" | "if" | "loop" | "batch" | "aggregate" | "async_task"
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
  id: string;
  name: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  viewport: WorkflowViewport;
  /** 画布局部变量（旧工作流缺省时按空数组处理） */
  variables?: WorkflowVariable[];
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
  updated_at: string;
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
    id: crypto.randomUUID(),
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
    nodeStates: {},
    runLogs: [makeRunLog(
      `运行开始${total > 0 ? `（共 ${total} 个节点）` : ""}`,
      { nodeStatus: "running" },
    )],
  });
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
    runLogs: [...st.runLogs, makeRunLog(message, {
      nodeId,
      nodeStatus: status,
      level: status === "success" ? "info" : "error",
    })].slice(-2000),
  });
}

interface WorkflowStore {
  list: WorkflowSummary[];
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
  /** 最近一次操作/校验的错误（列表页与编辑页共用展示） */
  errors: string[];
  /** 当前/最近一次运行 */
  runId: string | null;
  runStatus: RunStatus | "";
  nodeStates: Record<string, NodeRunState>;
  runLogs: RunLogEntry[];
  running: boolean;

  loadList: () => Promise<void>;
  open: (id: string) => Promise<Workflow | null>;
  create: (name: string) => Promise<Workflow | null>;
  rename: (id: string, name: string) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  /** 保存当前工作流（可合并画布最新 nodes/edges/viewport/name/variables） */
  saveCurrent: (patch?: Partial<Pick<Workflow, "name" | "nodes" | "edges" | "viewport" | "variables">>) => Promise<boolean>;
  /** 静默自动保存：不广播、不刷新列表，允许编辑中间态 */
  autoSaveCurrent: (patch?: Partial<Pick<Workflow, "name" | "nodes" | "edges" | "viewport" | "variables">>) => Promise<boolean>;
  /** 等待排队中的保存全部完成（不发起新保存） */
  waitForSaveIdle: () => Promise<void>;
  /** 调用后端图校验（check_tools=true；工具引用失效也会被指出） */
  validateCurrent: (workflow?: Workflow) => Promise<string[]>;
  /** 启动运行：先清空上一轮状态，返回是否成功拿到 run 任务；inputs 为开始节点运行参数 */
  startRun: (id: string, inputs?: Record<string, string>) => Promise<boolean>;
  /** 请求停止当前运行（实际结束以 workflow.run.finished 为准） */
  stopRun: () => Promise<void>;
  /** 页面加载/切换工作流时恢复最近一次运行状态 */
  loadLatestRun: (id: string) => Promise<void>;
  setCurrent: (workflow: Workflow | null) => void;
  markDirty: () => void;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 后端数据归一化：缺字段时补默认值，避免画布拿到 undefined 崩溃 */
export function normalizeWorkflow(raw: Workflow): Workflow {
  return {
    version: Number(raw?.version ?? 1),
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
  current: null,
  loading: false,
  saving: false,
  dirty: false,
  saveState: "idle",
  lastSavedAt: "",
  saveError: "",
  revision: 0,
  errors: [],
  runId: null,
  runStatus: "",
  nodeStates: {},
  runLogs: [],
  running: false,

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

  open: async (id) => {
    set({ errors: [] });
    try {
      const r = await sendCommand("workflow.get", { id });
      const wf = normalizeWorkflow(r.workflow as Workflow);
      set({ current: wf, dirty: false, revision: 0, saveState: "idle", lastSavedAt: "", saveError: "" });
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
      set({ current: wf, dirty: false, revision: 0, saveState: "idle", lastSavedAt: "", saveError: "", errors: [] });
      await get().loadList();
      return wf;
    } catch (e) {
      set({ errors: [`新建工作流失败：${errorText(e)}`] });
      return null;
    }
  },

  rename: async (id, name) => {
    try {
      await sendCommand("workflow.rename", { id, name: name.trim() });
      const cur = get().current;
      if (cur && cur.id === id) set({ current: { ...cur, name: name.trim() } });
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
        set({ current: null, dirty: false, revision: 0, saveState: "idle", lastSavedAt: "", saveError: "" });
      }
      await get().loadList();
      return true;
    } catch (e) {
      set({ errors: [`删除失败：${errorText(e)}`] });
      return false;
    }
  },

  saveCurrent: (patch) => {
    const cur = get().current;
    if (!cur) return Promise.resolve(false);
    const wid = cur.id;
    const rev = get().revision;
    const workflow: Workflow = { ...cur, ...(patch ?? {}) };
    set({ saving: true, saveState: "saving", errors: [], saveError: "" });
    return enqueueSave(async () => {
      set({ saving: true, saveState: "saving", saveError: "" });
      try {
        const r = await sendCommand("workflow.save", { workflow });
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
          });
        } else {
          set({ saving: false });
        }
        await get().loadList();
        return true;
      } catch (e) {
        const msg = `保存失败：${errorText(e)}`;
        set({ saving: false, saveState: "error", saveError: msg, errors: [msg] });
        return false;
      }
    });
  },

  autoSaveCurrent: (patch) => {
    const cur = get().current;
    if (!cur) return Promise.resolve(false);
    const wid = cur.id;
    const rev = get().revision;
    const workflow: Workflow = { ...cur, ...(patch ?? {}) };
    return enqueueSave(async () => {
      set({ saveState: "saving", saveError: "" });
      try {
        const r = await sendCommand("workflow.autosave", { workflow });
        const now = get();
        const curNow = now.current;
        if (curNow && curNow.id === wid) {
          set({
            current: {
              ...curNow,
              updated_at: String(r.updated_at ?? curNow.updated_at ?? ""),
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
        if (now.current?.id === wid) set({ saveState: "error", saveError: msg });
        return false;
      }
    });
  },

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
      runLogs: [],
      running: true,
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

  loadLatestRun: async (id) => {
    const before = get();
    if (!before.current || before.current.id !== id) return;
    // 切换工作流时先清掉上一份状态：旧工作流可能仍在后台运行，但不能显示在新页面上
    set({ runId: null, runStatus: "", nodeStates: {}, runLogs: [], running: false });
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
        set({ runId: null, runStatus: "", nodeStates: {}, runLogs: [], running: false });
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
        runLogs,
        running: status === "running",
      });
    } catch (e) {
      set({ errors: [`加载运行状态失败：${errorText(e)}`] });
    }
  },

  setCurrent: (workflow) => set({
    current: workflow, dirty: false, revision: 0, saveState: "idle", lastSavedAt: "", saveError: "",
  }),

  markDirty: () => set((s) => ({ dirty: true, revision: s.revision + 1 })),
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

let _workflowBound = false;/** 订阅 workflow.changed 刷新列表（列表/编辑页挂载时调用，返回解绑函数） */
export function bindWorkflowEvents(): () => void {
  if (_workflowBound) return () => {};
  _workflowBound = true;
  const unsubscribe = subscribeEvent("workflow.changed", () => {
    void useWorkflowStore.getState().loadList();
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
    subscribeEvent("workflow.run.finished", (p) => {
      handleRunFinished((p ?? {}) as Record<string, unknown>);
    }),
  ];
  return () => {
    unsubscribers.forEach((off) => off());
    _runBound = false;
  };
}
