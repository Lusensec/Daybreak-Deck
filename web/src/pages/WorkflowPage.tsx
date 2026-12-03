import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import {
  addEdge, Background, BackgroundVariant, MarkerType, MiniMap, ReactFlow,
  useEdgesState, useNodesState,
  type Connection, type Edge,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ChevronDown, ChevronRight, Copy, GitBranch, Loader2, Map as MapIcon, Maximize, Monitor, MousePointer2, Pencil, Play, Plus, Save, Search, ShieldCheck, Square, Terminal, Trash2, Wand2, Wrench, X, ZoomIn, ZoomOut } from "lucide-react";
import { sendCommand } from "../services/ws";
import { useMenuStore } from "../features/menu/store";
import { useToast } from "../components/toast";
import { promptOpen } from "../components/PromptDialog";
import { confirmOpen } from "../components/ConfirmDialog";
import { CATEGORY_LABEL, NODE_META, NODE_ORDER, nodeTypes } from "../features/workflow/nodes";
import type { FlowNode, NodeCategory } from "../features/workflow/nodes";
import { bindWorkflowEvents, bindWorkflowRunEvents, RUN_STATUS_LABEL, useWorkflowStore } from "../features/workflow/store";
import type { Workflow, WorkflowNodeType, WorkflowSummary, WorkflowViewport } from "../features/workflow/store";
import { WorkflowTabBar } from "../features/workflow/WorkflowTabBar";
import { useWorkflowTabs } from "../features/workflow/tabs";
import "./WorkflowPage.css";

type FlowEdge = Edge;

function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function toFlowNodes(nodes: Workflow["nodes"]): FlowNode[] {
  return nodes.map((n) => ({
    id: n.id,
    type: n.type,
    position: { x: n.x, y: n.y },
    data: stripRuntimeData(n.data),
  }));
}

function toFlowEdges(edges: Workflow["edges"]): FlowEdge[] {
  return edges.map((e) => ({ id: e.id, source: e.source, target: e.target }));
}

function formatTime(iso: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

const str = (v: unknown, d = ""): string =>
  typeof v === "string" ? v : v == null ? d : String(v);
const num = (v: unknown, d = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : (Number(v) || d);
const bool = (v: unknown, d = false): boolean => (typeof v === "boolean" ? v : d);

/** 运行态 __status 只用于画布展示，保存时必须剔除 */
function stripRuntimeData(data: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...data };
  delete copy.__status;
  return copy;
}

/** ============ 节点变量（${节点id.字段}）============ */
interface VarField {
  label: string;
  token: string;
}
interface VarGroup {
  id: string;
  label: string;
  fields: VarField[];
}

/** 各节点类型的固定输出字段（与 bridge/workflow_service.py 执行器一致） */
const NODE_OUTPUT_FIELDS: Record<string, string[]> = {
  start: [],
  end: [],
  tool: ["ok", "message", "run_type", "folder", "selected"],
  command: ["stdout", "stderr", "exit_code"],
  http: ["status", "body", "headers"],
  delay: [],
  browser_open: ["url", "title"],
  browser_wait: ["found", "selector"],
  browser_click: ["ok"],
  browser_input: ["ok"],
  browser_extract: ["value"],
  browser_js: ["result"],
  browser_screenshot: ["path", "filename"],
};

/** 收集当前节点的所有上游节点，生成可插入的变量列表 */
function collectUpstreamVars(
  nodeId: string,
  nodes: FlowNode[],
  edges: FlowEdge[],
  nodeStates: Record<string, { output: unknown } | undefined>,
): VarGroup[] {
  const incoming = new Map<string, string[]>();
  for (const e of edges) {
    const list = incoming.get(e.target) ?? [];
    list.push(e.source);
    incoming.set(e.target, list);
  }
  const seen = new Set<string>();
  const stack = [...(incoming.get(nodeId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const p of incoming.get(id) ?? []) stack.push(p);
  }
  return nodes
    .filter((n) => seen.has(n.id))
    .map((n) => {
      const type = String(n.type ?? "");
      const fields = new Set(NODE_OUTPUT_FIELDS[type] ?? []);
      const output = nodeStates[n.id]?.output;
      if (output && typeof output === "object" && !Array.isArray(output)) {
        Object.keys(output as Record<string, unknown>).forEach((k) => {
          if (!k.startsWith("__")) fields.add(k);
        });
      }
      const label = NODE_META[type as WorkflowNodeType]?.label ?? (type || "节点");
      return {
        id: n.id,
        label: `${label} #${n.id}`,
        fields: [...fields].map((f) => ({ label: f, token: `\${${n.id}.${f}}` })),
      };
    })
    .filter((g) => g.fields.length > 0);
}

const VarContext = createContext<VarGroup[]>([]);

/** 在光标处插入变量 token（无焦点时追加到末尾） */
function insertAtCursor(
  el: HTMLInputElement | HTMLTextAreaElement | null,
  token: string,
  value: string,
  onChange: (v: string) => void,
): void {
  const start = el?.selectionStart ?? value.length;
  const end = el?.selectionEnd ?? value.length;
  onChange(value.slice(0, start) + token + value.slice(end));
  if (!el) return;
  requestAnimationFrame(() => {
    el.focus();
    const pos = start + token.length;
    try { el.setSelectionRange(pos, pos); } catch { /* 某些控件不支持 */ }
  });
}


function displayJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function errorSummary(error: unknown): string {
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


/** ============ 工作流列表（/workflows） ============ */
export function WorkflowListPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const list = useWorkflowStore((s) => s.list);
  const loading = useWorkflowStore((s) => s.loading);
  const errors = useWorkflowStore((s) => s.errors);
  const loadList = useWorkflowStore((s) => s.loadList);
  const create = useWorkflowStore((s) => s.create);
  const rename = useWorkflowStore((s) => s.rename);
  const remove = useWorkflowStore((s) => s.remove);

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("未命名工作流");
  const [busy, setBusy] = useState(false);
  const [delTarget, setDelTarget] = useState<WorkflowSummary | null>(null);

  useEffect(() => {
    void loadList();
    return bindWorkflowEvents();
  }, [loadList]);

  async function openWorkflow(id: string, name?: string) {
    const state = useWorkflowStore.getState();
    if (state.dirty && state.current && state.current.id !== id) {
      const ok = await confirmOpen({
        title: "放弃未保存的修改？",
        message: "当前工作流有未保存的修改，打开其他工作流后这些修改会丢失。",
        danger: true,
        confirmText: "放弃修改",
        cancelText: "继续编辑",
      });
      if (!ok) return;
      useWorkflowStore.setState({ dirty: false });
    }
    const item = list.find((w) => w.id === id);
    useWorkflowTabs.getState().ensure(id, name ?? item?.name ?? "未命名工作流");
    navigate(`/workflows/${encodeURIComponent(id)}`);
  }

  async function submitCreate() {
    if (busy) return;
    setBusy(true);
    const wf = await create(newName.trim() || "未命名工作流");
    setBusy(false);
    if (!wf) {
      toast.err("新建工作流失败");
      return;
    }
    setCreating(false);
    toast.ok(`已创建工作流「${wf.name}」`);
    void openWorkflow(wf.id, wf.name);
  }

  async function handleRename(item: WorkflowSummary) {
    const nn = await promptOpen(`重命名工作流「${item.name || "未命名工作流"}」`, item.name);
    if (nn === null) return;
    const ok = await rename(item.id, nn);
    if (ok) {
      useWorkflowTabs.getState().rename(item.id, nn);
      toast.ok(`已重命名为「${nn}」`);
    } else {
      toast.err("重命名失败");
    }
  }

  async function submitDelete() {
    if (!delTarget) return;
    const ok = await remove(delTarget.id);
    if (ok) useWorkflowTabs.getState().close(delTarget.id);
    setDelTarget(null);
    if (ok) toast.ok(`已删除工作流「${delTarget.name || "未命名工作流"}」`);
    else toast.err("删除失败");
  }

  return (
    <div className="wf-page">
      <WorkflowTabBar />
      <div className="wf-topbar">
        <span className="wf-topbar__title"><GitBranch size={15} /> 工作流</span>
        <div className="wf-topbar__spacer" />
        <button className="wf-btn primary" onClick={() => { setNewName("未命名工作流"); setCreating(true); }}>
          <Plus size={14} /> 新建工作流
        </button>
      </div>

      {errors.length ? (
        <div className="wf-errors">
          {errors.map((e, i) => <div key={i}>{e}</div>)}
        </div>
      ) : null}

      <div className="wf-list">
        {loading && list.length === 0 ? (
          <div className="wf-empty"><Loader2 size={16} className="spin" /> 加载工作流列表中…</div>
        ) : list.length === 0 ? (
          <div className="wf-empty">
            <div>还没有工作流</div>
            <div className="wf-empty__hint">点击右上角「新建工作流」，用节点画布编排跨步骤流程</div>
          </div>
        ) : (
          list.map((item) => (
            <div className="wf-card" key={item.id}>
              <button className="wf-card__main" onClick={() => void openWorkflow(item.id, item.name)} title="打开画布">
                <span className="wf-card__name">{item.name || "未命名工作流"}</span>
                <span className="wf-card__meta">
                  {item.node_count} 个节点 · 更新于 {formatTime(item.updated_at)}
                </span>
              </button>
              <div className="wf-card__actions">
                <button className="wf-btn" onClick={() => void openWorkflow(item.id, item.name)}>
                  <GitBranch size={13} /> 打开
                </button>
                <button className="wf-btn" onClick={() => void handleRename(item)}>
                  <Pencil size={13} /> 重命名
                </button>
                <button className="wf-btn danger" onClick={() => setDelTarget(item)}>
                  <Trash2 size={13} /> 删除
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {creating ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setCreating(false); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              新建工作流
              <button className="prompt-dialog__close" title="取消" onClick={() => setCreating(false)}><X size={14} /></button>
            </div>
            <input
              className="prompt-dialog__input"
              autoFocus
              value={newName}
              spellCheck={false}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submitCreate(); }}
            />
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">创建后进入画布编辑；数据保存在 data/workflows/</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setCreating(false)}>取消</button>
                <button className="prompt-dialog__btn primary" disabled={busy} onClick={() => void submitCreate()}>创建</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {delTarget ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setDelTarget(null); }}>
          <div className="prompt-dialog prompt-dialog--danger" role="alertdialog" aria-modal="true">
            <div className="prompt-dialog__title">
              删除工作流「{delTarget.name || "未命名工作流"}」？
              <button className="prompt-dialog__close" title="取消" onClick={() => setDelTarget(null)}><X size={14} /></button>
            </div>
            <p className="prompt-dialog__warn">
              仅删除该工作流配置（含截图目录），不会影响任何工具、菜单或源文件。此操作不可恢复。
            </p>
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">{delTarget.node_count} 个节点</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setDelTarget(null)}>取消</button>
                <button className="prompt-dialog__btn danger" onClick={() => void submitDelete()}>确认删除</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** ============ 画布编辑（/workflows/:id） ============ */
export function WorkflowEditorPage() {
  const { id = "" } = useParams<{ id: string }>();
  const open = useWorkflowStore((s) => s.open);
  const current = useWorkflowStore((s) => s.current);
  const loadLatestRun = useWorkflowStore((s) => s.loadLatestRun);
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState("");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setMissing("");
    void open(id).then((wf) => {
      if (!alive) return;
      if (!wf) {
        setMissing("工作流不存在或已被删除");
      } else {
        // 顶部标签栏：确保当前工作流在标签列表中并激活
        useWorkflowTabs.getState().ensure(wf.id, wf.name);
        useWorkflowTabs.getState().setActive(wf.id);
        // 页面加载/切换工作流：恢复最近一次运行状态
        void loadLatestRun(id);
      }
      setLoading(false);
    });
    const unbind = bindWorkflowEvents();
    const unbindRun = bindWorkflowRunEvents();
    return () => { alive = false; unbind(); unbindRun(); };
  }, [id, open, loadLatestRun]);

  if (loading) {
    return (
      <div className="wf-page">
        <WorkflowTabBar />
        <div className="wf-empty"><Loader2 size={16} className="spin" /> 加载工作流中…</div>
      </div>
    );
  }
  if (missing || !current || current.id !== id) {
    return (
      <div className="wf-page">
        <WorkflowTabBar />
        <div className="wf-empty">{missing || "工作流不存在"}</div>
      </div>
    );
  }
  return <WorkflowEditor key={current.id} workflow={current} />;
}

function WorkflowEditor({ workflow }: { workflow: Workflow }) {
  const toast = useToast();
  const [nodes, setNodes, onNodesChangeBase] = useNodesState<FlowNode>(toFlowNodes(workflow.nodes));
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState<FlowEdge>(toFlowEdges(workflow.edges));
  const [viewport, setViewport] = useState<WorkflowViewport>(workflow.viewport);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nativeBrowser, setNativeBrowser] = useState<boolean | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [showMiniMap, setShowMiniMap] = useState(true);
  const [runOpen, setRunOpen] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [picker, setPicker] = useState<{
    x: number;
    y: number;
    flowX: number;
    flowY: number;
    anchor: "cursor" | "panel";
  } | null>(null);
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; ids: string[] } | null>(null);
  const instRef = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<WorkflowViewport>(workflow.viewport);

  const dirty = useWorkflowStore((s) => s.dirty);
  const saving = useWorkflowStore((s) => s.saving);
  const errors = useWorkflowStore((s) => s.errors);
  const markDirty = useWorkflowStore((s) => s.markDirty);
  const saveCurrent = useWorkflowStore((s) => s.saveCurrent);
  const validateCurrent = useWorkflowStore((s) => s.validateCurrent);
  const startRun = useWorkflowStore((s) => s.startRun);
  const stopRun = useWorkflowStore((s) => s.stopRun);
  const runStatus = useWorkflowStore((s) => s.runStatus);
  const running = useWorkflowStore((s) => s.running);
  const runId = useWorkflowStore((s) => s.runId);
  const nodeStates = useWorkflowStore((s) => s.nodeStates);

  // 运行事件 → 画布节点 data.__status（仅展示用，保存时剔除）
  useEffect(() => {
    setNodes((ns) => {
      let changed = false;
      const next = ns.map((n) => {
        const status = nodeStates[n.id]?.status;
        if (status) {
          if (n.data.__status === status) return n;
          changed = true;
          return { ...n, data: { ...n.data, __status: status } };
        }
        if (!("__status" in n.data)) return n;
        changed = true;
        const data = { ...n.data };
        delete data.__status;
        return { ...n, data };
      });
      return changed ? next : ns;
    });
  }, [nodeStates, setNodes]);

  // 浏览器节点门禁：仅 Windows 原生浏览器环境可用
  useEffect(() => {
    void sendCommand("app.env", {})
      .then((r) => setNativeBrowser(Boolean((r as { native_browser?: boolean }).native_browser)))
      .catch(() => setNativeBrowser(null));
  }, []);

  const onNodesChange = useCallback<typeof onNodesChangeBase>((changes) => {
    onNodesChangeBase(changes);
    if (changes.toArray().some((c) => c.type !== "select" && c.type !== "dimensions")) markDirty();
  }, [onNodesChangeBase, markDirty]);

  const onEdgesChange = useCallback<typeof onEdgesChangeBase>((changes) => {
    onEdgesChangeBase(changes);
    if (changes.toArray().some((c) => c.type !== "select")) markDirty();
  }, [onEdgesChangeBase, markDirty]);

  const onConnect = useCallback((connection: Connection) => {
    setEdges((es) => addEdge<FlowEdge>({
      ...connection,
      id: newId(),
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    }, es));
    markDirty();
  }, [setEdges, markDirty]);

  const updateNodeData = useCallback((nodeId: string, patch: Record<string, unknown>) => {
    setNodes((ns) => ns.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n)));
    markDirty();
  }, [setNodes, markDirty]);

  const addNode = useCallback((type: WorkflowNodeType, position: { x: number; y: number }, data?: Record<string, unknown>) => {
    const meta = NODE_META[type];
    if (!meta) return;
    const node: FlowNode = {
      id: newId(),
      type,
      position,
      data: { ...meta.defaultData, ...(data ?? {}) },
    };
    setNodes((ns) => [...ns, node]);
    setSelectedId(node.id);
    markDirty();
  }, [setNodes, markDirty]);

  function buildWorkflow(base: Workflow): Workflow {
    return {
      ...base,
      nodes: nodes.map((n) => ({
        id: n.id,
        type: String(n.type ?? ""),
        x: n.position.x,
        y: n.position.y,
        data: stripRuntimeData(n.data),
      })),
      edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
      viewport,
    };
  }

  async function handleSave() {
    const base = useWorkflowStore.getState().current;
    if (!base) return;
    const wf = buildWorkflow(base);
    const ok = await saveCurrent({ nodes: wf.nodes, edges: wf.edges, viewport: wf.viewport });
    if (ok) toast.ok("工作流已保存");
    else toast.err("保存失败，请查看错误信息");
  }

  async function handleValidate() {
    const base = useWorkflowStore.getState().current;
    if (!base) return;
    const errs = await validateCurrent(buildWorkflow(base));
    if (errs.length === 0) toast.ok("校验通过");
  }

  async function handleRun() {
    if (running || runBusy) return;
    const base = useWorkflowStore.getState().current;
    if (!base) return;
    setRunBusy(true);
    try {
      const wf = buildWorkflow(base);
      // 运行前校验（环、缺失节点、工具引用失效等）
      const errs = await validateCurrent(wf);
      if (errs.length > 0) {
        setRunOpen(true);
        toast.err("校验未通过，无法运行");
        return;
      }
      // 后端按已保存的图执行：画布有改动时先保存，避免运行旧版本
      if (useWorkflowStore.getState().dirty) {
        const ok = await saveCurrent({
          name: wf.name,
          nodes: wf.nodes,
          edges: wf.edges,
          viewport: wf.viewport,
        });
        if (!ok) {
          toast.err("保存失败，无法运行");
          return;
        }
      }
      setRunOpen(true);
      const ok = await startRun(base.id);
      if (!ok) toast.err("启动运行失败，请查看错误与运行日志");
    } finally {
      setRunBusy(false);
    }
  }

  async function handleStop() {
    await stopRun();
  }

  const selectedNodes = nodes.filter((n) => n.selected);
  const activeNode = selectedNodes.length === 1
    ? selectedNodes[0]
    : (nodes.find((n) => n.id === selectedId) ?? null);

  function deleteNodes(ids: string[]) {
    const target = new Set(ids);
    if (target.size === 0) return;
    setNodes((ns) => ns.filter((n) => !target.has(n.id)));
    setEdges((es) => es.filter((e) => !target.has(e.source) && !target.has(e.target)));
    setSelectedId(null);
    markDirty();
  }

  function deleteNode(nodeId: string) {
    deleteNodes([nodeId, ...selectedNodes.map((n) => n.id)]);
  }

  function duplicateNode(nodeId: string) {
    const src = nodes.find((n) => n.id === nodeId);
    if (!src) return;
    const node: FlowNode = {
      id: newId(),
      type: src.type,
      position: { x: src.position.x + 40, y: src.position.y + 40 },
      data: stripRuntimeData(src.data),
    };
    setNodes((ns) => [...ns, node]);
    setSelectedId(node.id);
    markDirty();
  }

  function openPaneMenu(e: React.MouseEvent | MouseEvent) {
    e.preventDefault();
    setNodeMenu(null);
    const inst = instRef.current;
    const pos = inst
      ? inst.screenToFlowPosition({ x: e.clientX, y: e.clientY })
      : { x: 200, y: 200 };
    setPicker({ x: e.clientX, y: e.clientY, flowX: pos.x, flowY: pos.y, anchor: "cursor" });
  }

  /** 底部「添加节点」：面板居中弹出，节点落在画布可视区域中心 */
  function openAddPanel() {
    setNodeMenu(null);
    const inst = instRef.current;
    const rect = canvasRef.current?.getBoundingClientRect();
    const center = inst && rect
      ? inst.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
      : { x: 240, y: 200 };
    setPicker({
      x: 0,
      y: 0,
      flowX: center.x - 90,
      flowY: center.y - 40,
      anchor: "panel",
    });
  }

  /** 整理画布：按拓扑层级重排节点，再适配视图 */
  function handleTidy() {
    if (nodes.length === 0) return;
    const indeg = new Map<string, number>();
    const out = new Map<string, string[]>();
    for (const n of nodes) { indeg.set(n.id, 0); out.set(n.id, []); }
    for (const e of edges) {
      if (!indeg.has(e.source) || !indeg.has(e.target)) continue;
      indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
      out.get(e.source)?.push(e.target);
    }
    const level = new Map<string, number>();
    const queue = nodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
    for (const id of queue) level.set(id, 0);
    while (queue.length > 0) {
      const id = queue.shift() as string;
      const lv = level.get(id) ?? 0;
      for (const next of out.get(id) ?? []) {
        level.set(next, Math.max(level.get(next) ?? 0, lv + 1));
        indeg.set(next, (indeg.get(next) ?? 0) - 1);
        if ((indeg.get(next) ?? 0) <= 0) queue.push(next);
      }
    }
    const rows = new Map<number, number>();
    setNodes((ns) => ns.map((n) => {
      const lv = level.get(n.id) ?? 0;
      const row = rows.get(lv) ?? 0;
      rows.set(lv, row + 1);
      return { ...n, position: { x: 120 + lv * 280, y: 100 + row * 160 } };
    }));
    markDirty();
    window.setTimeout(() => instRef.current?.fitView({ padding: 0.25, duration: 320 }), 40);
  }

  function openNodeMenu(e: React.MouseEvent, node: FlowNode) {
    e.preventDefault();
    setPicker(null);
    let ids: string[];
    if (node.selected) {
      const selected = nodes.filter((n) => n.selected).map((n) => n.id);
      ids = selected.length ? selected : [node.id];
    } else {
      setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === node.id })));
      setSelectedId(node.id);
      ids = [node.id];
    }
    setNodeMenu({ x: e.clientX, y: e.clientY, ids });
  }

  function addFromPicker(type: WorkflowNodeType, data?: Record<string, unknown>) {
    if (!picker) return;
    if (NODE_META[type].category === "browser" && nativeBrowser === false) {
      toast.err("浏览器节点仅 Windows 可用");
      return;
    }
    addNode(type, { x: picker.flowX, y: picker.flowY }, data);
    setPicker(null);
  }

  function clearSelection() {
    setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
    setSelectedId(null);
    setNodeMenu(null);
  }

  const varGroups = useMemo(
    () => (activeNode ? collectUpstreamVars(activeNode.id, nodes, edges, nodeStates) : []),
    [activeNode, nodes, edges, nodeStates],
  );

  return (
    <div className="wf-page">
      <WorkflowTabBar />
      <div className="wf-topbar">
        <div className="wf-topbar__brand">
          <span className="wf-topbar__icon"><GitBranch size={16} /></span>
          <span className="wf-topbar__titles">
            <span className="wf-topbar__name" title={workflow.name}>{workflow.name || "未命名工作流"}</span>
            <span className="wf-topbar__sub">{nodes.length} 个节点 · {edges.length} 条连线</span>
          </span>
        </div>
        {dirty ? <span className="wf-badge-dirty">未保存</span> : null}
        {runStatus ? (
          <span className={`wf-run-badge wf-run-badge--${runStatus}`}>
            {RUN_STATUS_LABEL[runStatus] ?? runStatus}
          </span>
        ) : null}
        <div className="wf-topbar__spacer" />
        <span className="wf-topbar__hint">支持 {"${节点.字段}"} 变量传递</span>
      </div>

      {errors.length ? (
        <div className="wf-errors">
          {errors.map((e, i) => <div key={i}>{e}</div>)}
        </div>
      ) : null}

      <div className="wf-editor">
        <div className="wf-canvas" ref={canvasRef}>
          <div className="wf-canvas__hint"><MousePointer2 size={12} /> 右键画布添加节点 · Ctrl + 单击多选</div>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onInit={(inst) => { instRef.current = inst; }}
            onMoveEnd={(_e, vp) => {
              const prev = viewportRef.current;
              viewportRef.current = vp;
              setViewport(vp);
              if (prev.x !== vp.x || prev.y !== vp.y || prev.zoom !== vp.zoom) markDirty();
            }}
            onNodeClick={(_e, node) => {
              setSelectedId(node.id);
              setPicker(null);
              setNodeMenu(null);
            }}
            onPaneClick={() => {
              setSelectedId(null);
              setPicker(null);
              setNodeMenu(null);
            }}
            onPaneContextMenu={openPaneMenu}
            onNodeContextMenu={openNodeMenu}
            multiSelectionKeyCode={["Control", "Meta"]}
            deleteKeyCode={["Delete", "Backspace"]}
            defaultViewport={workflow.viewport}
            defaultEdgeOptions={{
              markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
            }}
            minZoom={0.2}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} size={1.6} />
            {showMiniMap ? <MiniMap pannable zoomable /> : null}
          </ReactFlow>

          {/* 底部悬浮工具栏：缩放 / 缩略图 / 整理 / 添加节点 / 校验 / 保存 / 运行 */}
          <div className="wf-toolbar">
            <div className="wf-toolbar__group">
              <span className="wf-zoom">{Math.round(viewport.zoom * 100)}%</span>
              <button className="wf-ticon" title="缩小" onClick={() => instRef.current?.zoomOut({ duration: 120 })}>
                <ZoomOut size={14} />
              </button>
              <button className="wf-ticon" title="放大" onClick={() => instRef.current?.zoomIn({ duration: 120 })}>
                <ZoomIn size={14} />
              </button>
              <button className="wf-ticon" title="适配画布" onClick={() => instRef.current?.fitView({ padding: 0.25, duration: 300 })}>
                <Maximize size={14} />
              </button>
            </div>
            <span className="wf-toolbar__sep" />
            <button
              className={`wf-ticon${showMiniMap ? " is-active" : ""}`}
              title={showMiniMap ? "隐藏缩略图" : "显示缩略图"}
              onClick={() => setShowMiniMap((v) => !v)}
            >
              <MapIcon size={14} />
            </button>
            <button className="wf-ticon" title="整理画布" onClick={handleTidy}>
              <Wand2 size={14} />
            </button>
            <span className="wf-toolbar__sep" />
            <button className="wf-tbtn" onClick={openAddPanel} title="添加节点">
              <Plus size={14} /> 添加节点
            </button>
            <span className="wf-toolbar__sep" />
            <button className="wf-ticon" title="校验工作流" onClick={() => void handleValidate()}>
              <ShieldCheck size={15} />
            </button>
            <button className="wf-ticon" title="保存工作流" disabled={saving} onClick={() => void handleSave()}>
              {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
            </button>
            <button className={`wf-ticon${runOpen ? " is-active" : ""}`} title="运行日志" onClick={() => setRunOpen((v) => !v)}>
              <Terminal size={15} />
            </button>
            {nativeBrowser === true ? (
              <button
                className={`wf-ticon${showPreview ? " is-active" : ""}`}
                title={showPreview ? "隐藏浏览器预览" : "显示浏览器预览"}
                onClick={() => setShowPreview((v) => !v)}
              >
                <Monitor size={15} />
              </button>
            ) : null}
            <button
              className="wf-tbtn wf-tbtn--run"
              onClick={() => void handleRun()}
              disabled={running || runBusy || saving}
              title="校验并运行当前工作流"
            >
              {running || runBusy ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
              {running ? "运行中" : "运行"}
            </button>
            {running || runId ? (
              <button
                className="wf-tbtn wf-tbtn--stop"
                onClick={() => void handleStop()}
                disabled={!running || !runId}
                title={running && runId ? "停止当前运行" : "当前没有运行中的任务"}
              >
                <Square size={11} /> 停止
              </button>
            ) : null}
          </div>

          {showPreview && nativeBrowser === true ? (
            <BrowserPreview workflowId={workflow.id} />
          ) : null}

          {activeNode ? (
            <PropertyPanel
              node={activeNode}
              nativeBrowser={nativeBrowser}
              vars={varGroups}
              onChange={(patch) => updateNodeData(activeNode.id, patch)}
              onDelete={() => { deleteNode(activeNode.id); setSelectedId(null); }}
              onClose={clearSelection}
            />
          ) : null}
        </div>
      </div>

      <RunDrawer
        nodes={nodes}
        open={runOpen}
        onToggle={() => setRunOpen((v) => !v)}
      />

      {picker ? (
        <NodePickerMenu
          x={picker.x}
          y={picker.y}
          anchor={picker.anchor}
          nativeBrowser={nativeBrowser}
          onPick={addFromPicker}
          onClose={() => setPicker(null)}
        />
      ) : null}

      {nodeMenu ? (
        <NodeContextMenu
          x={nodeMenu.x}
          y={nodeMenu.y}
          count={nodeMenu.ids.length}
          onDuplicate={nodeMenu.ids.length === 1
            ? () => { duplicateNode(nodeMenu.ids[0]); setNodeMenu(null); }
            : null}
          onDelete={() => { deleteNodes(nodeMenu.ids); setNodeMenu(null); }}
          onClear={clearSelection}
          onClose={() => setNodeMenu(null)}
        />
      ) : null}
    </div>
  );
}

type PreviewRect = { x: number; y: number; width: number; height: number };

/** ============ 浏览器预览面板（Task 10） ============ */
function BrowserPreview({ workflowId }: { workflowId: string }) {
  const tabId = `wf::${workflowId}`;
  const frameRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const pendingRectRef = useRef<PreviewRect | null>(null);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");

  const readRect = useCallback((): PreviewRect | null => {
    const el = frameRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, []);

  const sync = useCallback(async () => {
    pendingRectRef.current = readRect();
    if (busyRef.current || !pendingRectRef.current) return;
    busyRef.current = true;
    try {
      while (pendingRectRef.current) {
        const rect = pendingRectRef.current;
        pendingRectRef.current = null;
        let nextUrl = "about:blank";
        try {
          const r = await sendCommand("browser.state", { tab_id: tabId });
          const current = typeof r.url === "string" ? r.url : "";
          if (current) nextUrl = current;
        } catch {
          // 会话尚未创建：用 about:blank 让 attach 先建宿主
        }
        await sendCommand("browser.attach", {
          tab_id: tabId,
          url: nextUrl,
          rect,
          show: true,
        });
        if (!mountedRef.current) {
          // 关闭预览时 attach 仍在途：补一次 hide，避免原生控件残留
          void sendCommand("browser.hide", {}).catch(() => {});
          return;
        }
        setUrl(nextUrl === "about:blank" ? "" : nextUrl);
        setError("");
      }
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
    }
  }, [tabId, readRect]);

  useEffect(() => {
    mountedRef.current = true;
    const el = frameRef.current;
    if (!el) return;
    let timer = 0;
    const schedule = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => { void sync(); }, 80);
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      mountedRef.current = false;
      if (timer) window.clearTimeout(timer);
      ro.disconnect();
      window.removeEventListener("resize", schedule);
      // 关闭预览或离开页面：隐藏原生控件，运行继续
      void sendCommand("browser.hide", {}).catch(() => {});
    };
  }, [sync]);

  return (
    <aside className="wf-preview">
      <div className="wf-preview__head">
        <strong>浏览器预览</strong>
        <span>运行中实时显示</span>
      </div>
      <div className="wf-preview__url" title={url || tabId}>{url || `about:blank · ${tabId}`}</div>
      {error ? <div className="wf-preview__error">{error}</div> : null}
      <div className="wf-preview__frame" ref={frameRef}>
        <span className="wf-preview__placeholder">原生浏览器将覆盖此区域</span>
      </div>
    </aside>
  );
}

/** ============ 底部运行日志抽屉（Task 9） ============ */
function RunDrawer({ nodes, open, onToggle }: {
  nodes: FlowNode[];
  open: boolean;
  onToggle: () => void;
}) {
  const nodeStates = useWorkflowStore((s) => s.nodeStates);
  const runLogs = useWorkflowStore((s) => s.runLogs);
  const runStatus = useWorkflowStore((s) => s.runStatus);
  const runId = useWorkflowStore((s) => s.runId);

  const typeById = new Map<string, string>();
  for (const n of nodes) {
    if (n.type) typeById.set(n.id, String(n.type));
  }
  for (const log of runLogs) {
    if (log.nodeId && log.nodeType && !typeById.has(log.nodeId)) {
      typeById.set(log.nodeId, log.nodeType);
    }
  }
  const ids: string[] = nodes.map((n) => n.id);
  for (const id of Object.keys(nodeStates)) {
    if (!ids.includes(id)) ids.push(id);
  }

  return (
    <div className={`wf-run-drawer${open ? " is-open" : ""}`}>
      <button
        className="wf-run-drawer__head"
        onClick={onToggle}
        title={open ? "收起运行日志" : "展开运行日志"}
      >
        <Terminal size={13} />
        <span>运行日志</span>
        {runId ? <span className="wf-run-drawer__run">#{runId.slice(0, 8)}</span> : null}
        {runStatus ? (
          <span className={`wf-run-badge wf-run-badge--${runStatus}`}>
            {RUN_STATUS_LABEL[runStatus] ?? runStatus}
          </span>
        ) : null}
        <span className="wf-run-drawer__count">{runLogs.length} 条</span>
        <span className="wf-topbar__spacer" />
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {open ? (
        <div className="wf-run-drawer__body">
          <section className="wf-run-nodes">
            <div className="wf-run-drawer__title">节点输出 / 变量</div>
            {ids.length === 0 ? (
              <div className="wf-run-empty">还没有运行记录</div>
            ) : ids.map((id) => {
              const state = nodeStates[id];
              const status = state?.status ?? "pending";
              const type = typeById.get(id) ?? "";
              const label = NODE_META[type as WorkflowNodeType]?.label ?? (type || "节点");
              const err = errorSummary(state?.error);
              return (
                <div className="wf-run-node" key={id}>
                  <div className="wf-run-node__head">
                    <span className="wf-run-node__name">
                      {label} <span className="wf-run-node__id">#{id}</span>
                    </span>
                    <span className={`wf-run-status wf-run-status--${status}`}>
                      {RUN_STATUS_LABEL[status] ?? status}
                    </span>
                  </div>
                  {err ? <div className="wf-run-node__error">{err}</div> : null}
                  <details className="wf-json">
                    <summary>输出 / 变量</summary>
                    <pre>{state?.output == null ? "（无输出）" : displayJson(state.output)}</pre>
                  </details>
                </div>
              );
            })}
          </section>
          <section className="wf-run-logs">
            <div className="wf-run-drawer__title">时间线</div>
            {runLogs.length === 0 ? (
              <div className="wf-run-empty">还没有日志</div>
            ) : runLogs.map((log) => {
              const type = log.nodeId ? (typeById.get(log.nodeId) ?? "") : "";
              const label = log.nodeId
                ? (NODE_META[type as WorkflowNodeType]?.label ?? (type || "节点"))
                : "工作流";
              return (
                <div className={`wf-run-log${log.level === "error" ? " is-error" : ""}`} key={log.id}>
                  <span className="wf-run-log__time">{formatTime(log.at)}</span>
                  <span className="wf-run-log__node">{label}</span>
                  {log.nodeStatus ? (
                    <span className={`wf-run-status wf-run-status--${log.nodeStatus}`}>
                      {RUN_STATUS_LABEL[log.nodeStatus] ?? log.nodeStatus}
                    </span>
                  ) : null}
                  <span className="wf-run-log__msg">{log.message}</span>
                </div>
              );
            })}
          </section>
        </div>
      ) : null}
    </div>
  );
}

/** 浮层通用关闭：点击外部 / Esc */
function useDismiss(ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [ref, onClose]);
}

/** ============ 添加节点浮层（画布右键 / 底部工具栏面板） ============ */
function NodePickerMenu({ x, y, anchor, nativeBrowser, onPick, onClose }: {
  x: number;
  y: number;
  anchor: "cursor" | "panel";
  nativeBrowser: boolean | null;
  onPick: (type: WorkflowNodeType, data?: Record<string, unknown>) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const menus = useMenuStore((s) => s.menus);
  const tools = useMenuStore((s) => s.tools);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState({ left: x, top: y });
  useDismiss(ref, onClose);

  useEffect(() => {
    if (anchor === "panel") return;
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)),
    });
  }, [x, y, anchor]);

  const q = query.trim().toLowerCase();
  const browserAvailable = nativeBrowser !== false;
  const categories: NodeCategory[] = ["system", "tool", "browser"];
  const matchNode = (t: WorkflowNodeType) => !q || NODE_META[t].label.toLowerCase().includes(q);

  const toolItems = menus.flatMap((m) =>
    m.navigation_bar_name.flatMap((nav) =>
      (tools[m.name] ?? [])
        .filter((t) => t.nav === nav)
        .filter((t) => !q
          || t.name.toLowerCase().includes(q)
          || m.name.toLowerCase().includes(q)
          || nav.toLowerCase().includes(q))
        .map((t) => ({ key: `${m.name}::${nav}::${t.name}`, menu: m.name, nav, name: t.name })),
    ),
  );

  const nothing = categories.every((cat) => !NODE_ORDER.some((t) => NODE_META[t].category === cat && matchNode(t)))
    && toolItems.length === 0;

  return (
    <div
      className={"wf-addmenu" + (anchor === "panel" ? " wf-addmenu--panel" : "")}
      ref={ref}
      style={anchor === "panel" ? undefined : { left: pos.left, top: pos.top }}
      role="menu"
    >
      <div className="wf-addmenu__head">
        <Search size={13} />
        <input
          autoFocus
          value={query}
          placeholder="搜索节点、工具…"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="wf-addmenu__close" title="关闭" onClick={onClose}><X size={13} /></button>
      </div>
      <div className="wf-addmenu__body">
        {nothing ? <div className="wf-addmenu__empty">没有匹配的节点或工具</div> : null}
        {categories.map((cat) => {
          const list = NODE_ORDER.filter((t) => NODE_META[t].category === cat && matchNode(t));
          if (list.length === 0) return null;
          return (
            <section className="wf-addmenu__group" key={cat}>
              <div className="wf-addmenu__title">{CATEGORY_LABEL[cat]}</div>
              {list.map((t) => {
                const meta = NODE_META[t];
                const Icon = meta.icon;
                const disabled = cat === "browser" && !browserAvailable;
                return (
                  <button
                    key={t}
                    className="wf-addmenu__item"
                    disabled={disabled}
                    title={disabled ? "浏览器节点仅 Windows 可用" : `添加「${meta.label}」`}
                    onClick={() => { if (!disabled) onPick(t); }}
                  >
                    <Icon size={13} />
                    <span>{meta.label}</span>
                    {disabled ? <span className="wf-addmenu__note">仅 Windows</span> : null}
                  </button>
                );
              })}
            </section>
          );
        })}
        {toolItems.length > 0 ? (
          <section className="wf-addmenu__group">
            <div className="wf-addmenu__title">现有工具</div>
            {toolItems.map((t) => (
              <button
                key={t.key}
                className="wf-addmenu__item wf-addmenu__item--tool"
                title={`${t.menu} / ${t.nav} / ${t.name}`}
                onClick={() => onPick("tool", { menu: t.menu, name: t.name, nav: t.nav })}
              >
                <Wrench size={12} />
                <span className="wf-addmenu__text">{t.name}</span>
                <span className="wf-addmenu__path">{t.menu} / {t.nav}</span>
              </button>
            ))}
          </section>
        ) : null}
      </div>
    </div>
  );
}

/** ============ 节点右键菜单 ============ */
function NodeContextMenu({ x, y, count, onDuplicate, onDelete, onClear, onClose }: {
  x: number;
  y: number;
  count: number;
  onDuplicate: (() => void) | null;
  onDelete: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useDismiss(ref, onClose);
  const left = Math.max(8, Math.min(x, window.innerWidth - 236));
  const top = Math.max(8, Math.min(y, window.innerHeight - 220));
  return (
    <div className="wf-ctxmenu" ref={ref} style={{ left, top }} role="menu">
      <div className="wf-ctxmenu__title">
        {count > 1 ? `已选中 ${count} 个节点` : "节点操作"}
      </div>
      {onDuplicate ? (
        <button className="wf-ctxmenu__item" onClick={onDuplicate}>
          <Copy size={13} /> 复制节点
        </button>
      ) : null}
      <button className="wf-ctxmenu__item danger" onClick={onDelete}>
        <Trash2 size={13} /> 删除{count > 1 ? ` ${count} 个节点` : "节点"}
      </button>
      <div className="wf-ctxmenu__sep" />
      <button className="wf-ctxmenu__item" onClick={onClear}>
        <MousePointer2 size={13} /> 取消选择
      </button>
    </div>
  );
}

/** ============ 右侧节点属性抽屉（仅选中节点时展开） ============ */
function PropertyPanel({ node, nativeBrowser, vars, onChange, onDelete, onClose }: {
  node: FlowNode;
  nativeBrowser: boolean | null;
  vars: VarGroup[];
  onChange: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const type = (node.type ?? "") as WorkflowNodeType;
  const meta = NODE_META[type];
  const browserDisabled = meta?.category === "browser" && nativeBrowser === false;

  return (
    <aside className="wf-props wf-props--drawer">
      <div className="wf-props__head">
        <span>{meta?.label ?? type}</span>
        <span className="wf-props__id">#{node.id}</span>
        <button className="wf-props__close" title="收起节点信息" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      {browserDisabled ? (
        <div className="wf-props__warn">浏览器节点仅 Windows 可用，当前环境不支持。</div>
      ) : null}
      <VarContext.Provider value={vars}>
        <fieldset className="wf-fieldset" disabled={browserDisabled}>
          <NodeForm type={type} data={node.data} onChange={onChange} />
        </fieldset>
      </VarContext.Provider>
      <div className="wf-props__hint">
        文本参数支持 {"${节点id.字段}"} 变量引用；点击输入框右侧的 {"{ }"} 可插入上游节点输出。
      </div>
      <button className="wf-btn danger wf-props__del" onClick={onDelete}>
        <Trash2 size={13} /> 删除该节点
      </button>
    </aside>
  );
}

function NodeForm({ type, data, onChange }: {
  type: WorkflowNodeType;
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  switch (type) {
    case "start":
    case "end":
      return <div className="wf-props__empty">{type === "start" ? "开始节点" : "结束节点"}无需配置参数</div>;

    case "tool":
      return <ToolForm data={data} onChange={onChange} />;

    case "command":
      return (
        <>
          <AreaField label="命令" value={str(data.command)} onChange={(v) => onChange({ command: v })} placeholder="例如：python main.py" />
          <TextField label="工作目录（可选）" value={str(data.cwd)} onChange={(v) => onChange({ cwd: v })} placeholder="留空则使用项目根目录" />
          <NumberField label="超时（秒）" value={num(data.timeout, 30)} onChange={(v) => onChange({ timeout: v })} />
        </>
      );

    case "http":
      return (
        <>
          <SelectField
            label="方法"
            value={str(data.method, "GET")}
            options={["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].map((v) => ({ value: v, label: v }))}
            onChange={(v) => onChange({ method: v })}
          />
          <TextField label="URL" value={str(data.url)} onChange={(v) => onChange({ url: v })} placeholder="https://…" />
          <AreaField label="请求头（JSON，可选）" value={str(data.headers)} onChange={(v) => onChange({ headers: v })} placeholder='{"Content-Type":"application/json"}' />
          <AreaField label="请求体（可选）" value={str(data.body)} onChange={(v) => onChange({ body: v })} placeholder="POST/PUT/PATCH 的请求体" />
          <NumberField label="超时（秒）" value={num(data.timeout, 15)} onChange={(v) => onChange({ timeout: v })} />
        </>
      );

    case "delay":
      return (
        <NumberField label="延时（秒）" value={num(data.seconds, 1)} onChange={(v) => onChange({ seconds: v })} step={0.5} />
      );

    case "browser_open":
      return (
        <>
          <TextField label="网址" value={str(data.url)} onChange={(v) => onChange({ url: v })} placeholder="https://…" />
          <NumberField label="超时（秒）" value={num(data.timeout, 30)} onChange={(v) => onChange({ timeout: v })} />
        </>
      );

    case "browser_wait":
      return (
        <>
          <TextField label="CSS 选择器" value={str(data.selector)} onChange={(v) => onChange({ selector: v })} placeholder="#app .item" />
          <NumberField label="超时（秒）" value={num(data.timeout, 15)} onChange={(v) => onChange({ timeout: v })} />
          <CheckField label="等待元素可见" checked={bool(data.visible, true)} onChange={(v) => onChange({ visible: v })} />
        </>
      );

    case "browser_click":
      return (
        <>
          <TextField label="CSS 选择器" value={str(data.selector)} onChange={(v) => onChange({ selector: v })} placeholder="button.submit" />
          <NumberField label="超时（秒）" value={num(data.timeout, 15)} onChange={(v) => onChange({ timeout: v })} />
          <CheckField label="使用 CDP 真实鼠标点击" checked={bool(data.use_cdp, false)} onChange={(v) => onChange({ use_cdp: v })} />
        </>
      );

    case "browser_input":
      return (
        <>
          <TextField label="CSS 选择器" value={str(data.selector)} onChange={(v) => onChange({ selector: v })} placeholder="input[name=q]" />
          <AreaField label="输入文本" value={str(data.text)} onChange={(v) => onChange({ text: v })} placeholder="要填写的文本" rows={2} />
          <NumberField label="超时（秒）" value={num(data.timeout, 15)} onChange={(v) => onChange({ timeout: v })} />
        </>
      );

    case "browser_extract": {
      const mode = str(data.mode, "text");
      return (
        <>
          <TextField label="CSS 选择器" value={str(data.selector)} onChange={(v) => onChange({ selector: v })} placeholder=".price" />
          <SelectField
            label="提取方式"
            value={mode}
            options={[
              { value: "text", label: "文本" },
              { value: "attr", label: "属性值" },
              { value: "html", label: "HTML" },
            ]}
            onChange={(v) => onChange({ mode: v })}
          />
          {mode === "attr" ? (
            <TextField label="属性名" value={str(data.attr)} onChange={(v) => onChange({ attr: v })} placeholder="href" />
          ) : null}
          <NumberField label="超时（秒）" value={num(data.timeout, 15)} onChange={(v) => onChange({ timeout: v })} />
        </>
      );
    }

    case "browser_js":
      return (
        <>
          <AreaField label="脚本" value={str(data.script)} onChange={(v) => onChange({ script: v })} placeholder="return document.title" rows={6} />
          <NumberField label="超时（秒）" value={num(data.timeout, 15)} onChange={(v) => onChange({ timeout: v })} />
        </>
      );

    case "browser_screenshot":
      return (
        <CheckField label="整页截图" checked={bool(data.full_page, false)} onChange={(v) => onChange({ full_page: v })} />
      );

    default:
      return <div className="wf-props__empty">未知节点类型：{type}</div>;
  }
}

function ToolForm({ data, onChange }: {
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const menus = useMenuStore((s) => s.menus);
  const tools = useMenuStore((s) => s.tools);
  const menu = str(data.menu);
  const name = str(data.name);
  const list = menu ? (tools[menu] ?? []) : [];
  const meta = list.find((t) => t.name === name);
  const missing = !!menu && !!name && !meta;
  const linkLike = !!meta && (meta.runType === "链接打开" || meta.runType === "下载链接");

  return (
    <>
      <SelectField
        label="菜单栏"
        value={menu}
        options={[{ value: "", label: "（请选择）" }, ...menus.map((m) => ({ value: m.name, label: m.name }))]}
        onChange={(v) => onChange({ menu: v, name: "", nav: "" })}
      />
      <SelectField
        label="工具"
        value={name}
        options={[
          { value: "", label: menu ? "（请选择工具）" : "请先选择菜单栏" },
          ...list.map((t) => ({ value: t.name, label: `${t.nav} / ${t.name}` })),
        ]}
        onChange={(v) => {
          const t = list.find((x) => x.name === v);
          onChange({ name: v, nav: t?.nav ?? "" });
        }}
      />
      {missing ? (
        <div className="wf-props__warn">引用失效：工具「{name}」在「{menu}」中不存在，运行前校验会失败。</div>
      ) : null}
      {linkLike ? (
        <div className="wf-props__tip">该节点会打开外部浏览器，页面内操作请使用浏览器节点。</div>
      ) : null}
    </>
  );
}

/** ============ 表单基础控件 ============ */
function Field({ label, hint, action, children }: {
  label: string;
  hint?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="wf-field">
      <div className="wf-field__head">
        <span className="wf-field__label">{label}</span>
        {action}
      </div>
      {children}
      {hint ? <span className="wf-field__hint">{hint}</span> : null}
    </div>
  );
}

/** 变量插入按钮：列出上游节点输出，点击插入 ${节点id.字段} */
function VarMenu({ onPick }: { onPick: (token: string) => void }) {
  const groups = useContext(VarContext);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useDismiss(wrapRef, () => setOpen(false));

  useEffect(() => {
    if (!open || !btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(r.left, window.innerWidth - 292)),
      top: Math.min(r.bottom + 4, window.innerHeight - 300),
    });
  }, [open]);

  if (groups.length === 0) return null;
  return (
    <div className="wf-varwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={"wf-var-btn" + (open ? " is-active" : "")}
        title="插入上游变量"
        onClick={() => setOpen((v) => !v)}
      >
        {"{ }"}
      </button>
      {open ? (
        <div className="wf-varmenu" style={{ left: pos.left, top: pos.top }} role="menu">
          <div className="wf-varmenu__title">插入变量</div>
          {groups.map((g) => (
            <div className="wf-varmenu__group" key={g.id}>
              <div className="wf-varmenu__node">{g.label}</div>
              {g.fields.map((f) => (
                <button
                  key={f.token}
                  type="button"
                  className="wf-varmenu__item"
                  title={f.token}
                  onClick={() => { onPick(f.token); setOpen(false); }}
                >
                  <span className="wf-varmenu__field">{f.label}</span>
                  <code>{f.token}</code>
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function TextField({ label, value, onChange, placeholder, hint }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  hint?: string;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  const vars = useContext(VarContext);
  return (
    <Field
      label={label}
      hint={hint}
      action={vars.length ? <VarMenu onPick={(t) => insertAtCursor(ref.current, t, value, onChange)} /> : undefined}
    >
      <input ref={ref} className="wf-input" value={value} placeholder={placeholder} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function AreaField({ label, value, onChange, placeholder, rows = 3 }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  rows?: number;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const vars = useContext(VarContext);
  return (
    <Field
      label={label}
      action={vars.length ? <VarMenu onPick={(t) => insertAtCursor(ref.current, t, value, onChange)} /> : undefined}
    >
      <textarea ref={ref} className="wf-input wf-textarea" rows={rows} value={value} placeholder={placeholder} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function NumberField({ label, value, onChange, step = 1 }: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  step?: number;
}) {
  return (
    <Field label={label}>
      <input
        className="wf-input"
        type="number"
        min={0}
        step={step}
        value={Number.isFinite(value) ? value : 0}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </Field>
  );
}

function SelectField({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
}) {
  return (
    <Field label={label}>
      <select className="wf-input" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </Field>
  );
}

function CheckField({ label, checked, onChange }: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="wf-check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}
