import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import {
  addEdge, Background, Controls, MiniMap, ReactFlow,
  useEdgesState, useNodesState,
  type Connection, type Edge,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ArrowLeft, ChevronDown, ChevronRight, GitBranch, Loader2, Monitor, Pencil, Play, Plus, Save, Square, Terminal, Trash2, Wrench, X } from "lucide-react";
import { sendCommand } from "../services/ws";
import { useMenuStore } from "../features/menu/store";
import { useToast } from "../components/toast";
import { promptOpen } from "../components/PromptDialog";
import { CATEGORY_LABEL, NODE_META, NODE_ORDER, nodeTypes } from "../features/workflow/nodes";
import type { FlowNode, NodeCategory } from "../features/workflow/nodes";
import { bindWorkflowEvents, bindWorkflowRunEvents, RUN_STATUS_LABEL, useWorkflowStore } from "../features/workflow/store";
import type { Workflow, WorkflowNodeType, WorkflowSummary, WorkflowViewport } from "../features/workflow/store";
import "./WorkflowPage.css";

type FlowEdge = Edge;

const NODE_MIME = "application/x-daybreak-node";
const TOOL_MIME = "application/x-daybreak-tool";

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

  function openWorkflow(id: string) {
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
    openWorkflow(wf.id);
  }

  async function handleRename(item: WorkflowSummary) {
    const nn = await promptOpen(`重命名工作流「${item.name || "未命名工作流"}」`, item.name);
    if (nn === null) return;
    const ok = await rename(item.id, nn);
    if (ok) toast.ok(`已重命名为「${nn}」`);
    else toast.err("重命名失败");
  }

  async function submitDelete() {
    if (!delTarget) return;
    const ok = await remove(delTarget.id);
    setDelTarget(null);
    if (ok) toast.ok(`已删除工作流「${delTarget.name || "未命名工作流"}」`);
    else toast.err("删除失败");
  }

  return (
    <div className="wf-page">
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
              <button className="wf-card__main" onClick={() => openWorkflow(item.id)} title="打开画布">
                <span className="wf-card__name">{item.name || "未命名工作流"}</span>
                <span className="wf-card__meta">
                  {item.node_count} 个节点 · 更新于 {formatTime(item.updated_at)}
                </span>
              </button>
              <div className="wf-card__actions">
                <button className="wf-btn" onClick={() => openWorkflow(item.id)}>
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
    return <div className="wf-page"><div className="wf-empty"><Loader2 size={16} className="spin" /> 加载工作流中…</div></div>;
  }
  if (missing || !current || current.id !== id) {
    return <div className="wf-page"><div className="wf-empty">{missing || "工作流不存在"}</div></div>;
  }
  return <WorkflowEditor key={current.id} workflow={current} />;
}

function WorkflowEditor({ workflow }: { workflow: Workflow }) {
  const navigate = useNavigate();
  const toast = useToast();
  const [nodes, setNodes, onNodesChangeBase] = useNodesState<FlowNode>(toFlowNodes(workflow.nodes));
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState<FlowEdge>(toFlowEdges(workflow.edges));
  const [viewport, setViewport] = useState<WorkflowViewport>(workflow.viewport);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nativeBrowser, setNativeBrowser] = useState<boolean | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const instRef = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null);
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
    setEdges((es) => addEdge<FlowEdge>({ ...connection, id: newId() }, es));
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

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    const inst = instRef.current;
    const position = inst
      ? inst.screenToFlowPosition({ x: e.clientX, y: e.clientY })
      : { x: 200, y: 200 };

    const toolRaw = e.dataTransfer.getData(TOOL_MIME);
    if (toolRaw) {
      try {
        const t = JSON.parse(toolRaw) as { menu?: string; name?: string; nav?: string };
        if (t.menu && t.name) {
          addNode("tool", position, { menu: t.menu, name: t.name, nav: t.nav ?? "" });
          return;
        }
      } catch { /* 非法拖拽数据：忽略 */ }
    }

    const type = e.dataTransfer.getData(NODE_MIME) as WorkflowNodeType;
    if (!type || !NODE_META[type]) return;
    if (NODE_META[type].category === "browser" && nativeBrowser === false) {
      toast.err("浏览器节点仅 Windows 可用");
      return;
    }
    addNode(type, position);
  }

  function addAtCenter(type: WorkflowNodeType, data?: Record<string, unknown>) {
    if (NODE_META[type].category === "browser" && nativeBrowser === false) {
      toast.err("浏览器节点仅 Windows 可用");
      return;
    }
    const offset = nodes.length * 24;
    addNode(type, { x: 180 + offset, y: 140 + offset }, data);
  }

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

  function deleteNode(nodeId: string) {
    const ids = new Set([nodeId, ...selectedNodes.map((n) => n.id)]);
    setNodes((ns) => ns.filter((n) => !ids.has(n.id)));
    setEdges((es) => es.filter((e) => !ids.has(e.source) && !ids.has(e.target)));
    setSelectedId(null);
    markDirty();
  }

  function deleteSelected() {
    if (selectedNodes.length === 0 && activeNode) {
      deleteNode(activeNode.id);
      return;
    }
    if (selectedNodes.length === 0) return;
    const ids = new Set(selectedNodes.map((n) => n.id));
    setNodes((ns) => ns.filter((n) => !ids.has(n.id)));
    setEdges((es) => es.filter((e) => !ids.has(e.source) && !ids.has(e.target)));
    setSelectedId(null);
    markDirty();
  }

  function backToList() {
    if (dirty && !window.confirm("当前工作流有未保存的修改，确定返回列表？")) return;
    navigate("/workflows");
  }

  return (
    <div className="wf-page">
      <div className="wf-topbar">
        <button className="wf-btn" onClick={backToList} title="返回工作流列表">
          <ArrowLeft size={14} /> 返回列表
        </button>
        <span className="wf-topbar__name" title={workflow.name}>{workflow.name || "未命名工作流"}</span>
        {dirty ? <span className="wf-badge-dirty">未保存</span> : null}
        {runStatus ? (
          <span className={`wf-run-badge wf-run-badge--${runStatus}`}>
            {RUN_STATUS_LABEL[runStatus] ?? runStatus}
          </span>
        ) : null}
        <div className="wf-topbar__spacer" />
        <button
          className="wf-btn primary"
          onClick={() => void handleRun()}
          disabled={running || runBusy || saving}
          title="校验并运行当前工作流"
        >
          {running || runBusy ? <Loader2 size={13} className="spin" /> : <Play size={13} />} 运行
        </button>
        <button
          className="wf-btn danger"
          onClick={() => void handleStop()}
          disabled={!running || !runId}
          title={running && runId ? "停止当前运行" : "当前没有运行中的任务"}
        >
          <Square size={12} /> 停止
        </button>
        {nativeBrowser === true ? (
          <button
            className={`wf-btn${showPreview ? " active" : ""}`}
            onClick={() => setShowPreview((v) => !v)}
            title="在预览面板中显示内置浏览器（不影响运行）"
          >
            <Monitor size={13} /> {showPreview ? "隐藏浏览器" : "显示浏览器"}
          </button>
        ) : null}
        <button className="wf-btn" onClick={() => void handleValidate()}>校验</button>
        <button
          className="wf-btn danger"
          onClick={deleteSelected}
          disabled={selectedNodes.length === 0 && !activeNode}
        >
          <Trash2 size={13} /> 删除选中
        </button>
        <button className="wf-btn primary" onClick={() => void handleSave()} disabled={saving}>
          {saving ? <Loader2 size={14} className="spin" /> : <Save size={14} />} 保存
        </button>
      </div>

      {errors.length ? (
        <div className="wf-errors">
          {errors.map((e, i) => <div key={i}>{e}</div>)}
        </div>
      ) : null}

      <div className="wf-editor">
        <NodePalette nativeBrowser={nativeBrowser} onAdd={addAtCenter} />

        <div className="wf-workspace">
          <div
            className="wf-canvas"
            onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }}
            onDrop={onDrop}
          >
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
              onNodeClick={(_e, node) => setSelectedId(node.id)}
              onPaneClick={() => setSelectedId(null)}
              deleteKeyCode={["Delete", "Backspace"]}
              defaultViewport={workflow.viewport}
              minZoom={0.2}
              maxZoom={2}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={16} size={1} />
              <Controls showInteractive={false} />
              <MiniMap pannable zoomable />
            </ReactFlow>
          </div>

          {showPreview && nativeBrowser === true ? (
            <BrowserPreview workflowId={workflow.id} />
          ) : null}
        </div>

        <PropertyPanel
          node={activeNode}
          nativeBrowser={nativeBrowser}
          onChange={(patch) => { if (activeNode) updateNodeData(activeNode.id, patch); }}
          onDelete={() => { if (activeNode) deleteNode(activeNode.id); }}
        />
      </div>

      <RunDrawer
        nodes={nodes}
        open={runOpen}
        onToggle={() => setRunOpen((v) => !v)}
      />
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

/** ============ 左侧节点面板 ============ */
function NodePalette({ nativeBrowser, onAdd }: {
  nativeBrowser: boolean | null;
  onAdd: (type: WorkflowNodeType, data?: Record<string, unknown>) => void;
}) {
  const menus = useMenuStore((s) => s.menus);
  const tools = useMenuStore((s) => s.tools);
  const browserAvailable = nativeBrowser !== false;

  function dragStart(e: React.DragEvent, type: WorkflowNodeType) {
    e.dataTransfer.setData(NODE_MIME, type);
    e.dataTransfer.effectAllowed = "move";
  }

  function PaletteItem({ type, disabled, tip }: { type: WorkflowNodeType; disabled?: boolean; tip?: string }) {
    const meta = NODE_META[type];
    const Icon = meta.icon;
    return (
      <button
        className="wf-pal-item"
        draggable={!disabled}
        disabled={disabled}
        title={tip ?? `${meta.label}（拖入画布或点击添加）`}
        onDragStart={(e) => { if (!disabled) dragStart(e, type); }}
        onClick={() => { if (!disabled) onAdd(type); }}
      >
        <Icon size={13} />
        <span className="wf-pal-item__text">{meta.label}</span>
      </button>
    );
  }

  const categories: NodeCategory[] = ["system", "tool"];

  return (
    <aside className="wf-palette">
      <div className="wf-palette__hint">拖拽节点到画布，或点击添加</div>

      {categories.map((cat) => (
        <section className="wf-pal-group" key={cat}>
          <div className="wf-pal-group__title">{CATEGORY_LABEL[cat]}</div>
          {NODE_ORDER.filter((t) => NODE_META[t].category === cat).map((t) => (
            <PaletteItem key={t} type={t} />
          ))}
        </section>
      ))}

      <section className="wf-pal-group">
        <div className="wf-pal-group__title">
          浏览器节点
          {browserAvailable ? null : <span className="wf-pal-group__note">仅 Windows</span>}
        </div>
        {NODE_ORDER.filter((t) => NODE_META[t].category === "browser").map((t) => (
          <PaletteItem
            key={t}
            type={t}
            disabled={!browserAvailable}
            tip={browserAvailable ? undefined : "浏览器节点仅 Windows 可用"}
          />
        ))}
      </section>

      <section className="wf-pal-group">
        <div className="wf-pal-group__title">现有工具</div>
        {menus.length === 0 ? (
          <div className="wf-pal-empty">暂无工具菜单</div>
        ) : (
          menus.map((m) => (
            <details className="wf-pal-menu" key={m.name}>
              <summary>{m.name}</summary>
              {m.navigation_bar_name.map((nav) => {
                const items = (tools[m.name] ?? []).filter((t) => t.nav === nav);
                if (items.length === 0) return null;
                return (
                  <div className="wf-pal-nav" key={nav}>
                    <div className="wf-pal-nav__title">{nav}</div>
                    {items.map((t) => (
                      <button
                        key={t.name}
                        className="wf-pal-item wf-pal-item--tool"
                        draggable
                        title={`${m.name} / ${nav} / ${t.name}（${t.runType || "未设置启动方式"}）`}
                        onDragStart={(e) => {
                          e.dataTransfer.setData(TOOL_MIME, JSON.stringify({ menu: m.name, name: t.name, nav }));
                          e.dataTransfer.effectAllowed = "copy";
                        }}
                        onClick={() => onAdd("tool", { menu: m.name, name: t.name, nav })}
                      >
                        <Wrench size={12} />
                        <span className="wf-pal-item__text">{t.name}</span>
                      </button>
                    ))}
                  </div>
                );
              })}
            </details>
          ))
        )}
      </section>
    </aside>
  );
}

/** ============ 右侧属性面板 ============ */
function PropertyPanel({ node, nativeBrowser, onChange, onDelete }: {
  node: FlowNode | null;
  nativeBrowser: boolean | null;
  onChange: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
}) {
  if (!node) {
    return (
      <aside className="wf-props">
        <div className="wf-props__empty">选中画布中的节点后可编辑参数</div>
      </aside>
    );
  }
  const type = (node.type ?? "") as WorkflowNodeType;
  const meta = NODE_META[type];
  const browserDisabled = meta?.category === "browser" && nativeBrowser === false;

  return (
    <aside className="wf-props">
      <div className="wf-props__head">
        <span>{meta?.label ?? type}</span>
        <span className="wf-props__id">#{node.id}</span>
      </div>
      {browserDisabled ? (
        <div className="wf-props__warn">浏览器节点仅 Windows 可用，当前环境不支持。</div>
      ) : null}
      <fieldset className="wf-fieldset" disabled={browserDisabled}>
        <NodeForm type={type} data={node.data} onChange={onChange} />
      </fieldset>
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
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="wf-field">
      <span className="wf-field__label">{label}</span>
      {children}
      {hint ? <span className="wf-field__hint">{hint}</span> : null}
    </label>
  );
}

function TextField({ label, value, onChange, placeholder, hint }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  hint?: string;
}) {
  return (
    <Field label={label} hint={hint}>
      <input className="wf-input" value={value} placeholder={placeholder} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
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
  return (
    <Field label={label}>
      <textarea className="wf-input wf-textarea" rows={rows} value={value} placeholder={placeholder} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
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
