import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useParams } from "react-router";
import {
  addEdge, Background, BackgroundVariant, EdgeChangeset, MarkerType, MiniMap, NodeChangeset, ReactFlow, SelectionMode, ViewportPortal,
  useEdgesState, useNodesState,
  type Connection, type Edge, type FinalConnectionState,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AlertTriangle, Bot, Braces, Check, ChevronDown, ChevronRight, Clock, Copy, FileText, Folder, FolderOpen, GitBranch, Grid, Loader2, Map as MapIcon, Maximize, Menu, Monitor, MousePointer2, Pause, Pencil, Play, Plus, Puzzle, Search, Settings, ShieldCheck, Sparkles, Square, Trash2, Unlink, Wand2, Wrench, X, ZoomIn, ZoomOut } from "lucide-react";
import { sendCommand, apiUrl, bridgeToken, subscribeEvent, genId } from "../services/ws";
import { useMenuStore } from "../features/menu/store";
import { useToast } from "../components/toast";
import { promptOpen } from "../components/PromptDialog";
import { confirmOpen } from "../components/ConfirmDialog";
import { PromptOptimizeDialog, type PromptOptimizeKind } from "../components/PromptOptimizeDialog";
import { CATEGORY_LABEL, NODE_META, PALETTE_ORDER, nodeTypes } from "../features/workflow/nodes";
import type { FlowNode, NodeCategory } from "../features/workflow/nodes";
import { bindWorkflowEvents, bindWorkflowRunEvents, setWorkflowCanvasAutoSaver, setWorkflowCanvasSaver, setWorkflowNodeDataUpdater, useWorkflowStore } from "../features/workflow/store";
import type { Workflow, WorkflowGroup, WorkflowNodeType, WorkflowSummary, WorkflowVariable, WorkflowViewport, RunStatus } from "../features/workflow/store";
import { findRefsToNodes, useGlobalVarStore, validateVariables, variableToken } from "../features/workflow/variables";
import { WorkflowTabBar } from "../features/workflow/WorkflowTabBar";
import { useWorkflowStatusStore, useWorkflowStatus } from "../store/workflowStatus";
import { AgentSkillPicker } from "../features/workflow/agent/pickers/AgentSkillPicker";
import { AgentKnowledgePicker } from "../features/workflow/agent/pickers/AgentKnowledgePicker";
import { useWorkflowTabs } from "../features/workflow/tabs";
import {
  inputTypesOf, mergedInputsOf, outputTypesOf, savedDefaultsOf, usePluginStore,
  type PluginMeta, type PluginTool,
} from "../features/workflow/plugins";
import { useKnowledgeStore } from "../features/workflow/knowledge";
import { useSkillStore } from "../features/workflow/skills";
import { useMcpStore, type McpServer } from "../features/workflow/mcp";
import {
  AGENT_BROWSER_TOOLS, AGENT_BUILTIN_TOOLS, AgentMcpPicker, AgentPluginToolPicker,
  AgentSubagentPicker, KnowledgeManagerModal, McpManagerModal, PluginLibraryModal,
  SkillLibraryModal, SubagentManagerModal,
} from "../features/workflow/managers";
import { useSubagentStore } from "../features/workflow/subagents";
import { useSettingsModal } from "../store/settingsModal";
import { clampPanelOffset, clampPropsWidth, readWorkflowLayout, readWorkflowUiPrefs, updateWorkflowLayout, updateWorkflowUiPrefs } from "../features/workflow/uiPrefs";
import { SelectionToolbar } from "../features/workflow/SelectionToolbar";
import { Button, EmptyState, PageHeader, SearchInput, Skeleton } from "../ui";
import "./WorkflowPage.css";

type FlowEdge = Edge;

/** 幽灵线终点占位节点 id：「连线选节点」菜单打开时，渲染一条 源输出锚点 → 松手位置 的
 *  幽灵虚线（新节点将落在同一位置）。占位节点与幽灵边都只进**渲染派生数组**，
 *  绝不写入 nodes/edges 状态 → 不影响保存 / 撤销 / 同步 */
const GHOST_TERMINUS = "wf-ghost-terminus";
const GHOST_EDGE_ID = "wf-ghost-edge";

/** 幽灵线终点占位：1px 透明，DOM 不可见也不参与交互，仅供 React Flow 定位画线 */
function GhostTerminusNode() {
  return <div style={{ width: 1, height: 1, opacity: 0, pointerEvents: "none" }} />;
}

/**
 * 连线悬空时的幽灵虚线。xyflow v13 会静默丢弃「指向 1px 声明 handle 的幽灵目标边」
 * （节点在、边被丢），故不依赖 edges 通道，改用 ViewportPortal 在 flow 坐标系自绘一条
 * 「源输出锚点 → 落点」的虚线：随画布缩放/平移自动变换，落点即新节点将落位处。
 */
function GhostConnectionLine({ picker, nodes }: {
  picker: { flowX: number; flowY: number; connect?: { source: string; handlePos?: string } } | null;
  nodes: FlowNode[];
}) {
  const c = picker?.connect;
  if (!c || !picker) return null;
  const src = nodes.find((n) => n.id === c.source);
  if (!src) return null;
  const w = src.measured?.width ?? 280;
  const h = src.measured?.height ?? 90;
  const side = c.handlePos ?? "right";
  const ax = side === "left" ? src.position.x : side === "right" ? src.position.x + w : src.position.x + w / 2;
  const ay = side === "top" ? src.position.y : side === "bottom" ? src.position.y + h : src.position.y + h / 2;
  const bx = picker.flowX;
  const by = picker.flowY;
  return (
    <ViewportPortal>
      <svg className="wf-ghost-line" style={{ position: "absolute", left: 0, top: 0, width: 1, height: 1, overflow: "visible", pointerEvents: "none" }}>
        <path
          d={`M ${ax} ${ay} L ${bx} ${by}`}
          fill="none"
          stroke="var(--color-accent)"
          strokeWidth={2}
          strokeDasharray="5 4"
          opacity={0.7}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </ViewportPortal>
  );
}

function newId(): string {
  return genId().replace(/-/g, "").slice(0, 12);
}

/** 分组容器四周留白（打组 / refit 共用，避免两处写死值漂移） */
const GROUP_PAD = 16;

/** 展开运行详情框的节点置顶层：高于 auto 叠层与 bringToFront 的递增区间 */
const RUN_PANEL_Z = 100000;

/** 按「从组左上原点向右/下扩缩」重算所有 group 的宽高（box 跟随组内子节点）。
 *  只调整 group 的 style/data，不动子节点；无变化时返回原引用，供 setNodes bail 避免死循环。 */
function refitGroups(ns: FlowNode[]): FlowNode[] {
  const childMap = new Map<string, FlowNode[]>();
  for (const n of ns) {
    if (!n.parentId) continue;
    const arr = childMap.get(n.parentId);
    if (arr) arr.push(n);
    else childMap.set(n.parentId, [n]);
  }
  let changed = false;
  const next = ns.map((n) => {
    if (n.type !== "group") return n;
    const kids = childMap.get(n.id) ?? [];
    const pad = GROUP_PAD;
    let w = pad * 2;
    let h = pad * 2;
    if (kids.length > 0) {
      for (const k of kids) {
        w = Math.max(w, k.position.x + (k.measured?.width ?? 256) + pad);
        h = Math.max(h, k.position.y + (k.measured?.height ?? 80) + pad);
      }
    }
    const style = { width: w, height: h };
    const data = { ...n.data, width: w, height: h };
    const gData = n.data as Record<string, unknown> | undefined;
    if (n.style?.width === w && n.style?.height === h
      && gData?.width === w && gData?.height === h) {
      return n;
    }
    changed = true;
    return { ...n, style, data };
  });
  return changed ? next : ns;
}

/** 纯函数：工作流文档节点 → React Flow 节点（Agent 工作区「工作流」视图只读渲染复用，故导出） */
export function toFlowNodes(nodes: Workflow["nodes"]): FlowNode[] {
  // 先识别 group 节点，收集它们的绝对位置供子节点换算相对坐标
  const groupMap = new Map<string, { x: number; y: number; width: number; height: number }>();
  for (const n of nodes) {
    if (n.type === "group") {
      const data = (n.data ?? {}) as Record<string, unknown>;
      groupMap.set(n.id, {
        x: n.x,
        y: n.y,
        width: Number(data.width ?? 520) || 520,
        height: Number(data.height ?? 360) || 360,
      });
    }
  }

  const flow: FlowNode[] = nodes.map((n) => {
    const base: FlowNode = {
      id: n.id,
      type: n.type,
      position: { x: n.x, y: n.y },
      data: stripRuntimeData(n.data),
    };
    if (n.type === "group") {
      const data = (n.data ?? {}) as Record<string, unknown>;
      const w = Number(data.width ?? 520) || 520;
      const h = Number(data.height ?? 360) || 360;
      return {
        ...base,
        style: { width: w, height: h },
        zIndex: 0,
        selectable: true,
      };
    }
    // 子节点：parentId 指向的 group 存在时，position 转为相对坐标
    const groupId = n.data?.group_id as string | undefined;
    if (groupId && groupMap.has(groupId)) {
      const g = groupMap.get(groupId)!;
      return {
        ...base,
        parentId: groupId,
        position: { x: n.x - g.x, y: n.y - g.y },
      };
    }
    return base;
  });

  // 必须保证 group 节点数组排在它的子节点之前（React Flow 要求）
  const isGroup = (n: FlowNode) => n.type === "group";
  const sorted = flow.sort((a, b) => {
    const aIsGroup = isGroup(a);
    const bIsGroup = isGroup(b);
    if (aIsGroup && !bIsGroup) return -1;
    if (!aIsGroup && bIsGroup) return 1;
    return 0;
  });

  // 开始/结束节点支持多个，但至少要各有一个
  if (!sorted.some((n) => n.type === "start")) {
    sorted.unshift({ id: newId(), type: "start", position: { x: 120, y: 120 }, data: { variables: [] } });
  }
  if (!sorted.some((n) => n.type === "end")) {
    sorted.push({
      id: newId(),
      type: "end",
      position: { x: 440, y: 120 },
      data: { return_mode: "vars", return_items: [] },
    });
  }
  return sorted;
}

export function toFlowEdges(edges: Workflow["edges"]): FlowEdge[] {
  return edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.sourceHandle ?? undefined,
    targetHandle: e.targetHandle ?? undefined,
    // 箭头在渲染层补齐（保存时剔除）：重新打开画布后连线仍与新建时同样带箭头
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
  }));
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

/** 连线拖到目标节点任意位置（不必落在输入锚点）时，自动吸附到该节点的输入锚点 */
function snapConnectToNode(
  event: MouseEvent | TouchEvent,
  state: FinalConnectionState,
  setEdges: React.Dispatch<React.SetStateAction<FlowEdge[]>>,
): boolean {
  if (state.isValid || !state.fromNode) return false;
  const point = "changedTouches" in event ? event.changedTouches[0] : event;
  if (!point) return false;
  const nodeEl = document.elementFromPoint(point.clientX, point.clientY)
    ?.closest(".react-flow__node") as HTMLElement | null;
  const targetId = nodeEl?.getAttribute("data-id");
  if (!nodeEl || !targetId || targetId === state.fromNode.id) return false;
  const handleEl = nodeEl.querySelector(".react-flow__handle.target");
  if (!handleEl) return false; // 目标节点没有输入锚点（如开始节点）
  const targetHandle = handleEl.getAttribute("data-handleid") || null;
  setEdges((es) => addEdge<FlowEdge>({
    source: state.fromHandle?.nodeId ?? state.fromNode!.id,
    sourceHandle: state.fromHandle?.id ?? null,
    target: targetId,
    targetHandle,
    id: newId(),
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
  }, es));
  return true;
}

/** ============ 节点变量（${节点id.字段}）============ */
interface VarField {
  label: string;
  token: string;
  type?: string;
  /** 嵌套字段（对象按 key、数组按下标展开），用于变量选择器的层级展示 */
  children?: VarField[];
  /** 仅提示、不可插入的行（如数组截断提示） */
  disabled?: boolean;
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
  // 工作流节点输出由目标工作流结束节点决定，运行前读取 data.output_types
  workflow: [],
  code: ["stdout", "stderr", "exit_code"],
  if: ["result", "branch"],
  error: ["branch", "failed_node", "error"],
  loop: ["count", "results", "last"],
  batch: ["count", "results", "last"],
  aggregate: [],
  async_task: ["task_id", "status"],
  tool: ["ok", "message", "run_type", "folder", "selected"],
  command: ["stdout", "stderr", "exit_code"],
  http: ["status", "body", "headers"],
  llm: ["content", "model", "usage"],
  agent: ["content", "steps", "usage", "truncated", "warnings"],
  image_ai: ["url", "path", "images", "b64_json", "revised_prompt"],
  video_ai: ["url", "task_id", "status"],
  audio_ai: ["path", "format", "model"],
  delay: [],
  browser_open: ["url", "title"],
  browser_wait: ["found", "selector"],
  browser_click: ["ok"],
  browser_input: ["ok"],
  browser_extract: ["value"],
  browser_js: ["result"],
  browser_screenshot: ["path", "filename"],
};

/** 固定输出字段的变量类型（与执行器返回结构对齐） */
const NODE_OUTPUT_TYPES: Record<string, Record<string, string>> = {
  code: { stdout: "string", stderr: "string", exit_code: "integer" },
  if: { result: "boolean", branch: "string" },
  error: { branch: "string", failed_node: "string", error: "object" },
  loop: { count: "integer", results: "array<object>", last: "object" },
  batch: { count: "integer", results: "array<object>", last: "object" },
  async_task: { task_id: "string", status: "string" },
  tool: { ok: "boolean", message: "string", run_type: "string", folder: "string", selected: "string" },
  command: { stdout: "string", stderr: "string", exit_code: "integer" },
  http: { status: "integer", body: "object", headers: "object" },
  llm: { content: "string", model: "string", usage: "object" },
  agent: { content: "string", steps: "array<object>", usage: "object", truncated: "boolean" },
  image_ai: { url: "file:image", path: "file:image", images: "array<file:image>", b64_json: "string", revised_prompt: "string" },
  video_ai: { url: "file:video", task_id: "string", status: "string" },
  audio_ai: { path: "file:audio", format: "string", model: "string" },
  browser_open: { url: "string", title: "string" },
  browser_wait: { found: "boolean", selector: "string" },
  browser_click: { ok: "boolean" },
  browser_input: { ok: "boolean" },
  browser_extract: { value: "string" },
  browser_js: { result: "object" },
  browser_screenshot: { path: "file:image", filename: "string" },
};

/** AI 节点固定输入的默认类型 */
const AI_INPUT_DEFAULTS: Record<string, Record<string, string>> = {
  llm: { prompt: "string", system_prompt: "string", temperature: "number", max_input_tokens: "integer", max_tokens: "integer", reasoning_effort: "string", model: "string", base_url: "string", api_key: "string", timeout: "number" },
  image_ai: { prompt: "string", size: "enum", n: "integer", model: "string", base_url: "string", api_key: "string", timeout: "number" },
  video_ai: { prompt: "string", size: "enum", seconds: "integer", model: "string", base_url: "string", api_key: "string", timeout: "number" },
  audio_ai: { text: "string", voice: "enum", format: "enum", model: "string", base_url: "string", api_key: "string", timeout: "number" },
};

function inputFieldType(type: string, field: string, data: Record<string, unknown>): string | undefined {
  if (type === "start") return normalizeVarType(parseStartVars(data).find((v) => v.name === field)?.type ?? "string");
  if (type === "code") {
    for (const row of Array.isArray(data.input_vars) ? data.input_vars : []) {
      if (row && typeof row === "object") {
        const o = row as Record<string, unknown>;
        if (String(o.name ?? "").trim() === field) return normalizeVarType(String(o.type ?? "string"));
      }
    }
    return "string";
  }
  if (type === "workflow") {
    for (const row of Array.isArray(data.inputs) ? data.inputs : []) {
      if (row && typeof row === "object") {
        const o = row as Record<string, unknown>;
        if (String(o.name ?? "").trim() === field) return normalizeVarType(String(o.type ?? "string"));
      }
    }
    return "string";
  }
  if (type === "plugin") {
    const types = data.input_types && typeof data.input_types === "object"
      ? data.input_types as Record<string, unknown>
      : {};
    const raw = types[field];
    return raw == null ? undefined : normalizeVarType(String(raw));
  }
  const defaults = AI_INPUT_DEFAULTS[type];
  if (!defaults) return undefined;
  const overrides = data.input_types;
  const raw = overrides && typeof overrides === "object"
    ? (overrides as Record<string, unknown>)[field]
    : undefined;
  return normalizeVarType(str(raw, defaults[field] ?? "string"));
}

/** 节点输出字段的类型；用户声明的输出优先使用声明类型 */
function outputFieldType(type: string, field: string, data: Record<string, unknown>): string {
  if (type === "end") return endOutputTypeMap(data).get(field) ?? "string";
  if (type === "aggregate") return aggregateTypeMap(data).get(field) ?? "string";
  if (type === "code") return collectCodeOutputRows(data.output_vars).get(field) ?? "string";
  const overrides = data.output_types;
  if (overrides && typeof overrides === "object" && field in overrides) {
    return normalizeVarType(String((overrides as Record<string, unknown>)[field]));
  }
  return NODE_OUTPUT_TYPES[type]?.[field] ?? "string";
}

/** 数据键中不属于「节点参数/输出」的保留键（子画布 / 声明型输出 / 运行态标记） */
const RESERVED_DATA_KEYS = new Set([
  "body", "output_vars", "variables", "return_items", "attachments",
  "input_types", "output_types", "plugin_name", "tool_label",
  "plugin_description", "icon_path", "workspace", "tool_params",
]);

/** 节点「输入变量」：start 为声明的运行参数，workflow 为目标工作流输入，其余为参与运行的参数字段名 */
function nodeInputFields(type: string, data: Record<string, unknown>): string[] {
  if (type === "start") {
    return parseStartVars(data).map((v) => v.name).filter(Boolean);
  }
  if (type === "workflow") {
    const out = new Set<string>();
    for (const row of Array.isArray(data.inputs) ? data.inputs : []) {
      if (!row || typeof row !== "object") continue;
      const name = String((row as Record<string, unknown>).name ?? "").trim();
      if (name) out.add(name);
    }
    return [...out];
  }
  if (type === "plugin") {
    const inputs = data.inputs && typeof data.inputs === "object" && !Array.isArray(data.inputs)
      ? data.inputs as Record<string, unknown>
      : {};
    return Object.keys(inputs);
  }
  return Object.keys(data).filter((k) => !k.startsWith("__") && !RESERVED_DATA_KEYS.has(k));
}

/** 代码节点输出变量展开为「路径 → 类型」：Object 的内部字段递归展开（key2.key21） */
function collectCodeOutputRows(rows: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    const name = String(o.name ?? "").trim();
    if (!name) continue;
    const path = prefix ? `${prefix}.${name}` : name;
    const type = normalizeVarType(String(o.type ?? "string"));
    out.set(path, type);
    if (type === "object") collectCodeOutputRows(o.children, path, out);
  }
  return out;
}

/** 结束节点输出的「名称 → 类型」映射 */
function endOutputTypeMap(data: Record<string, unknown>): Map<string, string> {
  if (String(data.return_mode ?? "vars") === "text") return new Map([["text", "string"]]);
  const out = new Map<string, string>();
  for (const it of Array.isArray(data.return_items) ? data.return_items : []) {
    if (!it || typeof it !== "object") continue;
    const o = it as Record<string, unknown>;
    const name = String(o.name ?? "").trim();
    if (name) out.set(name, normalizeVarType(String(o.type ?? "string")));
  }
  return out;
}

/** 聚合节点输出的「名称 → 类型」映射 */
function aggregateTypeMap(data: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const it of Array.isArray(data.items) ? data.items : []) {
    if (!it || typeof it !== "object") continue;
    const o = it as Record<string, unknown>;
    const name = String(o.name ?? "").trim();
    if (name) out.set(name, normalizeVarType(String(o.type ?? "string")));
  }
  return out;
}

/** 结束节点输出字段：文本模式为 text，变量模式为声明的返回变量名 */
function endOutputFields(data: Record<string, unknown>): string[] {
  if (String(data.return_mode ?? "vars") === "text") return ["text"];
  const out: string[] = [];
  for (const it of Array.isArray(data.return_items) ? data.return_items : []) {
    if (it && typeof it === "object") {
      const name = String((it as Record<string, unknown>).name ?? "").trim();
      if (name) out.push(name);
    }
  }
  return out;
}

/** 节点「输出变量」：固定输出字段 + 动态声明（聚合变量 / 代码输出变量） */
function nodeOutputFields(type: string, data: Record<string, unknown>): string[] {
  const fields = new Set<string>(NODE_OUTPUT_FIELDS[type] ?? []);
  if (type === "end") {
    for (const f of endOutputFields(data)) fields.add(f);
  }
  if (type === "aggregate" && Array.isArray(data.items)) {
    for (const it of data.items) {
      if (it && typeof it === "object") {
        const name = String((it as Record<string, unknown>).name ?? "").trim();
        if (name) fields.add(name);
      }
    }
  }
  if (type === "code") {
    for (const p of collectCodeOutputRows(data.output_vars).keys()) fields.add(p);
  }
  if (data.output_types && typeof data.output_types === "object") {
    for (const name of Object.keys(data.output_types as Record<string, unknown>)) {
      if (name) fields.add(name);
    }
  }
  return [...fields];
}

/** 循环/批处理子画布输出：把 body 内各节点的输出字段展开成
 *  ${容器id.results.0.子节点id.字段}，供外部节点引用（0 为第一轮下标示例）。 */
function containerResultFields(nodeId: string, data: Record<string, unknown>): VarField[] {
  const body = data.body as { nodes?: unknown[] } | undefined;
  if (!Array.isArray(body?.nodes)) return [];
  const out: VarField[] = [];
  for (const raw of body.nodes) {
    if (!raw || typeof raw !== "object") continue;
    const n = raw as Record<string, unknown>;
    const subId = String(n.id ?? "").trim();
    const subType = String(n.type ?? "");
    if (!subId || !subType) continue;
    const subData = (n.data && typeof n.data === "object" ? n.data : {}) as Record<string, unknown>;
    const subLabel = NODE_META[subType as WorkflowNodeType]?.label ?? subType;
    const typeMap = new Map<string, string>();
    const fields = new Set<string>(NODE_OUTPUT_FIELDS[subType] ?? []);
    if (subType === "code") {
      for (const [p, t] of collectCodeOutputRows(subData.output_vars)) {
        fields.add(p);
        typeMap.set(p, t);
      }
    }
    if (subType === "end") {
      for (const [f, t] of endOutputTypeMap(subData)) {
        fields.add(f);
        typeMap.set(f, t);
      }
    }
    if (subType === "aggregate") {
      for (const [f, t] of aggregateTypeMap(subData)) {
        fields.add(f);
        typeMap.set(f, t);
      }
    }
    for (const f of fields) {
      if (!typeMap.has(f)) typeMap.set(f, outputFieldType(subType, f, subData));
    }
    for (const f of fields) {
      out.push({
        label: `results[0] · ${subLabel} · ${f}`,
        token: `\${${nodeId}.results.0.${subId}.${f}}`,
        type: typeMap.get(f),
      });
      // 结束节点额外提供「最后一轮」取值
      if (subType === "end") {
        out.push({
          label: `最后一轮 · ${subLabel} · ${f}`,
          token: `\${${nodeId}.last.${subId}.${f}}`,
          type: typeMap.get(f),
        });
      }
    }
  }
  return out;
}

/** 运行值推断变量类型（用于层级变量树展示 Array<Object> 等具体类型） */
function varTypeOfValue(value: unknown): string {
  if (Array.isArray(value)) {
    const first = value.find((v) => v !== null && v !== undefined);
    return first === undefined ? "array" : `array<${varTypeOfValue(first)}>`;
  }
  if (value && typeof value === "object") return "object";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (typeof value === "boolean") return "boolean";
  if (value === null) return "null";
  return "string";
}

const VAR_TREE_MAX_DEPTH = 8;
const VAR_TREE_MAX_ARRAY = 50;

/**
 * 把运行输出值展开为变量树：对象按字段展开，数组按下标展开，
 * token 与后端 ${节点id.a.0.b} 的解析规则保持一致。
 */
function varFieldTree(value: unknown, token: string, depth = 0): VarField[] {
  if (depth >= VAR_TREE_MAX_DEPTH) return [];
  if (Array.isArray(value)) {
    const out: VarField[] = value.slice(0, VAR_TREE_MAX_ARRAY).map((item, i) => {
      const childToken = `${token}.${i}`;
      return {
        label: `[${i}]`,
        token: childToken,
        type: varTypeOfValue(item),
        children: varFieldTree(item, childToken, depth + 1),
      };
    });
    if (value.length > VAR_TREE_MAX_ARRAY) {
      out.push({ label: `… 仅显示前 ${VAR_TREE_MAX_ARRAY} 项`, token: "", disabled: true });
    }
    return out;
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .filter(([k]) => !k.startsWith("__"))
      .map(([k, v]) => {
        const childToken = `${token}.${k}`;
        return {
          label: k,
          token: childToken,
          type: varTypeOfValue(v),
          children: varFieldTree(v, childToken, depth + 1),
        };
      });
  }
  return [];
}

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
    // 开始节点的变量是全局注册变量，即使未连线也始终可选
    .filter((n) => seen.has(n.id) || n.type === "start")
    .map((n) => {
      const type = String(n.type ?? "");
      const label = type === "plugin"
        ? (str(n.data.plugin_name) || "插件")
        : type === "workflow"
          ? (str(n.data.workflow_name) || "工作流")
          : (NODE_META[type as WorkflowNodeType]?.label ?? (type || "节点"));
      // 开始节点：声明变量即已注册变量，直接列出（含类型）
      if (type === "start") {
        const vars = parseStartVars(n.data);
        return {
          id: n.id,
          label: `${label} #${n.id}`,
          fields: vars.map((v) => ({
            label: v.name,
            token: `\${${n.id}.${v.name}}`,
            type: normalizeVarType(v.type || "string"),
          })),
        };
      }
      const fields = new Set(NODE_OUTPUT_FIELDS[type] ?? []);
      const typeMap = new Map<string, string>();
      // 变量聚合：声明的变量名即输出字段
      if (type === "aggregate") {
        for (const [f, t] of aggregateTypeMap(n.data)) {
          fields.add(f);
          typeMap.set(f, t);
        }
      }
      // 结束节点：声明的返回变量即输出字段
      if (type === "end") {
        for (const [f, t] of endOutputTypeMap(n.data)) {
          fields.add(f);
          typeMap.set(f, t);
        }
      }
      // 代码节点：用户声明的输出变量名可作为可引用字段（Object 内部字段递归展开）
      if (type === "code") {
        for (const [p, t] of collectCodeOutputRows(n.data.output_vars)) {
          fields.add(p);
          typeMap.set(p, t);
        }
      }
      // 工作流节点：读取目标工作流结束节点生成的输出类型，运行前即可引用
      if (type === "workflow") {
        const outputs = n.data.output_types;
        if (outputs && typeof outputs === "object") {
          for (const [f, t] of Object.entries(outputs as Record<string, unknown>)) {
            fields.add(f);
            typeMap.set(f, normalizeVarType(String(t ?? "string")));
          }
        }
      }
      // 插件节点：优先使用保存的输出类型；缺失时从插件清单实时回填
      if (type === "plugin") {
        let outputs = n.data.output_types;
        if (!outputs || typeof outputs !== "object" || Object.keys(outputs).length === 0) {
          const pid = str(n.data.plugin_id);
          const toolName = str(n.data.tool);
          const plugin = usePluginStore.getState().plugins.find((p) => p.id === pid);
          const tool = plugin?.tools.find((t) => t.name === toolName);
          if (tool) outputs = outputTypesOf(tool);
        }
        if (outputs && typeof outputs === "object") {
          for (const [f, t] of Object.entries(outputs as Record<string, unknown>)) {
            fields.add(f);
            typeMap.set(f, normalizeVarType(String(t ?? "string")));
          }
        }
      }
      const output = nodeStates[n.id]?.output;
      const runtimeRoot = output && typeof output === "object" && !Array.isArray(output)
        ? output as Record<string, unknown>
        : undefined;
      if (runtimeRoot) {
        Object.keys(runtimeRoot).forEach((k) => {
          if (!k.startsWith("__")) fields.add(k);
        });
      }
      for (const f of fields) {
        if (!typeMap.has(f)) typeMap.set(f, outputFieldType(type, f, n.data));
      }
      // 循环/批处理：把子画布内节点的输出展开为 results.0.子节点id.字段
      const nested = type === "loop" || type === "batch"
        ? containerResultFields(n.id, n.data)
        : [];
      return {
        id: n.id,
        label: `${label} #${n.id}`,
        fields: [
          ...[...fields].map((f) => {
            const token = `\${${n.id}.${f}}`;
            const declared = typeMap.get(f);
            const runtimeValue = runtimeRoot && f in runtimeRoot ? runtimeRoot[f] : undefined;
            const hasRuntime = runtimeValue !== undefined;
            const inferred = hasRuntime ? varTypeOfValue(runtimeValue) : undefined;
            // 声明的 array/object 往往过于笼统，运行时能推断出更具体的元素类型
            const type = declared === "array" || declared === "object"
              ? (inferred ?? declared)
              : (declared ?? inferred);
            return {
              label: f,
              token,
              type,
              children: hasRuntime ? varFieldTree(runtimeValue, token) : undefined,
            };
          }),
          ...nested,
        ],
      };
    })
    .filter((g) => g.fields.length > 0);
}

const VarContext = createContext<VarGroup[]>([]);

/** 作用域变量上下文：全局变量跨工作流共享，局部变量属于当前画布 */
interface ScopeVarsValue {
  globals: WorkflowVariable[];
  locals: WorkflowVariable[];
  onConfigure: (scope: "global" | "local") => void;
}

const ScopeVarsContext = createContext<ScopeVarsValue>({
  globals: [],
  locals: [],
  onConfigure: () => {},
});

/** 开始节点输入变量定义 */
export type StartVarDef = { name: string; type?: string; required?: boolean; value?: string };

function parseStartVars(data?: Record<string, unknown>): StartVarDef[] {
  const raw = data?.variables;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is Record<string, unknown> => !!v && typeof v === "object")
    .map((v) => ({
      name: String(v.name ?? "").trim(),
      type: String(v.type ?? "string"),
      required: Boolean(v.required),
      value: typeof v.value === "string" ? v.value : "",
    }))
    .filter((v) => v.name);
}

/** 汇总多个开始节点声明的运行参数（同名去重） */
function collectStartVars(nodes: { type?: string | null; data?: unknown }[]): StartVarDef[] {
  const out: StartVarDef[] = [];
  const seen = new Set<string>();
  for (const n of nodes) {
    if (n.type !== "start") continue;
    const data = (n.data && typeof n.data === "object" ? n.data : undefined) as
      Record<string, unknown> | undefined;
    for (const v of parseStartVars(data)) {
      if (!v.name || seen.has(v.name)) continue;
      seen.add(v.name);
      out.push(v);
    }
  }
  return out;
}

/** 工作流节点的输入映射项 */
interface WorkflowInputDef {
  name: string;
  type: string;
  value: string;
  required?: boolean;
}

/** 从目标工作流所有开始节点生成输入映射（同名去重，值留空） */
function workflowInputDefs(wf: Workflow): WorkflowInputDef[] {
  const out: WorkflowInputDef[] = [];
  const seen = new Set<string>();
  for (const n of Array.isArray(wf.nodes) ? wf.nodes : []) {
    if (n.type !== "start") continue;
    for (const v of parseStartVars(n.data)) {
      if (!v.name || seen.has(v.name)) continue;
      seen.add(v.name);
      out.push({ name: v.name, type: normalizeVarType(v.type || "string"), value: "", required: !!v.required });
    }
  }
  return out;
}

/** 从目标工作流所有结束节点生成输出预览（同名后者覆盖） */
function workflowOutputTypes(wf: Workflow): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of Array.isArray(wf.nodes) ? wf.nodes : []) {
    if (n.type !== "end") continue;
    for (const [name, type] of endOutputTypeMap(n.data)) out[name] = type;
  }
  return out;
}

/** 合并目标输入与已有映射：按名称保留已填写的值 */
function mergeWorkflowInputs(target: WorkflowInputDef[], current: unknown): WorkflowInputDef[] {
  const rows = (Array.isArray(current) ? current : []) as Record<string, unknown>[];
  const values = new Map<string, string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const name = String(row.name ?? "").trim();
    if (name) values.set(name, typeof row.value === "string" ? row.value : String(row.value ?? ""));
  }
  return target.map((item) => ({ ...item, value: values.get(item.name) ?? "" }));
}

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


/** 工作流 store 的 errors 统一走右上角详情 toast：多条逐行列出，8 秒后自动消失。
 *  校验错误由调用方直接弹 toast（不写入 errors），这里覆盖加载/保存/运行等其余错误。 */
function useWorkflowErrorToast() {
  const errors = useWorkflowStore((s) => s.errors);
  const toast = useToast();
  const lastSig = useRef("");
  useEffect(() => {
    if (errors.length === 0) {
      lastSig.current = "";
      return;
    }
    const sig = errors.join("\n");
    if (sig === lastSig.current) return; // 同一批错误只提示一次
    lastSig.current = sig;
    toast.err(
      errors.length > 1
        ? `操作失败（${errors.length} 项）：\n${errors.map((e) => `• ${e}`).join("\n")}`
        : errors[0],
      8000,
    );
  }, [errors, toast]);
}

/** ============ 工作流列表（/workflows） ============ */
export function WorkflowListPage() {
  const navigate = useNavigate();
  const toast = useToast();
  useWorkflowErrorToast();
  const list = useWorkflowStore((s) => s.list);
  const groups = useWorkflowStore((s) => s.groups);
  const loading = useWorkflowStore((s) => s.loading);
  /** 三色状态点：黄=运行中 / 绿=完成未查看(成功) / 红=失败未查看 */
  const { running, unviewed } = useWorkflowStatus();
  const loadList = useWorkflowStore((s) => s.loadList);
  const loadGroups = useWorkflowStore((s) => s.loadGroups);
  const createGroup = useWorkflowStore((s) => s.createGroup);
  const renameGroup = useWorkflowStore((s) => s.renameGroup);
  const setGroupColor = useWorkflowStore((s) => s.setGroupColor);
  const deleteGroup = useWorkflowStore((s) => s.deleteGroup);
  const reorderGroups = useWorkflowStore((s) => s.reorderGroups);
  const moveWorkflowToGroup = useWorkflowStore((s) => s.moveWorkflowToGroup);
  const create = useWorkflowStore((s) => s.create);
  const rename = useWorkflowStore((s) => s.rename);
  const remove = useWorkflowStore((s) => s.remove);

  const [creating, setCreating] = useState(false);
  const [docsOpen, setDocsOpen] = useState(false);
  const [newName, setNewName] = useState("未命名工作流");
  /** 新建时直接选分组（"" = 未分组，默认）；创建成功后经 moveWorkflowToGroup 移入 */
  const [newGroup, setNewGroup] = useState("");
  const [busy, setBusy] = useState(false);
  const [delTarget, setDelTarget] = useState<WorkflowSummary | null>(null);
  const [schedules, setSchedules] = useState<Record<string, ScheduleEntry>>({});
  const [scheduleTarget, setScheduleTarget] = useState<{
    item: WorkflowSummary;
    startVars: StartVarDef[];
  } | null>(null);
  // 分组（方案 B）：展开状态（存「展开集」，无记录=收缩、首次全收缩；localStorage 记忆上次状态，同 Agent/知识库列表页）
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem("workflows.groupOpen");
      const arr = raw ? JSON.parse(raw) : null;
      return new Set(Array.isArray(arr) ? arr.filter((k): k is string => typeof k === "string") : []);
    } catch { return new Set(); }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("workflows.groupOpen", JSON.stringify([...expandedGroups]));
    } catch { /* 隐私模式等写入失败不记忆 */ }
  }, [expandedGroups]);
  /** 列表页搜索词（纯前端过滤：工作流名称 / 所属分组名） */
  const [listQuery, setListQuery] = useState("");
  const [groupEditor, setGroupEditor] = useState<{ open: boolean; id: string; name: string; color: string }>(
    { open: false, id: "", name: "", color: "" });
  // 分组顶行拖拽排序：源 / 悬停目标用于视觉反馈，ref 在事件内同步读取
  const [groupDragId, setGroupDragId] = useState<string | null>(null);
  const [groupDragOverId, setGroupDragOverId] = useState<string | null>(null);
  const groupDragFromRef = useRef<string | null>(null);
  const groupSuppressClickRef = useRef(false);

  const loadSchedules = useCallback(async () => {
    try {
      const r = await sendCommand("workflow.schedule.list", {});
      const map: Record<string, ScheduleEntry> = {};
      for (const s of Array.isArray(r.schedules) ? r.schedules : []) {
        if (!s || typeof s !== "object") continue;
        const entry = s as ScheduleEntry;
        if (entry.workflow_id) map[String(entry.workflow_id)] = entry;
      }
      setSchedules(map);
    } catch {
      // 定时信息读取失败不影响工作流列表本身
    }
  }, []);

  useEffect(() => {
    void loadList();
    void loadGroups();
    void loadSchedules();
    // 停在「全部工作流」页 = 没有激活标签，顶栏/侧栏「工作流」入口据此回到列表页
    useWorkflowTabs.getState().setActive("");
    return bindWorkflowEvents();
  }, [loadList, loadGroups, loadSchedules]);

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
    if (!wf) return; // 详细失败原因由 errors → 右上角 toast 统一提示
    setCreating(false);
    const gid = newGroup; // 先捕获：下方清理状态不影响本帧已选值
    setNewGroup("");
    toast.ok(`已创建工作流「${wf.name}」`);
    if (gid) {
      // 方案 A：创建成功后立即移入所选分组（复用 moveWorkflowToGroup 的 save 通道）；失败不影响创建本身
      const ok = await moveWorkflowToGroup(wf.id, gid);
      const gname = groups.find((g) => g.id === gid)?.name ?? gid;
      if (ok) toast.ok(`已移入分组「${gname}」`);
      else toast.err(`移入分组「${gname}」失败，请在列表页手动移入`);
    }
    void openWorkflow(wf.id, wf.name);
  }

  async function handleRename(item: WorkflowSummary) {
    const nn = await promptOpen(`重命名工作流「${item.name || "未命名工作流"}」`, item.name);
    if (nn === null) return;
    const ok = await rename(item.id, nn);
    if (ok) {
      useWorkflowTabs.getState().rename(item.id, nn);
      toast.ok(`已重命名为「${nn}」`);
    }
  }

  async function openSchedule(item: WorkflowSummary) {
    try {
      const r = await sendCommand("workflow.get", { id: item.id });
      const wf = (r.workflow ?? {}) as { nodes?: { type?: string; data?: unknown }[] };
      setScheduleTarget({ item, startVars: collectStartVars(wf.nodes ?? []) });
    } catch (e) {
      toast.err(`读取工作流失败：${errText(e)}`);
    }
  }

  async function submitDelete() {
    if (!delTarget) return;
    const ok = await remove(delTarget.id);
    if (ok) useWorkflowTabs.getState().close(delTarget.id);
    setDelTarget(null);
    if (ok) {
      toast.ok(`已删除工作流「${delTarget.name || "未命名工作流"}」`);
      void loadSchedules();
    }
  }

  // ---- 分组（方案 B）----
  function groupColor(g: WorkflowGroup): string {
    if (g.color) return g.color;
    let h = 0;
    for (let i = 0; i < g.name.length; i++) h = (h * 31 + g.name.charCodeAt(i)) >>> 0;
    return `hsl(${h % 360} 55% 48%)`;
  }

  async function submitGroupEditor() {
    const name = groupEditor.name.trim() || "未命名分组";
    let ok = true;
    if (groupEditor.id) {
      ok = await renameGroup(groupEditor.id, name);
      if (groupEditor.color) ok = ok && await setGroupColor(groupEditor.id, groupEditor.color);
    } else {
      ok = await createGroup(name, groupEditor.color);
    }
    setGroupEditor((s) => ({ ...s, open: false }));
    if (ok) toast.ok(groupEditor.id ? "已更新分组" : "已新建分组");
  }

  async function removeGroup(g: WorkflowGroup) {
    const ok = await confirmOpen({
      title: "删除分组",
      message: `删除分组「${g.name}」不会删除其中的工作流，成员会移回「未分组」。确定？`,
      danger: true, confirmText: "删除",
    });
    if (!ok) return;
    await deleteGroup(g.id);
  }

  function toggleGroup(id: string) {
    setExpandedGroups((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  /** 分组区块：注册表里每个组 + 「未分组」兜底 */
  const sections = [
    ...groups.map((g) => ({
      id: g.id, name: g.name, color: groupColor(g), isUngrouped: false,
      workflows: list.filter((w) => w.folder_id === g.id),
    })),
    {
      id: "__none__", name: "未分组", color: "", isUngrouped: true,
      workflows: list.filter((w) => !w.folder_id),
    },
  ].filter((s) => !s.isUngrouped || s.workflows.length > 0 || groups.length === 0);

  /** 搜索过滤：命中工作流名称或分组名（分组名命中时整组保留），空分组不显示 */
  const filteredSections = (() => {
    const q = listQuery.trim().toLowerCase();
    if (!q) return sections;
    return sections
      .map((s) => ({
        ...s,
        workflows: s.name.toLowerCase().includes(q)
          ? s.workflows
          : s.workflows.filter((w) => (w.name || "").toLowerCase().includes(q)),
      }))
      .filter((s) => s.workflows.length > 0);
  })();
  const startCreate = () => { setNewName("未命名工作流"); setNewGroup(""); setCreating(true); };

  function wfStatus(id: string): "running" | "ok" | "err" | null {
    if (running.has(id)) return "running";
    const u = unviewed.get(id);
    return u ? (u.ok ? "ok" : "err") : null;
  }

  /** 分组聚合状态（优先级：running > err > ok > null） */
  function groupStatus(workflows: WorkflowSummary[]): "running" | "ok" | "err" | null {
    let hasRunning = false, hasErr = false, hasOk = false;
    for (const w of workflows) {
      if (running.has(w.id)) hasRunning = true;
      else {
        const u = unviewed.get(w.id);
        if (u) { if (u.ok) hasOk = true; else hasErr = true; }
      }
    }
    if (hasRunning) return "running";
    if (hasErr) return "err";
    if (hasOk) return "ok";
    return null;
  }

  function renderWorkflowCard(item: WorkflowSummary) {
    const sched = schedules[item.id];
    return (
      <div className="wf-card" key={item.id}>
        <button className="wf-card__main" onClick={() => void openWorkflow(item.id, item.name)} title="打开画布">
          <span className="wf-card__name">
            {item.name || "未命名工作流"}
            {wfStatus(item.id) ? (
              <span className={`nav-status-dot nav-status-dot--${wfStatus(item.id)}`} />
            ) : null}
          </span>
          <span className="wf-card__meta">
            {item.node_count} 个节点 · 更新于 {formatTime(item.updated_at)}
          </span>
          {sched ? (
            <span className={`wf-card__schedule${sched.enabled ? " is-on" : ""}`}>
              <Clock size={11} />
              定时：{sched.cron ? cronLabel(sched.cron) : "未设置"}
              {sched.enabled ? " · 已启用" : " · 已关闭"}
              {sched.last_fired_at ? ` · 上次 ${formatTime(sched.last_fired_at)}` : ""}
            </span>
          ) : null}
        </button>
        <div className="wf-card__actions">
          <button className="wf-btn" onClick={() => void openWorkflow(item.id, item.name)}>
            <GitBranch size={13} /> 打开
          </button>
          <button className="wf-btn" onClick={() => void handleRename(item)}>
            <Pencil size={13} /> 重命名
          </button>
          <select
            className="wf-card__move"
            title="移动到分组"
            value={item.folder_id || ""}
            onChange={(e) => void moveWorkflowToGroup(item.id, e.target.value)}
          >
            <option value="">未分组</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
          <button className="wf-btn" onClick={() => void openSchedule(item)}>
            <Clock size={13} /> 定时设置
          </button>
          <button className="wf-btn danger" onClick={() => setDelTarget(item)}>
            <Trash2 size={13} /> 删除
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wf-page wf-page--list">
      <WorkflowTabBar />
      <div className="wf-list__head">
        <PageHeader
          breadcrumb={[
            { label: "工作台", onClick: () => navigate("/") },
            { label: "工作流" },
          ]}
          icon={<GitBranch size={18} />}
          /* 统计随标题同行右置（与 Agent 列表页同版式）：去掉原独占一行的 description，收窄顶部高度 */
          title={
            <>
              工作流
              <span className="wf-list__stat">
                共 {list.length} 个工作流{groups.length ? ` · ${groups.length} 个分组` : ""}
              </span>
            </>
          }
          center={
            <>
              <SearchInput
                value={listQuery}
                onValueChange={setListQuery}
                placeholder="搜索工作流名称或分组"
                aria-label="搜索工作流"
              />
              {listQuery.trim() ? (
                <span className="wf-list__count">
                  匹配 {filteredSections.reduce((n, s) => n + s.workflows.length, 0)} 个
                </span>
              ) : null}
            </>
          }
          actions={
            <>
              <Button size="sm" variant="secondary" icon={<FileText size={14} />} onClick={() => setDocsOpen(true)}>
                工作流文档
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon={<Folder size={14} />}
                onClick={() => setGroupEditor({ open: true, id: "", name: "", color: "" })}
              >
                新建分组
              </Button>
              <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={startCreate}>
                新建工作流
              </Button>
            </>
          }
        />
      </div>

      <div className="wf-list">
        {loading && list.length === 0 ? (
          <div className="wf-list__skeleton">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} height={64} className="wf-list__skeleton-row" />
            ))}
          </div>
        ) : list.length === 0 ? (
          <EmptyState
            className="wf-list__empty"
            icon={<GitBranch size={20} />}
            title="还没有工作流"
            description="用节点画布编排跨步骤流程，支持定时执行与运行记录。"
            action={
              <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={startCreate}>
                新建工作流
              </Button>
            }
          />
        ) : filteredSections.length === 0 ? (
          <EmptyState
            className="wf-list__empty"
            icon={<Search size={20} />}
            title="没有匹配的工作流"
            description={`未找到包含「${listQuery.trim()}」的工作流名称或分组。`}
            action={<Button size="sm" variant="secondary" onClick={() => setListQuery("")}>清空搜索</Button>}
          />
        ) : (
          filteredSections.map((s) => {
            // 搜索中强制展开（命中项必须可见）；非搜索态按记忆的展开集渲染
            const isCollapsed = !expandedGroups.has(s.id) && !listQuery.trim();
            const grp = groups.find((g) => g.id === s.id);
            const dragEnabled = !s.isUngrouped && !listQuery.trim();
            return (
              <section className="agent-group" key={s.id}>
                <div
                  className={
                    "agent-group__head"
                    + (dragEnabled && groupDragId === s.id ? " is-dragging" : "")
                    + (groupDragOverId === s.id ? " drop-target" : "")
                  }
                  draggable={dragEnabled}
                  onClick={() => {
                    if (groupSuppressClickRef.current) return;
                    toggleGroup(s.id);
                  }}
                  onDragStart={(e) => {
                    if (!dragEnabled) return;
                    groupDragFromRef.current = s.id;
                    setGroupDragId(s.id);
                    e.dataTransfer.effectAllowed = "move";
                    try { e.dataTransfer.setData("text/plain", s.id); } catch { /* 旧浏览器 */ }
                  }}
                  onDragOver={(e) => {
                    if (!dragEnabled || !groupDragFromRef.current || groupDragFromRef.current === s.id) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (groupDragOverId !== s.id) setGroupDragOverId(s.id);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = groupDragFromRef.current;
                    groupDragFromRef.current = null;
                    setGroupDragOverId(null);
                    if (!dragEnabled || !from || from === s.id) return;
                    const ids = groups.map((g) => g.id);
                    const fromIdx = ids.indexOf(from);
                    const toIdx = ids.indexOf(s.id);
                    if (fromIdx < 0 || toIdx < 0) return;
                    ids.splice(fromIdx, 1);
                    ids.splice(toIdx, 0, from);
                    void reorderGroups(ids);
                  }}
                  onDragEnd={() => {
                    groupDragFromRef.current = null;
                    setGroupDragId(null);
                    setGroupDragOverId(null);
                    groupSuppressClickRef.current = true;
                    window.setTimeout(() => { groupSuppressClickRef.current = false; }, 0);
                  }}
                >
                  <span className="agent-group__caret">
                    {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  </span>
                  <span
                    className="agent-group__cube"
                    style={{ background: s.color || "var(--accent, #4f46e5)" }}
                  />
                  <span className="agent-group__name">
                    {s.name}
                    {groupStatus(s.workflows) ? (
                      <span className={`nav-status-dot nav-status-dot--${groupStatus(s.workflows)}`} />
                    ) : null}
                  </span>
                  <span className="agent-group__badge">{s.workflows.length}</span>
                  {!s.isUngrouped && grp ? (
                    <>
                      <button
                        className="agent-group__rename"
                        title="重命名分组"
                        onClick={(e) => { e.stopPropagation(); setGroupEditor({ open: true, id: grp.id, name: grp.name, color: grp.color }); }}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className="agent-group__del"
                        title="删除分组（成员移回未分组）"
                        onClick={(e) => { e.stopPropagation(); void removeGroup(grp); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </>
                  ) : null}
                </div>
                {!isCollapsed ? (
                  <div className="agent-group__body">
                    {s.workflows.length
                      ? s.workflows.map(renderWorkflowCard)
                      : <div className="agent-group__empty">该分组下暂无工作流</div>}
                  </div>
                ) : null}
              </section>
            );
          })
        )}
      </div>

      {docsOpen ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setDocsOpen(false); }}>
          <div className="wf-doc" role="dialog" aria-modal="true">
            <header className="wf-doc__head">
              <FileText size={16} />
              <strong>工作流使用说明</strong>
              <button className="prompt-dialog__close" title="关闭" onClick={() => setDocsOpen(false)}>
                <X size={14} />
              </button>
            </header>
            <div className="wf-doc__body">
              <section>
                <h4>1. 画布操作</h4>
                <ul>
                  <li><b>添加节点</b>：右键画布空白处，或点底部工具栏「添加节点」，在弹出的面板里选择节点类型，节点会落在画布中。</li>
                  <li><b>添加子节点</b>：循环 / 批处理 / 异步任务节点在属性面板点「编辑子画布」，进入子画布后用同样的右键或「添加节点」方式创建节点。</li>
                  <li><b>配置节点</b>：单击节点，在右侧属性面板填写参数；面板左边界可拖动调宽，标题栏可拖动移动。</li>
                  <li><b>移动节点</b>：直接拖动节点卡片；<b>多选</b>：Shift + 左键单击叠加选择；Ctrl + 左键拖拽 = 框选。</li>
                  <li><b>连线</b>：从节点右侧圆点拖到下一个节点左侧圆点；拖动已有连线的箭头端点可改接或拖到空白处松开删除。</li>
                  <li><b>删除</b>：选中节点后按 Delete，或右键节点选择删除。开始 / 结束节点可新增多个，但至少各保留一个。</li>
                  <li><b>底部工具栏</b>：缩放、缩略图、整理画布、添加节点、校验、保存、运行/停止。</li>
                </ul>
              </section>
              <section>
                <h4>2. 节点类型</h4>
                <ul>
                  <li><b>开始（可多个）</b>：流程入口，可声明输入变量（变量名 / 类型 / 必填），运行时弹窗按变量名填写。</li>
                  <li><b>结束（可多个）</b>：流程出口，可设置返回变量映射或返回文本；多个结束节点各自产出结果。</li>
                  <li><b>代码运行</b>：执行 Python / JavaScript(Node) 代码，输出 stdout、stderr、exit_code；代码中可用 <code>{"${节点id.字段}"}</code>。</li>
                  <li><b>IF 选择器</b>：按条件走「是 / 否」两条分支，节点右侧有两个输出圆点，分别连到不同下游。</li>
                  <li><b>循环 / 批处理 / 异步任务</b>：容器节点，属性面板点「编辑子画布」进入子画布，在里面继续添加节点并连线。循环体可用 <code>{"${loop.index}"}</code>、<code>{"${loop.item}"}</code>；批处理体用 <code>{"${batch.index}"}</code>、<code>{"${batch.item}"}</code>。</li>
                  <li><b>变量聚合</b>：把多个变量合并成一个对象输出，下游用 <code>{"${聚合节点id.变量名}"}</code> 引用。</li>
                  <li><b>工具 / 命令 / HTTP 请求 / 延时</b>：执行工作台工具、本机命令、接口调用与等待。</li>
                  <li><b>浏览器节点</b>（仅 Windows）：打开网页、等待元素、点击、输入、提取、执行 JS、截图。</li>
                </ul>
              </section>
              <section>
                <h4>3. 变量传递</h4>
                <p>在文本类参数中输入 <code>{"${节点id.字段}"}</code> 即可引用上游节点输出，例如 <code>{"${n2.value}"}</code>。</p>
                <ul>
                  <li>点击输入框右侧的「{"{}"}」按钮，会动态列出与当前节点相连的全部上游节点输出；开始节点声明的变量始终可选。</li>
                  <li>上游节点运行成功后，其输出字段会自动注册到下拉列表中。</li>
                  <li>开始节点声明的变量用 <code>{"${开始节点id.变量名}"}</code> 引用。</li>
                  <li>引用不存在或字段缺失时，运行会以 <code>VAR_NOT_FOUND</code> 失败并提示具体变量。</li>
                </ul>
              </section>
              <section>
                <h4>4. 运行与调试</h4>
                <ul>
                  <li>点「运行」后先做图校验（开始/结束节点数量、连线端点、是否有环、工具引用是否有效）。</li>
                  <li>开始节点存在变量时会先弹窗填写运行参数（必填项校验）。</li>
                  <li>节点执行完成后，节点下方出现状态条：运行成功 / 失败、耗时，展开可查看输入、输出与错误。</li>
                  <li>运行中可点「停止」中断；命令节点会被强制结束。</li>
                </ul>
              </section>
              <section>
                <h4>5. 图片 / 视频 / 音频渲染</h4>
                <ul>
                  <li><b>图片</b>：节点运行结果框直接显示缩略图，点击图片或右上角「放大」可全屏预览；支持远程 URL、data URL 与本地图片路径（png / jpg / jpeg / gif / webp / bmp）。</li>
                  <li><b>视频</b>：结果框内嵌播放器，可播放与拖动进度；点「放大」在弹层中播放（默认不自动播放）。支持 mp4 / webm / ogg / m4v。</li>
                  <li><b>音频</b>：结果框内嵌音频播放器；支持 mp3 / wav / ogg / m4a / aac / flac。</li>
                  <li><b>类型声明</b>：把结束节点、变量聚合、代码或 AI 节点的输出声明为 Image / Video / Audio（或对应数组类型）时，即使地址没有扩展名也会按对应媒体渲染；未声明时按扩展名自动识别。</li>
                  <li><b>本地文件</b>：本地路径由本机桥接接口读取并支持分段加载，路径必须在运行工作流的机器上真实存在。</li>
                  <li><b>失败回退</b>：MOV / MKV / AVI 等不在支持范围，或远程地址防盗链、签名过期、不是媒体直链时，会自动回退为文本路径，可复制后手动打开。</li>
                  <li><b>数组输出</b>：Array&lt;Image&gt; / Array&lt;Video&gt; / Array&lt;Audio&gt; 会逐个渲染。</li>
                </ul>
              </section>
              <section>
                <h4>6. 数据保存</h4>
                <p>每个工作流独立保存为 <code>data/workflows/&lt;id&gt;.json</code>，不会写入工作台的全局配置，可放心编辑。</p>
              </section>
            </div>
            <footer className="wf-doc__foot">
              <button className="wf-btn primary" onClick={() => setDocsOpen(false)}>知道了</button>
            </footer>
          </div>
        </div>
      ) : null}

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
            {/* 创建即分组：默认「未分组」；选中分组时创建成功后自动移入（方案 A） */}
            <select
              className="prompt-dialog__input"
              style={{ marginTop: 8 }}
              value={newGroup}
              title="创建后所属分组（默认未分组）"
              onChange={(e) => setNewGroup(e.target.value)}
            >
              <option value="">未分组</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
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

      {groupEditor.open ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setGroupEditor((s) => ({ ...s, open: false })); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              {groupEditor.id ? "重命名分组" : "新建分组"}
              <button className="prompt-dialog__close" title="取消" onClick={() => setGroupEditor((s) => ({ ...s, open: false }))}><X size={14} /></button>
            </div>
            <input
              className="prompt-dialog__input"
              autoFocus
              value={groupEditor.name}
              spellCheck={false}
              placeholder="分组名称"
              onChange={(e) => setGroupEditor((s) => ({ ...s, name: e.target.value }))}
              onKeyDown={(e) => { if (e.key === "Enter") void submitGroupEditor(); }}
            />
            <div className="prompt-dialog__row">
              <label className="agent-group__color">
                <input
                  type="color"
                  value={groupEditor.color || "#4f46e5"}
                  onChange={(e) => setGroupEditor((s) => ({ ...s, color: e.target.value }))}
                />
                <span>分组颜色</span>
              </label>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setGroupEditor((s) => ({ ...s, open: false }))}>取消</button>
                <button className="prompt-dialog__btn primary" onClick={() => void submitGroupEditor()}>
                  {groupEditor.id ? "保存" : "创建"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {scheduleTarget ? (
        <ScheduleDialog
          workflowId={scheduleTarget.item.id}
          startVars={scheduleTarget.startVars}
          onClose={() => {
            setScheduleTarget(null);
            void loadSchedules();
          }}
        />
      ) : null}
    </div>
  );
}

/** ============ 画布编辑（/workflows/:id） ============ */
export function WorkflowEditorPage() {
  const { id = "" } = useParams<{ id: string }>();
  const open = useWorkflowStore((s) => s.open);
  const current = useWorkflowStore((s) => s.current);
  const reloadToken = useWorkflowStore((s) => s.reloadToken);
  const loadLatestRun = useWorkflowStore((s) => s.loadLatestRun);
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState("");
  useWorkflowErrorToast();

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
        // 进入该工作流 = 已查看：清除「完成未查看」标记（标签三色点唯一清除点，
        // 主窗/浮窗经 localStorage + storage 事件互清，见 workflowStatus store）
        useWorkflowStatusStore.getState().markViewed(wf.id);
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
  // reloadToken：外部更新（其他窗口 / 画布 Agent）后重新挂载，读取最新画布内容
  return <WorkflowEditor key={`${current.id}:${reloadToken}`} workflow={current} />;
}

function WorkflowEditor({ workflow }: { workflow: Workflow }) {
  const toast = useToast();
  const navigate = useNavigate();
  const initialNodes = useMemo(() => toFlowNodes(workflow.nodes), [workflow.nodes]);
  const [nodes, setNodes, onNodesChangeBase] = useNodesState<FlowNode>(initialNodes);
  // 只保留两端节点都存在的连线：去重边界节点后，指向被移除节点的旧连线一并丢弃
  const initialNodeIds = useMemo(() => new Set(initialNodes.map((n) => n.id)), [initialNodes]);
  const initialEdges = useMemo(
    () => toFlowEdges(workflow.edges).filter((e) => initialNodeIds.has(e.source) && initialNodeIds.has(e.target)),
    [workflow.edges, initialNodeIds],
  );
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState<FlowEdge>(initialEdges);
  // v3.2.8 层叠管理：节点 zIndex 单调递增计数器（点击/拖拽结束/右键/复制 时提层 → 最近操作的节点恒在最上层）
  const maxZRef = useRef(0);
  // 运行详情框展开态（store），驱动下方「置顶」层叠；须声明在 bringToFront 之前
  const openRunPanels = useWorkflowStore((s) => s.openRunPanels);
  const bringToFront = useCallback((id: string) => {
    if (openRunPanels[id]) {
      // 详情框展开的节点保持置顶层，不被 maxZRef 降级
      setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, zIndex: RUN_PANEL_Z } : n)));
      return;
    }
    maxZRef.current += 1;
    const z = maxZRef.current;
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, zIndex: z } : n)));
  }, [setNodes, openRunPanels]);

  // 展开运行详情框的节点 → 置顶层 RUN_PANEL_Z（高于 auto 叠层与 bringToFront），
  // 使其向下展开的详情框不被空间上位于其下方的节点遮挡；收起时删回 auto 叠层
  useEffect(() => {
    setNodes((ns) => {
      let changed = false;
      const next = ns.map((n) => {
        if (openRunPanels[n.id]) {
          if (n.zIndex === RUN_PANEL_Z) return n;
          changed = true;
          return { ...n, zIndex: RUN_PANEL_Z };
        }
        if (n.zIndex === RUN_PANEL_Z) {
          const c = { ...n };
          delete c.zIndex;
          changed = true;
          return c;
        }
        return n;
      });
      return changed ? next : ns;
    });
  }, [openRunPanels, setNodes]);

  /** 当前选中节点数与是否含 group（供 SelectionToolbar 可用性判断） */
  const selectedCount = useMemo(() => nodes.filter((n) => n.selected).length, [nodes]);
  const hasGroupInSelection = useMemo(
    () => nodes.some((n) => n.selected && n.type === "group"),
    [nodes],
  );
  const [viewport, setViewport] = useState<WorkflowViewport>(workflow.viewport);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nativeBrowser, setNativeBrowser] = useState<boolean | null>(null);
  const [uiPrefs] = useState(readWorkflowUiPrefs);
  const [showPreview, setShowPreview] = useState(false);
  const [showMiniMap, setShowMiniMap] = useState(uiPrefs.showMiniMap);
  const [snap, setSnap] = useState(uiPrefs.snap);
  const [toolbarOffset, setToolbarOffset] = useState(uiPrefs.toolbarOffset);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const toolbarOffsetRef = useRef(uiPrefs.toolbarOffset);
  const uiPrefsRef = useRef({
    toolbarOffset: uiPrefs.toolbarOffset,
    showMiniMap: uiPrefs.showMiniMap,
    snap: uiPrefs.snap,
  });
  const toolbarDragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; maxX: number; maxY: number } | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [runParams, setRunParams] = useState<{
    id: string;
    fields: { name: string; required: boolean; value: string }[];
  } | null>(null);
  /** 运行参数弹窗提交：校验必填 → 启动运行 → 关弹窗；「运行」按钮与输入框 Enter 共用 */
  const submitRun = () => {
    if (!runParams) return;
    const fields = runParams.fields;
    const missing = fields.find((f) => f.required && !f.value.trim());
    if (missing) {
      toast.err(`「${missing.name}」为必填项`);
      return;
    }
    const inputs: Record<string, string> = {};
    for (const f of fields) inputs[f.name] = f.value;
    setRunParams(null);
    void launchRun(inputs);
  };
  const [picker, setPicker] = useState<{
    x: number;
    y: number;
    flowX: number;
    flowY: number;
    anchor: "cursor" | "panel";
    /** 从输出圆点拖出、落在空白处时携带：选完节点后自动把这条线接到新节点输入 */
    connect?: { source: string; sourceHandle: string | null; /** 连线场景菜单相对松手点的摆放侧（避让幽灵虚线） */ side?: "left" | "right"; /** 源输出锚点方位（left/right/top/bottom），自绘幽灵线起点用 */ handlePos?: string };
  } | null>(null);
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; ids: string[] } | null>(null);
  const [pluginLib, setPluginLib] = useState<typeof picker>(null);
  /** 工作流选择器：记住添加节点面板位置，选中目标后在该位置落节点 */
  const [workflowPicker, setWorkflowPicker] = useState<typeof picker>(null);
  const [subflow, setSubflow] = useState<{ nodeId: string } | null>(null);
  /** 画布局部变量（随工作流 JSON 顶层 variables 保存） */
  const [localVars, setLocalVars] = useState<WorkflowVariable[]>(() => workflow.variables ?? []);
  /** 变量配置模态框作用域：null 表示未打开 */
  const [varModal, setVarModal] = useState<"global" | "local" | null>(null);
  const globalVars = useGlobalVarStore((s) => s.variables);
  const loadGlobalVars = useGlobalVarStore((s) => s.load);
  const instRef = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<WorkflowViewport>(workflow.viewport);
  /** 悬停自动选中最靠近鼠标的连线：记录当前自动选中的连线与拖拽态，避免误选 */
  const hoverEdgeRef = useRef<string | null>(null);
  const nodeDragRef = useRef(false);
  const moveRafRef = useRef<number>(0);
  /** 拖拽平移画布门控（canvas onPointerDown 置真 / 全局 pointerup 置假），供 onMoveStart 区分平移与滚轮缩放 */
  const panDownRef = useRef(false);

  /** 选区工具条：紧贴选区包围盒上沿 8px，随平移/缩放/拖动实时跟随 */
  const selToolbarRef = useRef<HTMLDivElement | null>(null);
  const [selToolbarPos, setSelToolbarPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const visible = selectedCount >= 2 || hasGroupInSelection;
    if (!visible) { setSelToolbarPos(null); return; }
    const inst = instRef.current;
    const canvas = canvasRef.current;
    if (!inst || !canvas) return;
    const sel = nodes.filter((n) => n.selected);
    if (sel.length === 0) { setSelToolbarPos(null); return; }
    // 顶层项：自身被选中且父组未被选中（组内子节点跟随组，不单独参与定位）
    const selIds = new Set(sel.map((n) => n.id));
    const items = sel.filter((n) => !(n.parentId && selIds.has(n.parentId)));
    // 包围盒（顶层项 position 即绝对坐标）
    let minX = Infinity, minY = Infinity, maxX = -Infinity;
    for (const n of items) {
      const w = n.type === "group" ? (Number(n.data?.width ?? 520) || 520) : (n.measured?.width ?? 256);
      minX = Math.min(minX, n.position.x);
      minY = Math.min(minY, n.position.y);
      maxX = Math.max(maxX, n.position.x + w);
    }
    // 选区顶边中点 → 视口(client)坐标，再换算为相对 .wf-canvas 的坐标
    const anchor = inst.flowToScreenPosition({ x: (minX + maxX) / 2, y: minY });
    const cRect = canvas.getBoundingClientRect();
    const bar = selToolbarRef.current;
    const barW = bar?.offsetWidth ?? 240;
    const barH = bar?.offsetHeight ?? 40;
    const canvasW = canvas.clientWidth;
    const canvasH = canvas.clientHeight;
    // 水平夹取在画布内（工具条中心对齐选区）；垂直：选区上沿再上 8px，且不出画布
    const left = Math.max(barW / 2 + 6, Math.min(anchor.x - cRect.left, canvasW - barW / 2 - 6));
    const top = Math.max(6, Math.min(anchor.y - cRect.top - 8, canvasH - barH - 6));
    setSelToolbarPos({ left, top });
  }, [nodes, viewport, selectedCount, hasGroupInSelection]);

  // 分组背景自适应：组内子节点位置/成员一变化（拖拽、排列、复制、删除、解组、挂载）就重算
  // 各 group 宽高，让 box 从左上原点向右/下套住节点；refitGroups 无变化时返回原引用 → setNodes
  // bail 出，不会死循环。触发它的动作（拖拽/增删）已各自 markDirty，这里不再重复。
  useLayoutEffect(() => {
    setNodes((ns) => refitGroups(ns));
  }, [nodes, setNodes]);

  // 拖拽平移门控复位：全局 pointerup / pointercancel 清除 panDownRef（canvas onPointerDown 负责置真）
  useEffect(() => {
    const clear = () => { panDownRef.current = false; };
    window.addEventListener("pointerup", clear);
    window.addEventListener("pointercancel", clear);
    return () => {
      window.removeEventListener("pointerup", clear);
      window.removeEventListener("pointercancel", clear);
    };
  }, []);

  // 外部文档同步（画布 Agent 应用/撤销、其他窗口写入）：就地更新画布，不重挂编辑器，
  // 这样右侧 Agent 面板与聊天记录不会丢失。自己的保存不会递增 syncToken。
  const syncToken = useWorkflowStore((s) => s.syncToken);
  const syncedTokenRef = useRef(syncToken);
  useEffect(() => {
    if (syncToken === syncedTokenRef.current) return;
    syncedTokenRef.current = syncToken;
    const nextNodes = toFlowNodes(workflow.nodes);
    const ids = new Set(nextNodes.map((n) => n.id));
    setNodes(nextNodes);
    setEdges(toFlowEdges(workflow.edges).filter((e) => ids.has(e.source) && ids.has(e.target)));
    setLocalVars(workflow.variables ?? []);
    viewportRef.current = workflow.viewport ?? viewportRef.current;
    setViewport(workflow.viewport ?? viewportRef.current);
    setSelectedId(null);
    setSubflow(null);
    setPicker(null);
    setNodeMenu(null);
    setPluginLib(null);
    setWorkflowPicker(null);
    window.setTimeout(() => instRef.current?.fitView({ padding: 0.2, duration: 300 }), 60);
  }, [syncToken, workflow, setNodes, setEdges]);

  /** 恢复的工具栏位置可能来自更大的窗口；挂载、窗口或画布/工具栏尺寸变化时重新夹取到画布内 */
  useEffect(() => {
    let raf = 0;
    const apply = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        const cur = uiPrefsRef.current.toolbarOffset;
        const next = clampToolbarOffset(cur);
        if (next.x === cur.x && next.y === cur.y) return;
        toolbarOffsetRef.current = next;
        uiPrefsRef.current = { ...uiPrefsRef.current, toolbarOffset: next };
        setToolbarOffset(next);
        updateWorkflowUiPrefs({ toolbarOffset: next });
      });
    };
    apply();
    window.addEventListener("resize", apply);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(apply) : null;
    if (observer) {
      if (canvasRef.current) observer.observe(canvasRef.current);
      if (toolbarRef.current) observer.observe(toolbarRef.current);
    }
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", apply);
      observer?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const saving = useWorkflowStore((s) => s.saving);
  const dirty = useWorkflowStore((s) => s.dirty);
  const conflict = useWorkflowStore((s) => s.conflict);
  const reloadCurrent = useWorkflowStore((s) => s.reloadCurrent);
  const clearConflict = useWorkflowStore((s) => s.clearConflict);
  const revision = useWorkflowStore((s) => s.revision);
  const saveState = useWorkflowStore((s) => s.saveState);
  const saveError = useWorkflowStore((s) => s.saveError);
  const markDirty = useWorkflowStore((s) => s.markDirty);
  const saveCurrent = useWorkflowStore((s) => s.saveCurrent);
  const validateCurrent = useWorkflowStore((s) => s.validateCurrent);
  const startRun = useWorkflowStore((s) => s.startRun);
  const stopRun = useWorkflowStore((s) => s.stopRun);
  const pauseRun = useWorkflowStore((s) => s.pauseRun);
  const resumeRun = useWorkflowStore((s) => s.resumeRun);
  const running = useWorkflowStore((s) => s.running);
  const paused = useWorkflowStore((s) => s.paused);
  const runId = useWorkflowStore((s) => s.runId);
  const nodeStates = useWorkflowStore((s) => s.nodeStates);
  /** 工作流列表：工作流节点选择目标与目标失效提示共用 */
  const workflowList = useWorkflowStore((s) => s.list);
  const loadWorkflowList = useWorkflowStore((s) => s.loadList);
  useEffect(() => {
    if (workflowList.length === 0) void loadWorkflowList();
  }, [workflowList.length, loadWorkflowList]);

  /** 全部开始节点声明的运行参数（同名去重；运行弹窗与定时配置共用） */
  const startVarFields = useMemo(() => collectStartVars(nodes), [nodes]);

  const loadPlugins = usePluginStore((s) => s.load);
  useEffect(() => { void loadPlugins(); }, [loadPlugins]);

  // 全局变量：挂载时加载，后端写入后广播 workflow.globals.changed 再刷新
  useEffect(() => {
    void loadGlobalVars();
    const off = subscribeEvent("workflow.globals.changed", () => { void loadGlobalVars(); });
    return off;
  }, [loadGlobalVars]);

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

  // 「保存跳转」：离开确认弹框需要按画布最新状态保存，注册保存器到 workflow store。
  // 每轮渲染刷新取数逻辑（nodes/edges/viewport 是本地 state），挂载期只注册一次。
  const saveCanvasRef = useRef<() => Promise<boolean>>(async () => false);
  useEffect(() => {
    saveCanvasRef.current = async () => {
      const base = useWorkflowStore.getState().current;
      if (!base) return false;
      const wf = buildWorkflow(base);
      const ok = await useWorkflowStore.getState().saveCurrent({
        nodes: wf.nodes,
        edges: wf.edges,
        viewport: wf.viewport,
        variables: wf.variables,
      });
      if (ok) toast.ok("工作流已保存");
      return ok;
    };
  });
  useEffect(() => {
    setWorkflowCanvasSaver(() => saveCanvasRef.current());
    return () => setWorkflowCanvasSaver(null);
  }, []);

  // ---- 自动保存：1 秒防抖 + 串行落盘 + 失败重试 ----
  const autoSaveTimerRef = useRef<number>(0);
  const buildWorkflowRef = useRef<() => Workflow | null>(() => null);

  const flushAutoSave = useCallback(async (): Promise<boolean> => {
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = 0;
    }
    const store = useWorkflowStore.getState();
    if (!store.dirty) {
      await store.waitForSaveIdle();
      return true;
    }
    const wf = buildWorkflowRef.current();
    if (!wf) return true;
    return store.autoSaveCurrent({
      name: wf.name,
      nodes: wf.nodes,
      edges: wf.edges,
      viewport: wf.viewport,
      variables: wf.variables,
    });
  }, []);

  useEffect(() => {
    if (!dirty) return;
    if (autoSaveTimerRef.current) window.clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = 0;
      void flushAutoSave();
    }, 1000);
    return () => {
      if (autoSaveTimerRef.current) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = 0;
      }
    };
  }, [dirty, revision, flushAutoSave]);

  // 自动保存失败后静默重试，成功后由 dirty/saveState 变化自动停止
  useEffect(() => {
    if (!dirty || saveState !== "error") return;
    const timer = window.setInterval(() => { void flushAutoSave(); }, 5000);
    return () => window.clearInterval(timer);
  }, [dirty, saveState, flushAutoSave]);

  useEffect(() => {
    setWorkflowCanvasAutoSaver(flushAutoSave);
    return () => setWorkflowCanvasAutoSaver(null);
  }, [flushAutoSave]);

  // 页面隐藏/关闭兜底：sendBeacon 不阻塞卸载
  useEffect(() => {
    const beacon = () => {
      const store = useWorkflowStore.getState();
      if (!store.dirty) return;
      const wf = buildWorkflowRef.current();
      if (!wf) return;
      const token = bridgeToken();
      if (!token) return;
      const body = JSON.stringify({
        v: 1,
        id: genId(),
        type: "workflow.autosave",
        payload: { workflow: wf },
      });
      try {
        navigator.sendBeacon(
          apiUrl(`/api/rpc?token=${encodeURIComponent(token)}`),
          new Blob([body], { type: "application/json" }),
        );
      } catch {
        /* 兜底失败时仍以页面内保存为准 */
      }
    };
    const onVisibility = () => { if (document.visibilityState === "hidden") beacon(); };
    window.addEventListener("pagehide", beacon);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", beacon);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // 组件卸载时取消未执行的自动选线任务
  useEffect(() => () => { if (moveRafRef.current) cancelAnimationFrame(moveRafRef.current); }, []);

  const onNodesChange = useCallback<typeof onNodesChangeBase>((changes) => {
    // 幽灵占位节点只进渲染派生数组，绝不写回 nodes 状态（不影响保存/撤销）
    const real = new NodeChangeset<FlowNode>();
    for (const c of changes.toArray()) {
      if (c.id !== GHOST_TERMINUS) real.add(c);
    }
    onNodesChangeBase(real);
    if (real.toArray().some((c) => c.type !== "select" && c.type !== "dimensions")) markDirty();
  }, [onNodesChangeBase, markDirty]);

  const onEdgesChange = useCallback<typeof onEdgesChangeBase>((changes) => {
    // 幽灵边同上：变化不进 edges 状态
    const real = new EdgeChangeset<FlowEdge>();
    for (const c of changes.toArray()) {
      if (c.id !== GHOST_EDGE_ID) real.add(c);
    }
    onEdgesChangeBase(real);
    if (real.toArray().some((c) => c.type !== "select")) markDirty();
  }, [onEdgesChangeBase, markDirty]);

  /** 幽灵终点节点：松手位置（= 选中新节点将落位处），1px 透明占位 */
  const ghostNode = useMemo<FlowNode | null>(() => {
    const c = picker?.connect;
    if (!c) return null;
    return {
      id: GHOST_TERMINUS,
      type: GHOST_TERMINUS,
      position: { x: picker.flowX, y: picker.flowY },
      data: {},
      draggable: false,
      selectable: false,
      connectable: false,
      className: "wf-ghost-terminus",
      /* 显式尺寸：幽灵节点的变化被 onNodesChange 过滤（不写回状态），React Flow 测不出
         它的 DOM 尺寸；声明 measured 后 RF 直接采用（复现实测：无尺寸时边也创建失败） */
      measured: { width: 1, height: 1 },
      /* 声明式 target handle（不渲染 DOM 圆点）：React Flow v13 创建边要求目标节点存在
         可解析的 target handle，否则告警 "Couldn't create edge for target handle id: null"
         并静默跳过该边——这是幽灵虚线此前不渲染的根因（复现：web/repro-ghost-edge） */
      handles: [{ id: "in", type: "target", position: "left" }],
    } as unknown as FlowNode;
  }, [picker]);

  /** 渲染派生：picker（连线模式）打开时，附加幽灵终点节点 + 幽灵虚线（源输出 → 松手位置） */
  const displayNodes = useMemo(
    () => (ghostNode ? [...nodes, ghostNode] : nodes),
    [nodes, ghostNode],
  );
  // 回跳边识别：与后端 _loopback_edges 同规则（源为 IF 且删边后 target 可达 source）
  const loopbackEdgeIds = useMemo<Set<string>>(() => {
    // 回跳边识别：与后端 _loopback_edges / _loopback_triggers 同规则。
    // 回跳判定边（源为 IF 且删边后 target 可达 source）分两类：
    //   触发边：目标节点自身不拥有回跳判定边（回跳口 IF→T）—— 上虚线高亮
    //   连接器：目标是链上下一个 IF（自身也拥有回跳判定边）—— 保持普通样式
    const typeMap = new Map<string, string>();
    for (const n of nodes) typeMap.set(n.id, n.type ?? "");
    // 全部回跳判定边
    const lbSet = new Set<string>();
    for (const edge of edges) {
      if (!edge.id) continue;
      if (typeMap.get(edge.source) !== "if") continue;
      // 建立邻接表（排除候选边本身）
      const adj = new Map<string, string[]>();
      for (const e of edges) {
        if (e.id === edge.id) continue;
        const arr = adj.get(e.source) ?? [];
        arr.push(e.target);
        adj.set(e.source, arr);
      }
      // 从 edge.target 出发 BFS，判断能否到达 edge.source（删去本边后）
      const visited = new Set<string>([edge.target]);
      const queue: string[] = [edge.target];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (cur === edge.source) { lbSet.add(edge.id); break; }
        for (const nxt of (adj.get(cur) ?? [])) {
          if (!visited.has(nxt)) { visited.add(nxt); queue.push(nxt); }
        }
      }
    }
    // 拥有回跳判定边的源节点（链上 IF 集合）
    const lbSources = new Set<string>();
    for (const e of edges) if (e.id && lbSet.has(e.id)) lbSources.add(e.source);
    // 触发边 = 目标不是「自身也拥有回跳判定边的 IF」
    const result = new Set<string>();
    for (const e of edges) {
      if (!e.id || !lbSet.has(e.id)) continue;
      const t = e.target;
      if (typeMap.get(t) === "if" && lbSources.has(t)) continue;
      result.add(e.id);
    }
    return result;
  }, [nodes, edges]);
  const displayEdges = useMemo<FlowEdge[]>(() => {
    // 回跳边注入虚线强调样式，普通边不受影响；幽灵虚线改由 GhostConnectionLine 覆盖层自绘
    // （xyflow v13 会静默丢弃指向 1px 声明 handle 的幽灵目标边，故不再走 edges 通道）
    return edges.map((e) =>
      loopbackEdgeIds.has(e.id) ? { ...e, className: "wf-edge--loopback" } : e,
    );
  }, [edges, loopbackEdgeIds]);
  /** 渲染派生：nodeTypes 附加幽灵占位组件（ghostNode 存在才替换，平时引用原常量） */
  const displayNodeTypes = useMemo(
    () => (ghostNode ? { ...nodeTypes, [GHOST_TERMINUS]: GhostTerminusNode } : nodeTypes),
    [ghostNode, nodeTypes],
  );

  const onConnect = useCallback((connection: Connection) => {
    setEdges((es) => addEdge<FlowEdge>({
      ...connection,
      id: newId(),
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    }, es));
    markDirty();
  }, [setEdges, markDirty]);

  /**
   * 从输出圆点拖出、没有接到任何输入圆点就松手 → 就地打开新增节点菜单；
   * 选好节点后由 addFromPicker 把这条连线接到新节点的输入圆点（coze 同款交互）。
   * 已连到节点（toNode 非空）时由 onConnect 正常建边，这里不干预。
   */
  const onConnectEnd = useCallback((
    event: MouseEvent | TouchEvent,
    connectionState: FinalConnectionState,
  ) => {
    if (!connectionState || !connectionState.fromHandle) return;
    if (connectionState.toNode) return;
    const from = connectionState.fromHandle;
    if (from.type !== "source") return;
    // 拖到节点体上松手 → 直接吸附到该节点的输入锚点
    if (snapConnectToNode(event, connectionState, setEdges)) return;
    const pt = "changedTouches" in event
      ? {
          x: event.changedTouches[0]?.clientX ?? 0,
          y: event.changedTouches[0]?.clientY ?? 0,
        }
      : { x: event.clientX, y: event.clientY };
    const inst = instRef.current;
    const flow = inst ? inst.screenToFlowPosition(pt) : { x: 200, y: 200 };
    // 幽灵虚线避让：菜单放到源锚点异侧（源在右侧 → 菜单开在松手点左侧），
    // 避免 310px 宽的面板盖住从源输出锚点伸向松手点的幽灵虚线
    const srcScreen = inst ? inst.flowToScreenPosition({ x: from.x, y: from.y }) : null;
    const side: "left" | "right" = srcScreen && srcScreen.x > pt.x ? "left" : "right";
    setNodeMenu(null);
    setPicker({
      x: pt.x,
      y: pt.y,
      // 让新节点大致以松手点为中心（与子画布新增节点的手感一致）
      flowX: flow.x - 90,
      flowY: flow.y - 24,
      anchor: "cursor",
      connect: { source: from.nodeId, sourceHandle: from.id ?? null, side, handlePos: from.position },
    });
  }, [setEdges]);

  /** 拖动连线端点改接到其他节点/端口 */
  const onReconnect = useCallback((oldEdge: FlowEdge, connection: Connection) => {
    setEdges((es) => es.map((e) => (e.id === oldEdge.id ? {
      ...e,
      source: connection.source,
      target: connection.target,
      sourceHandle: connection.sourceHandle,
      targetHandle: connection.targetHandle,
    } : e)));
    markDirty();
  }, [setEdges, markDirty]);

  /** 端点拖到空白处松手 → 删除该连线 */
  const onReconnectEnd = useCallback((
    _event: MouseEvent | TouchEvent,
    edge: FlowEdge,
    _handleType: unknown,
    connectionState: FinalConnectionState,
  ) => {
    if (connectionState?.toNode) return;
    setEdges((es) => es.filter((e) => e.id !== edge.id));
    markDirty();
  }, [setEdges, markDirty]);

  /**
   * 鼠标在画布上移动时，若多条连线靠近指针，自动选中距离最近的那条。
   * 基于已渲染的 edge path 用 getPointAtLength 采样求最小屏幕距离，
   * 结果不 markDirty（仅 UI 选中态）。
   */
  const selectNearestEdge = useCallback((clientX: number, clientY: number) => {
    const root = canvasRef.current;
    if (!root || nodeDragRef.current) return;
    const groups = root.querySelectorAll<SVGGElement>(".react-flow__edge[data-id]");
    if (groups.length === 0) return;
    const THRESHOLD = 10; // 屏幕像素
    let best: { id: string; d: number } | null = null;
    for (const g of groups) {
      const id = g.getAttribute("data-id");
      if (!id) continue;
      const path = g.querySelector<SVGPathElement>(".react-flow__edge-path");
      if (!path) continue;
      const ctm = path.getScreenCTM();
      const svg = path.ownerSVGElement;
      if (!ctm || !svg) continue;
      const total = path.getTotalLength();
      const step = Math.max(6, total / 28);
      let min = Infinity;
      for (let d = 0; d <= total + 0.5; d += step) {
        const p = path.getPointAtLength(Math.min(d, total));
        const pt = svg.createSVGPoint();
        pt.x = p.x;
        pt.y = p.y;
        const sp = pt.matrixTransform(ctm);
        const dist = Math.hypot(sp.x - clientX, sp.y - clientY);
        if (dist < min) min = dist;
        if (min < 2) break;
      }
      if (min <= THRESHOLD && (best === null || min < best.d)) best = { id, d: min };
    }
    if (best && best.id !== hoverEdgeRef.current) {
      hoverEdgeRef.current = best.id;
      setEdges((es) => es.map((e) => ({ ...e, selected: e.id === best.id })));
    } else if (!best && hoverEdgeRef.current !== null) {
      // 指针离开所有连线范围时，清除自动选中
      hoverEdgeRef.current = null;
      setEdges((es) => es.map((e) => (e.selected ? { ...e, selected: false } : e)));
    }
  }, [setEdges]);

  /** 鼠标移动 → 节流计算最近连线并自动选中 */
  const handleMouseMove = useCallback((e: { clientX: number; clientY: number }) => {
    if (moveRafRef.current) return;
    const cx = e.clientX;
    const cy = e.clientY;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = 0;
      selectNearestEdge(cx, cy);
    });
  }, [selectNearestEdge]);

  /** 双击连线 → 直接断开（删除）该连线 */
  const onEdgeDoubleClick = useCallback((edge: FlowEdge) => {
    hoverEdgeRef.current = null;
    setEdges((es) => es.filter((e) => e.id !== edge.id));
    markDirty();
  }, [setEdges, markDirty]);

  /** 删除前守卫：开始/结束节点可删，但整张图至少各保留一个 */
  /** 删除前扫描：其它节点是否仍引用待删除节点（与后端校验规则保持一致） */
  const findDeleteRefs = useCallback((delIds: Set<string>) => {
    const affected: { node: FlowNode; refs: string[] }[] = [];
    for (const n of nodes) {
      if (delIds.has(n.id)) continue;
      const type = String(n.type ?? "");
      // start 不插值；code / browser_js 运行时宽松插值，不应误报
      if (["start", "code", "browser_js", "group"].includes(type)) continue;
      let data: unknown = n.data;
      // 容器 body 延迟到子运行插值，顶层不做引用检查
      if (["loop", "batch", "async_task", "fanout"].includes(type)
        && data && typeof data === "object") {
        data = Object.fromEntries(
          Object.entries(data as Record<string, unknown>).filter(([k]) => k !== "body"),
        );
      }
      const refs = findRefsToNodes(data, delIds);
      if (refs.length) affected.push({ node: n, refs });
    }
    return affected;
  }, [nodes]);

  const confirmDeleteRefs = useCallback(async (delIds: Set<string>): Promise<boolean> => {
    const affected = findDeleteRefs(delIds);
    if (!affected.length) return true;
    const names = affected.slice(0, 5)
      .map(({ node }) => `「${NODE_META[node.type as WorkflowNodeType]?.label ?? node.type ?? "节点"}」`)
      .join("、");
    const more = affected.length > 5 ? ` 等 ${affected.length} 个节点` : "";
    return confirmOpen({
      title: "删除后变量引用会失效",
      message: `节点${names}${more}仍在引用被删除节点的变量。删除后这些引用会失效，运行前校验将无法通过。`,
      confirmText: "仍然删除",
      danger: true,
    });
  }, [findDeleteRefs]);

  const onBeforeDelete = useCallback(async ({ nodes: delNodes, edges: delEdges }: {
    nodes: FlowNode[];
    edges: FlowEdge[];
  }) => {
    // 级联展开：被删 group 的所有后代（有 parentId 链指向被删 group 的节点）一并加入待删集合
    const delIds = new Set(delNodes.map((n) => n.id));
    // 构建 parentId 映射（parentId → 子节点 id 集合）
    const parentToChildren = new Map<string, Set<string>>();
    for (const n of nodes) {
      const pid = n.parentId;
      if (!pid) continue;
      if (!parentToChildren.has(pid)) parentToChildren.set(pid, new Set());
      parentToChildren.get(pid)!.add(n.id);
    }
    // BFS 展开所有后代
    const expanded = new Set(delIds);
    const queue = [...delIds];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const children = parentToChildren.get(cur);
      if (!children) continue;
      for (const child of children) {
        if (!expanded.has(child)) {
          expanded.add(child);
          queue.push(child);
        }
      }
    }
    const allDelNodes = nodes.filter((n) => expanded.has(n.id));
    const remaining = nodes.filter((n) => !expanded.has(n.id));
    const keepId = new Set<string>();
    if (!remaining.some((n) => n.type === "start")) {
      allDelNodes.filter((n) => n.type === "start").forEach((n) => keepId.add(n.id));
    }
    if (!remaining.some((n) => n.type === "end")) {
      allDelNodes.filter((n) => n.type === "end").forEach((n) => keepId.add(n.id));
    }
    const removable = allDelNodes.filter((n) => !keepId.has(n.id));
    if (keepId.size > 0) toast.info("至少保留一个开始节点和一个结束节点");
    if (removable.length === 0 && delEdges.length === 0) return false;
    if (removable.length > 0 && !(await confirmDeleteRefs(new Set(removable.map((n) => n.id))))) {
      return false;
    }
    return { nodes: removable, edges: delEdges };
  }, [nodes, toast, confirmDeleteRefs]);

  const updateNodeData = useCallback((nodeId: string, patch: Record<string, unknown>) => {
    setNodes((ns) => ns.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n)));
    markDirty();
  }, [setNodes, markDirty]);

  // 注册便利贴卡片的节点数据更新器（note 节点无法进子画布，仅需主画布注册）
  useEffect(() => {
    setWorkflowNodeDataUpdater(updateNodeData);
    return () => setWorkflowNodeDataUpdater(null);
  }, [updateNodeData]);

  const addNode = useCallback((type: WorkflowNodeType, position: { x: number; y: number }, data?: Record<string, unknown>) => {
    const meta = NODE_META[type];
    if (!meta) return null;
    const node: FlowNode = {
      id: newId(),
      type,
      position,
      data: { ...meta.defaultData, ...(data ?? {}) },
    };
    setNodes((ns) => [...ns, node]);
    setSelectedId(node.id);
    markDirty();
    return node;
  }, [setNodes, markDirty]);

  function buildWorkflow(base: Workflow): Workflow {
    // group 子节点存相对坐标，保存时换算回绝对坐标（group.position + child.position）
    const groupAbsPos = new Map<string, { x: number; y: number }>();
    for (const n of nodes) {
      if (n.type === "group") groupAbsPos.set(n.id, { x: n.position.x, y: n.position.y });
    }
    return {
      ...base,
      nodes: nodes.map((n) => {
        const data = stripRuntimeData(n.data);
        // 剔除运行时字段（parentId/extent 等不在 data 里，直接不写）
        if (n.type === "group") {
          // group 节点：写其绝对位置 + data（含 label/width/height）
          return {
            id: n.id,
            type: String(n.type ?? ""),
            x: n.position.x,
            y: n.position.y,
            data,
          };
        }
        // 子节点：position 是相对坐标，换算为绝对坐标
        const groupId = data.group_id as string | undefined;
        if (groupId && groupAbsPos.has(groupId)) {
          const g = groupAbsPos.get(groupId)!;
          return {
            id: n.id,
            type: String(n.type ?? ""),
            x: n.position.x + g.x,
            y: n.position.y + g.y,
            data,
          };
        }
        // 普通节点：position 本身即绝对坐标
        return {
          id: n.id,
          type: String(n.type ?? ""),
          x: n.position.x,
          y: n.position.y,
          data,
        };
      }),
      edges: edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle ?? undefined,
        targetHandle: e.targetHandle ?? undefined,
      })),
      viewport,
      variables: localVars,
    };
  }

  // 自动保存需要每轮取最新画布数据（nodes/edges/viewport 是本地 state）
  buildWorkflowRef.current = () => {
    const base = useWorkflowStore.getState().current;
    return base ? buildWorkflow(base) : null;
  };

  /** 冲突处理：用当前画布覆盖磁盘上的最新版本（force 跳过 revision 校验）。 */
  async function handleOverwriteConflict() {
    const base = useWorkflowStore.getState().current;
    if (!base) return;
    const wf = buildWorkflow(base);
    const ok = await saveCurrent({
      name: wf.name, nodes: wf.nodes, edges: wf.edges, viewport: wf.viewport,
      variables: wf.variables,
    }, { force: true });
    if (ok) toast.ok("已用当前画布覆盖最新版本");
  }

  /** 校验失败：右上角 toast 直接展示全部错误详情（不再占用画布顶部红色面板） */
  function toastValidationErrors(errs: string[], fallback = "校验未通过") {
    const list = errs.length ? errs : [fallback];
    const text = list.length > 1
      ? `校验未通过（${list.length} 项）：\n${list.map((e) => `• ${e}`).join("\n")}`
      : `校验未通过：${list[0]}`;
    toast.err(text, 8000);
  }

  async function handleValidate() {
    const base = useWorkflowStore.getState().current;
    if (!base) return;
    const errs = await validateCurrent(buildWorkflow(base));
    if (errs.length === 0) toast.ok("校验通过");
    else toastValidationErrors(errs);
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
        toastValidationErrors(errs, "校验未通过，无法运行");
        return;
      }
      // 自动保存可能是 1 秒防抖中的最新状态：运行前强制落盘
      const flushed = await flushAutoSave();
      if (!flushed && useWorkflowStore.getState().dirty) {
        const saveErr = useWorkflowStore.getState().saveError;
        toast.err(saveErr ? `自动保存失败，无法运行：${saveErr}` : "自动保存失败，无法运行");
        return;
      }
      // 开始节点声明了变量 → 先弹出运行参数（支持多个开始节点，按变量名去重）
      if (startVarFields.length > 0) {
        setRunParams({
          id: base.id,
          fields: startVarFields.map((v) => ({
            name: v.name,
            required: !!v.required,
            value: str(v.value),
          })),
        });
        return;
      }
      const ok = await startRun(base.id);
      // 失败详情由 errors → 右上角 toast 统一提示；仅无错误对象时兜底
      if (!ok && useWorkflowStore.getState().errors.length === 0) {
        toast.err("启动运行失败，请查看错误信息");
      }
    } finally {
      setRunBusy(false);
    }
  }

  async function launchRun(inputs?: Record<string, string>) {
    const base = useWorkflowStore.getState().current;
    if (!base) return;
    const ok = await startRun(base.id, inputs);
    // 失败详情由 errors → 右上角 toast 统一提示；仅无错误对象时兜底
    if (!ok && useWorkflowStore.getState().errors.length === 0) {
      toast.err("启动运行失败，请查看错误信息");
    }
  }

  async function handleStop() {
    await stopRun();
  }

  async function handlePause() {
    await pauseRun();
  }

  async function handleResume() {
    await resumeRun();
  }

  // 详情面板只由「点击选中」驱动（selectedId 由 onNodeClick / 节点右键设置）：
  // mousedown / 拖拽只会置 ReactFlow 的 selected 标记（供批量拖动、多选删除用），
  // 不再据此打开面板 —— 修复「只想拖动移动节点，右侧详情框却弹出」的问题。
  const activeNode = nodes.find((n) => n.id === selectedId) ?? null;

  /** 删除节点（开始/结束可删，但至少各保留一个）；group 级联删除所有后代 */
  async function deleteNodes(ids: string[]) {
    const del = new Set(ids);
    // 级联展开：被删 group 的所有后代一并加入
    const parentToChildren = new Map<string, Set<string>>();
    for (const n of nodes) {
      const pid = n.parentId;
      if (!pid) continue;
      if (!parentToChildren.has(pid)) parentToChildren.set(pid, new Set());
      parentToChildren.get(pid)!.add(n.id);
    }
    const queue = [...ids];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const children = parentToChildren.get(cur);
      if (!children) continue;
      for (const child of children) {
        if (!del.has(child)) {
          del.add(child);
          queue.push(child);
        }
      }
    }
    const remaining = nodes.filter((n) => !del.has(n.id));
    let blocked = false;
    if (!remaining.some((n) => n.type === "start")) {
      nodes.filter((n) => n.type === "start").forEach((n) => del.delete(n.id));
      blocked = true;
    }
    if (!remaining.some((n) => n.type === "end")) {
      nodes.filter((n) => n.type === "end").forEach((n) => del.delete(n.id));
      blocked = true;
    }
    if (del.size === 0) {
      if (blocked) toast.info("至少保留一个开始节点和一个结束节点");
      return;
    }
    if (!(await confirmDeleteRefs(del))) return;
    setNodes((ns) => ns.filter((n) => !del.has(n.id)));
    setEdges((es) => es.filter((e) => !del.has(e.source) && !del.has(e.target)));
    setSelectedId(null);
    markDirty();
    if (blocked) toast.info("至少保留一个开始节点和一个结束节点");
  }

  function deleteNode(nodeId: string) {
    void deleteNodes([nodeId]);
  }

  function duplicateNode(nodeId: string) {
    const src = nodes.find((n) => n.id === nodeId);
    if (!src) return;
    // v3.2.8：复制落点按实测宽度偏移（原节点右侧 +24px，同行不重叠）；旧版固定 +40/+40 会与宽 256px 的原节点大面积重叠
    const w = src.measured?.width ?? 256;
    const node: FlowNode = {
      id: newId(),
      type: src.type,
      position: { x: src.position.x + w + 24, y: src.position.y },
      data: stripRuntimeData(src.data),
      zIndex: maxZRef.current + 1, // 新复制节点恒在最上层
    };
    maxZRef.current += 1;
    setNodes((ns) => [...ns, node]);
    setSelectedId(node.id);
    markDirty();
  }

  /** 取消节点与画布中所有其它节点的连线 */
  function unlinkNodes(ids: string[]) {
    const del = new Set(ids);
    if (!edges.some((e) => del.has(e.source) || del.has(e.target))) {
      toast.info(ids.length > 1 ? "所选节点没有连线" : "该节点没有连线");
      return;
    }
    setEdges((es) => es.filter((e) => !del.has(e.source) && !del.has(e.target)));
    markDirty();
  }

  // ---- 多选工具条相关函数 ----

  /** 收集所有选中节点 id（含 group 及其后代） */
  function getSelectedIds(): string[] {
    return nodes.filter((n) => n.selected).map((n) => n.id);
  }

  /** 批量复制：对每个选中节点（含 group 时递归复制整组子节点）生成新 id，整体偏移 +40/+40，不复制连线 */
  function duplicateSelection() {
    const selected = nodes.filter((n) => n.selected);
    if (selected.length === 0) return;
    // 收集 group 后代（递归）
    const parentToChildren = new Map<string, Set<string>>();
    for (const n of nodes) {
      const pid = n.parentId;
      if (!pid) continue;
      if (!parentToChildren.has(pid)) parentToChildren.set(pid, new Set());
      parentToChildren.get(pid)!.add(n.id);
    }
    function expandDescendants(ids: Set<string>): Set<string> {
      const result = new Set(ids);
      const queue = [...ids];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const children = parentToChildren.get(cur);
        if (!children) continue;
        for (const c of children) {
          if (!result.has(c)) {
            result.add(c);
            queue.push(c);
          }
        }
      }
      return result;
    }

    const allIds = expandDescendants(new Set(selected.map((n) => n.id)));
    const idMap = new Map<string, string>();
    const newNodes: FlowNode[] = [];
    for (const n of nodes) {
      if (!allIds.has(n.id)) continue;
      const freshId = newId();
      idMap.set(n.id, freshId);
      const data = { ...stripRuntimeData(n.data) };
      // group 子节点：group_id 指向新 group
      if (data.group_id && idMap.has(data.group_id as string)) {
        data.group_id = idMap.get(data.group_id as string);
      }
      // 节点组内子节点：parentId 映射到新 group
      const newParentId = n.parentId && idMap.has(n.parentId)
        ? idMap.get(n.parentId)
        : undefined;
      newNodes.push({
        id: freshId,
        type: n.type,
        position: { x: n.position.x + 40, y: n.position.y + 40 },
        data,
        ...(n.type === "group"
          ? { style: n.style, zIndex: 0, selectable: true }
          : { zIndex: maxZRef.current + 1 }),
        ...(newParentId ? { parentId: newParentId } : {}),
      });
    }
    maxZRef.current += newNodes.length;
    setNodes((ns) => [...ns, ...newNodes]);
    markDirty();
  }

  /** 打组：把选中（非组）节点包进一个新 group 虚线框；禁止嵌套组 */
  function groupSelection() {
    const selected = nodes.filter((n) => n.selected && n.type !== "group");
    if (selected.length < 2) return;
    // 检查是否含 group 后代（已有 parentId）—— 有则禁止嵌套
    const hasNestedGroup = selected.some((n) => n.parentId);
    if (hasNestedGroup) {
      toast.info("选中节点已属于分组，不支持嵌套打组");
      return;
    }

    // 计算包围盒（绝对坐标）
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of selected) {
      const w = n.measured?.width ?? 256;
      const h = n.measured?.height ?? 80;
      minX = Math.min(minX, n.position.x);
      minY = Math.min(minY, n.position.y);
      maxX = Math.max(maxX, n.position.x + w);
      maxY = Math.max(maxY, n.position.y + h);
    }
    const pad = GROUP_PAD;
    const groupW = maxX - minX + pad * 2;
    const groupH = maxY - minY + pad * 2;
    const gx = minX - pad;
    const gy = minY - pad;
    const groupId = newId();

    setNodes((ns) => {
      const newGroup: FlowNode = {
        id: groupId,
        type: "group",
        position: { x: gx, y: gy },
        data: { label: "分组", width: groupW, height: groupH },
        style: { width: groupW, height: groupH },
        zIndex: 0,
        selectable: true,
      };
      const updated = ns.map((n) => {
        if (!selected.some((s) => s.id === n.id)) return n;
        return {
          ...n,
          parentId: groupId,
          position: { x: n.position.x - gx, y: n.position.y - gy },
          data: { ...n.data, group_id: groupId },
        };
      });
      // group 排在子节点之前
      updated.unshift(newGroup);
      return updated;
    });
    markDirty();
  }

  /** 解组：移除 group，子节点坐标换算回绝对值，清 data.group_id，连线保留 */
  function ungroupSelection() {
    const selectedGroups = nodes.filter((n) => n.selected && n.type === "group");
    if (selectedGroups.length === 0) return;
    const groupIds = new Set(selectedGroups.map((n) => n.id));
    setNodes((ns) => ns
      .filter((n) => !groupIds.has(n.id))
      .map((n) => {
        if (!n.parentId || !groupIds.has(n.parentId)) return n;
        const g = selectedGroups.find((s) => s.id === n.parentId)!;
        const data = { ...n.data };
        delete data.group_id;
        return {
          ...n,
          parentId: undefined,
          extent: undefined,
          position: {
            x: g.position.x + n.position.x,
            y: g.position.y + n.position.y,
          },
          data,
        };
      }));
    markDirty();
  }

  /** 排列辅助：基于「绝对坐标」重排选中的顶层项。
   * 组作为整体参与排列（其子节点相对位置不变，随组自动跟随）；
   * 组内子节点若与所在组一起被选中则不单独参与（避免相对坐标被误排）。 */
  function arrangeSelected(mode: "row" | "column" | "grid") {
    // group 绝对位置（子节点相对坐标换算基准）
    const gAbs = new Map<string, { x: number; y: number }>();
    for (const n of nodes) {
      if (n.type === "group") gAbs.set(n.id, { x: n.position.x, y: n.position.y });
    }
    const selIds = new Set(nodes.filter((n) => n.selected).map((n) => n.id));
    const absOf = (n: FlowNode) => (n.parentId && gAbs.has(n.parentId)
      ? { x: n.position.x + gAbs.get(n.parentId)!.x, y: n.position.y + gAbs.get(n.parentId)!.y }
      : { x: n.position.x, y: n.position.y });
    const sizeOf = (n: FlowNode) => (n.type === "group"
      ? { w: Number(n.data?.width ?? 520) || 520, h: Number(n.data?.height ?? 360) || 360 }
      : { w: n.measured?.width ?? 256, h: n.measured?.height ?? 80 });
    // 顶层项：自身被选中，且（无父组 或 父组未被选中）→ 单独参与；父组被选中则跟随，排除
    const items = nodes.filter((n) => {
      if (!n.selected) return false;
      if (n.parentId && selIds.has(n.parentId)) return false;
      return true;
    });
    if (items.length < 2) return;
    const target = new Map<string, { x: number; y: number }>();
    const startAbs = items.map(absOf);
    if (mode === "row") {
      const sorted = items.map((n) => ({ n, a: absOf(n), s: sizeOf(n) }))
        .sort((a, b) => a.a.x - b.a.x || a.a.y - b.a.y);
      const baseY = Math.min(...startAbs.map((p) => p.y));
      let curX = Math.min(...startAbs.map((p) => p.x));
      for (const { n, s } of sorted) { target.set(n.id, { x: curX, y: baseY }); curX += s.w + 40; }
    } else if (mode === "column") {
      const sorted = items.map((n) => ({ n, a: absOf(n), s: sizeOf(n) }))
        .sort((a, b) => a.a.y - b.a.y || a.a.x - b.a.x);
      const baseX = Math.min(...startAbs.map((p) => p.x));
      let curY = Math.min(...startAbs.map((p) => p.y));
      for (const { n, s } of sorted) { target.set(n.id, { x: baseX, y: curY }); curY += s.h + 40; }
    } else {
      const cols = Math.ceil(Math.sqrt(items.length));
      const colW = 300;
      const rowH = 160;
      const startX = Math.min(...startAbs.map((p) => p.x));
      const startY = Math.min(...startAbs.map((p) => p.y));
      items.forEach((n, i) => {
        target.set(n.id, { x: startX + (i % cols) * colW, y: startY + Math.floor(i / cols) * rowH });
      });
    }
    // 写回：子节点转回相对坐标（相对其父组），顶层节点直接绝对坐标
    setNodes((ns) => ns.map((n) => {
      const t = target.get(n.id);
      if (!t) return n;
      if (n.parentId && gAbs.has(n.parentId)) {
        const g = gAbs.get(n.parentId)!;
        return { ...n, position: { x: t.x - g.x, y: t.y - g.y } };
      }
      return { ...n, position: t };
    }));
    markDirty();
  }

  /** 水平排列：把选中顶层项摆成单行 */
  function alignRow() { arrangeSelected("row"); }

  /** 垂直排列：把选中顶层项摆成单列 */
  function alignColumn() { arrangeSelected("column"); }

  /** 宫格排列：把选中顶层项摆成 grid（列数 = ceil(sqrt(n))） */
  function alignGrid() { arrangeSelected("grid"); }

  function openPaneMenu(e: React.MouseEvent | MouseEvent) {
    e.preventDefault();
    setNodeMenu(null);
    setPicker(null);
    // 框选多个节点后右键空白处：直接弹出多节点操作菜单（删除 / 取消链接等）
    const selected = nodes.filter((n) => n.selected).map((n) => n.id);
    if (selected.length > 1) {
      setNodeMenu({ x: e.clientX, y: e.clientY, ids: selected });
      return;
    }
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

  /** 把工具栏位置夹取到画布可视范围内 */
  function clampToolbarOffset(offset: { x: number; y: number }) {
    const bar = toolbarRef.current;
    const canvas = canvasRef.current;
    if (!bar || !canvas) return offset;
    const canvasW = canvas.clientWidth;
    const barW = bar.offsetWidth;
    const maxY = Math.max(0, canvas.clientHeight - bar.offsetHeight - 22);
    // 工具栏比画布还宽时无法完整放下：左对齐到 8px，保证左侧拖动把手始终可见
    if (barW >= canvasW - 16) {
      return {
        x: barW / 2 - canvasW / 2 + 8,
        y: Math.min(0, Math.max(-maxY, offset.y)),
      };
    }
    const maxX = Math.max(0, canvasW / 2 - barW / 2 - 8);
    return {
      x: Math.max(-maxX, Math.min(maxX, offset.x)),
      y: Math.min(0, Math.max(-maxY, offset.y)),
    };
  }

  /** 底部工具栏拖拽：按住左侧三横线移动，双击复位 */
  const onToolbarDragStart = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    // 以画布为边界限制拖动范围，保证整条工具栏始终留在画布内
    const bar = e.currentTarget.parentElement as HTMLElement | null;
    const canvas = e.currentTarget.closest(".wf-canvas") as HTMLElement | null;
    const barW = bar?.offsetWidth ?? 0;
    const barH = bar?.offsetHeight ?? 0;
    const canvasW = canvas?.clientWidth ?? window.innerWidth;
    const canvasH = canvas?.clientHeight ?? window.innerHeight;
    toolbarDragRef.current = {
      sx: e.clientX, sy: e.clientY,
      ox: toolbarOffsetRef.current.x, oy: toolbarOffsetRef.current.y,
      maxX: Math.max(0, canvasW / 2 - barW / 2 - 8),
      maxY: Math.max(0, canvasH - barH - 22),
    };
  };
  const onToolbarDragMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = toolbarDragRef.current;
    if (!d) return;
    const rawX = d.ox + e.clientX - d.sx;
    const rawY = d.oy + e.clientY - d.sy;
    const next = {
      x: Math.max(-d.maxX, Math.min(d.maxX, rawX)),
      y: Math.min(0, Math.max(-d.maxY, rawY)),
    };
    toolbarOffsetRef.current = next;
    uiPrefsRef.current = { ...uiPrefsRef.current, toolbarOffset: next };
    setToolbarOffset(next);
  };
  const onToolbarDragEnd = (e: ReactPointerEvent<HTMLButtonElement>) => {
    toolbarDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    // 拖拽结束后再落盘，避免 pointermove 高频写入
    updateWorkflowUiPrefs({ toolbarOffset: uiPrefsRef.current.toolbarOffset });
  };

  const toggleMiniMap = () => {
    const next = !showMiniMap;
    setShowMiniMap(next);
    uiPrefsRef.current = { ...uiPrefsRef.current, showMiniMap: next };
    updateWorkflowUiPrefs({ showMiniMap: next });
  };
  const toggleSnap = () => {
    const next = !snap;
    setSnap(next);
    uiPrefsRef.current = { ...uiPrefsRef.current, snap: next };
    updateWorkflowUiPrefs({ snap: next });
  };

  /** 整理画布：按拓扑层级重排节点，再适配视图；有 parentId 的子节点（group 成员）跳过，不单独重排 */
  function handleTidy() {
    if (nodes.length === 0) return;
    const indeg = new Map<string, number>();
    const out = new Map<string, string[]>();
    for (const n of nodes) {
      // 跳过 group 节点（作为整体参与布局，子节点相对位置不变）和有 parentId 的子节点
      if (n.type === "group" || n.parentId) continue;
      indeg.set(n.id, 0);
      out.set(n.id, []);
    }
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
      // group 节点和有 parentId 的子节点：位置不动（group 整体可后续手动拖拽；子节点相对坐标不变）
      if (n.type === "group" || n.parentId) return n;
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
    if (node.type !== "group") bringToFront(node.id); // 右键节点 → 提至最上层（group 保持底层）
    let ids: string[];
    if (node.selected) {
      const selected = nodes.filter((n) => n.selected).map((n) => n.id);
      ids = selected.length ? selected : [node.id];
    } else {
      // 右键仅选中该节点并弹菜单，不联动打开右侧详情框（详情框只在左键点击时打开）
      setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === node.id })));
      ids = [node.id];
    }
    setNodeMenu({ x: e.clientX, y: e.clientY, ids });
  }

  /** 打开插件库：记住当前添加节点面板的位置，选中工具后在该位置落节点 */
  function openPluginLibrary() {
    if (!picker) return;
    setPluginLib(picker);
    setPicker(null);
  }

  function addPluginFromLibrary(plugin: PluginMeta, tool: PluginTool) {
    const base = pluginLib;
    if (!base) return;
    const node = addNode("plugin", { x: base.flowX, y: base.flowY }, {
      plugin_id: plugin.id,
      tool: tool.name,
      inputs: mergedInputsOf(plugin, tool),
      input_types: inputTypesOf(tool),
      output_types: outputTypesOf(tool),
      plugin_name: plugin.name,
      tool_label: tool.label || tool.name,
      plugin_description: plugin.description || "",
      icon_path: plugin.icon_path || "",
    });
    if (node && base.connect && base.connect.source) {
      setEdges((es) => addEdge<FlowEdge>({
        id: newId(),
        source: base.connect!.source,
        sourceHandle: base.connect!.sourceHandle ?? undefined,
        target: node.id,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      }, es));
    }
    setPluginLib(null);
    markDirty();
  }

  /** 打开工作流选择器：保存当前添加节点面板的位置 */
  function openWorkflowPicker() {
    if (!picker) return;
    setWorkflowPicker(picker);
    setPicker(null);
  }

  /** 选中目标工作流后拉取完整定义，生成输入映射与输出预览并落节点 */
  async function addWorkflowFromPicker(target: WorkflowSummary) {
    const base = workflowPicker;
    if (!base) return;
    try {
      const r = await sendCommand("workflow.get", { id: target.id });
      const wf = r.workflow as Workflow;
      const node = addNode("workflow", { x: base.flowX, y: base.flowY }, {
        workflow_id: wf.id || target.id,
        workflow_name: wf.name || target.name,
        inputs: workflowInputDefs(wf),
        output_types: workflowOutputTypes(wf),
        timeout: 600,
      });
      if (node && base.connect && base.connect.source) {
        setEdges((es) => addEdge<FlowEdge>({
          id: newId(),
          source: base.connect!.source,
          sourceHandle: base.connect!.sourceHandle ?? undefined,
          target: node.id,
          markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        }, es));
      }
      setWorkflowPicker(null);
      markDirty();
    } catch (e) {
      toast.err(`添加工作流节点失败：${errText(e)}`);
    }
  }

  function addFromPicker(type: WorkflowNodeType, data?: Record<string, unknown>) {
    if (!picker) return;
    if (NODE_META[type].category === "browser" && nativeBrowser === false) {
      toast.err("浏览器节点仅 Windows 可用");
      return;
    }
    const node = addNode(type, { x: picker.flowX, y: picker.flowY }, data);
    // 由「拖出输出圆点后落在空白」打开的菜单：把待连的线接到新节点输入圆点
    // 开始节点没有输入圆点，无法承接连线
    const pending = picker.connect;
    if (node && pending && type !== "start") {
      setEdges((es) => addEdge<FlowEdge>({
        id: newId(),
        source: pending.source,
        sourceHandle: pending.sourceHandle ?? undefined,
        target: node.id,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      }, es));
      markDirty();
    }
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
  const subflowNode = subflow ? (nodes.find((n) => n.id === subflow.nodeId) ?? null) : null;
  // 容器节点在子画布外可引用的上游变量：一并注入子画布，保持内外变量一致
  const subflowOuterVars = useMemo(
    () => (subflowNode ? collectUpstreamVars(subflowNode.id, nodes, edges, nodeStates) : []),
    [subflowNode, nodes, edges, nodeStates],
  );

  const scopeVars = useMemo<ScopeVarsValue>(
    () => ({ globals: globalVars, locals: localVars, onConfigure: (scope) => setVarModal(scope) }),
    [globalVars, localVars],
  );

  /** 变量配置模态框保存：全局走 RPC，局部只更新画布并依赖自动保存落盘 */
  async function handleSaveVars(next: WorkflowVariable[]): Promise<boolean> {
    if (varModal === "global") {
      try {
        await useGlobalVarStore.getState().save(next);
        return true;
      } catch {
        return false;
      }
    }
    setLocalVars(next);
    markDirty();
    return true;
  }

  // 右键单个已绑定 Agent 节点：可直接进入全局 Agent 详情页调试（独立调试会话）
  const menuNode = nodeMenu && nodeMenu.ids.length === 1
    ? nodes.find((n) => n.id === nodeMenu.ids[0])
    : undefined;
  const menuAgentId = menuNode && menuNode.type === "agent"
    ? str((menuNode.data as Record<string, unknown> | undefined)?.agent_id)
    : "";

  return (
    <ScopeVarsContext.Provider value={scopeVars}>
    <div className="wf-page">
      <WorkflowTabBar />

      <div className="wf-editor">
        <div className="wf-canvas" ref={canvasRef} onPointerDown={() => { panDownRef.current = true; }}>
          {selectedCount >= 2 || hasGroupInSelection ? (
            <div
              className="wf-seltoolbar-wrap"
              ref={selToolbarRef}
              style={selToolbarPos ? { left: selToolbarPos.left, top: selToolbarPos.top } : undefined}
            >
              <SelectionToolbar
                count={selectedCount}
                hasGroup={hasGroupInSelection}
                canGroup={selectedCount >= 2 && !hasGroupInSelection}
                onAlignRow={alignRow}
                onAlignColumn={alignColumn}
                onAlignGrid={alignGrid}
                onDuplicate={duplicateSelection}
                onGroup={groupSelection}
                onUngroup={ungroupSelection}
                onDelete={() => { void deleteNodes(getSelectedIds()); }}
              />
            </div>
          ) : null}
          {conflict ? (
            <div className="wf-conflict" role="alert">
              <AlertTriangle size={14} />
              <span className="wf-conflict__text">{conflict}</span>
              <button className="wf-btn" onClick={() => void reloadCurrent()}>载入最新</button>
              <button className="wf-btn primary" onClick={() => void handleOverwriteConflict()}>用我的覆盖</button>
              <button className="wf-btn" onClick={clearConflict}>关闭</button>
            </div>
          ) : null}
          <ReactFlow
            nodes={displayNodes}
            edges={displayEdges}
            nodeTypes={displayNodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onConnectEnd={onConnectEnd}
            onReconnect={onReconnect}
            onReconnectEnd={onReconnectEnd}
            onBeforeDelete={onBeforeDelete}
            edgesReconnectable
            zIndexMode="auto"
            onInit={(inst) => { instRef.current = inst; }}
            onMoveStart={() => {
              // 拖拽平移画布（鼠标按住）→ 收起节点详情框；滚轮缩放（无拖拽）不收起
              if (panDownRef.current) setSelectedId(null);
            }}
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
              // group 节点保持底层，避免遮挡子节点
              if (node.type !== "group") bringToFront(node.id);
            }}
            onPaneClick={() => {
              setSelectedId(null);
              setPicker(null);
              setNodeMenu(null);
            }}
            onPaneContextMenu={openPaneMenu}
            onNodeContextMenu={openNodeMenu}
            onMouseMove={handleMouseMove}
            onEdgeDoubleClick={(_e, edge) => onEdgeDoubleClick(edge)}
            onNodeDragStart={() => { nodeDragRef.current = true; }}
            onNodeDragStop={(_e, node) => {
              nodeDragRef.current = false;
              // group 节点保持底层，避免遮挡子节点
              if (node.type !== "group") bringToFront(node.id);
            }}
            selectionKeyCode="Control"
            selectionMode={SelectionMode.Partial}
            multiSelectionKeyCode="Shift"
            deleteKeyCode={["Delete", "Backspace"]}
            defaultViewport={workflow.viewport}
            snapToGrid={snap}
            snapGrid={[18, 18]}
            defaultEdgeOptions={{
              markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
              reconnectable: "source",
            }}
            minZoom={0.2}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} size={1.6} />
            <GhostConnectionLine picker={picker} nodes={nodes} />
            {showMiniMap ? <MiniMap pannable zoomable /> : null}
          </ReactFlow>

          {/* 底部悬浮工具栏：缩放 / 缩略图 / 整理 / 添加节点 / 校验 / 保存 / 运行 */}
          <div
            ref={toolbarRef}
            className="wf-toolbar"
            style={{ transform: `translate(calc(-50% + ${toolbarOffset.x}px), ${toolbarOffset.y}px)` }}
          >
            <button
              className="wf-toolbar__drag"
              title="拖动工具栏（双击复位）"
              onPointerDown={onToolbarDragStart}
              onPointerMove={onToolbarDragMove}
              onPointerUp={onToolbarDragEnd}
              onPointerCancel={onToolbarDragEnd}
              onDoubleClick={() => {
                const next = { x: 0, y: 0 };
                toolbarOffsetRef.current = next;
                uiPrefsRef.current = { ...uiPrefsRef.current, toolbarOffset: next };
                setToolbarOffset(next);
                updateWorkflowUiPrefs({ toolbarOffset: next });
              }}
            >
              <Menu size={14} />
            </button>
            <span className="wf-toolbar__sep" />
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
              onClick={toggleMiniMap}
            >
              <MapIcon size={14} />
            </button>
            <button className="wf-ticon" title="整理画布" onClick={handleTidy}>
              <Wand2 size={14} />
            </button>
            <button
              className={`wf-ticon${snap ? " is-active" : ""}`}
              title={snap ? "关闭网格吸附" : "开启网格吸附"}
              onClick={toggleSnap}
            >
              <Grid size={14} />
            </button>
            <span className="wf-toolbar__sep" />
            <button className="wf-tbtn" onClick={openAddPanel} title="添加节点">
              <Plus size={14} /> 添加节点
            </button>
            <span className="wf-toolbar__sep" />
            <button className="wf-ticon" title="校验工作流" onClick={() => void handleValidate()}>
              <ShieldCheck size={15} />
            </button>
            {saveState === "error" ? (
              <span className="wf-save-mini wf-save-mini--error" title={saveError || "保存失败"}>保存失败</span>
            ) : null}
            <button className="wf-ticon" title="定时执行" onClick={() => setScheduleOpen(true)}>
              <Clock size={15} />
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
            {running && runId ? (
              <>
                {paused ? (
                  <button
                    className="wf-tbtn"
                    onClick={() => void handleResume()}
                    title="恢复运行"
                  >
                    <Play size={11} /> 恢复
                  </button>
                ) : (
                  <button
                    className="wf-tbtn"
                    onClick={() => void handlePause()}
                    title="暂停运行（当前节点结束后生效）"
                  >
                    <Pause size={11} /> 暂停
                  </button>
                )}
                <button
                  className="wf-tbtn wf-tbtn--stop"
                  onClick={() => void handleStop()}
                  title="停止当前运行"
                >
                  <Square size={11} /> 停止
                </button>
              </>
            ) : (
              <button
                className="wf-tbtn wf-tbtn--run"
                onClick={() => void handleRun()}
                disabled={running || runBusy || saving}
                title="校验并运行当前工作流"
              >
                {running || runBusy ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                {running ? "运行中" : "运行"}
              </button>
            )}
          </div>

          {showPreview && nativeBrowser === true ? (
            <BrowserPreview workflowId={workflow.id} />
          ) : null}

          {activeNode && activeNode.type !== "note" && activeNode.type !== "group" ? (
            <PropertyPanel
              node={activeNode}
              nativeBrowser={nativeBrowser}
              vars={varGroups}
              onChange={(patch) => updateNodeData(activeNode.id, patch)}
              onDelete={() => { deleteNode(activeNode.id); setSelectedId(null); }}
              onClose={clearSelection}
              onEditSubflow={() => setSubflow({ nodeId: activeNode.id })}
            />
          ) : null}
        </div>
      </div>

      {picker ? (
        <NodePickerMenu
          x={picker.x}
          y={picker.y}
          anchor={picker.anchor}
          connectSide={picker.connect?.side}
          nativeBrowser={nativeBrowser}
          onOpenPlugins={openPluginLibrary}
          onOpenWorkflows={openWorkflowPicker}
          onPick={addFromPicker}
          onClose={() => setPicker(null)}
        />
      ) : null}

      {pluginLib ? (
        <PluginLibraryModal
          onUse={addPluginFromLibrary}
          onClose={() => setPluginLib(null)}
        />
      ) : null}

      {workflowPicker ? (
        <WorkflowPickerModal
          workflows={workflowList}
          currentId={workflow.id}
          onSelect={(target) => void addWorkflowFromPicker(target)}
          onClose={() => setWorkflowPicker(null)}
        />
      ) : null}

      {nodeMenu ? (
        <NodeContextMenu
          x={nodeMenu.x}
          y={nodeMenu.y}
          count={nodeMenu.ids.length}
          onOpenAgent={menuAgentId && menuNode ? () => {
            setNodeMenu(null);
            navigate(
              `/agents/${encodeURIComponent(menuAgentId)}`
              + `?workflow=${encodeURIComponent(workflow.id)}`
              + `&node=${encodeURIComponent(menuNode.id)}`,
            );
          } : null}
          onDuplicate={nodeMenu.ids.length === 1
            ? () => { duplicateNode(nodeMenu.ids[0]); setNodeMenu(null); }
            : null}
          deletable={nodeMenu.ids.length > 0}
          onUnlink={() => { unlinkNodes(nodeMenu.ids); setNodeMenu(null); }}
          onDelete={() => { void deleteNodes(nodeMenu.ids); setNodeMenu(null); }}
          onClear={clearSelection}
          onClose={() => setNodeMenu(null)}
        />
      ) : null}

      {subflowNode ? (
        <SubflowModal
          title={`${NODE_META[subflowNode.type as WorkflowNodeType]?.label ?? "容器"} · 子画布`}
          body={toSubflowBody(subflowNode.data.body)}
          nativeBrowser={nativeBrowser}
          contextVar={contextVarGroup(String(subflowNode.type ?? ""))}
          outerVars={subflowOuterVars}
          onChange={(next) => updateNodeData(subflowNode.id, { body: next })}
          onClose={() => setSubflow(null)}
        />
      ) : null}

      {runParams ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setRunParams(null); }}>
          <div
            className="prompt-dialog"
            role="dialog"
            aria-modal="true"
            onKeyDown={(e) => {
              // 焦点在输入框内按 Enter → 与点「运行」等价（含必填校验）；焦点在按钮上不触发
              if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
                e.preventDefault();
                submitRun();
              }
            }}
          >
            <div className="prompt-dialog__title">
              运行参数
              <button className="prompt-dialog__close" title="取消" onClick={() => setRunParams(null)}>
                <X size={14} />
              </button>
            </div>
            <div className="wf-runparams">
              {runParams.fields.map((f, i) => (
                <label className="wf-field" key={f.name}>
                  <span className="wf-field__label">
                    {f.name}
                    {f.required ? <span className="wf-req">必填</span> : null}
                  </span>
                  <input
                    className="wf-input"
                    autoFocus={i === 0}
                    value={f.value}
                    spellCheck={false}
                    placeholder={`请输入 ${f.name}`}
                    onChange={(e) => {
                      const value = e.target.value;
                      setRunParams((cur) => cur && {
                        ...cur,
                        fields: cur.fields.map((x, xi) => (xi === i ? { ...x, value } : x)),
                      });
                    }}
                  />
                </label>
              ))}
            </div>
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">各开始节点声明的变量将作为本次运行输入（同名变量合并填写）</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setRunParams(null)}>取消</button>
                <button className="prompt-dialog__btn primary" onClick={submitRun}>
                  <Play size={13} /> 运行
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {scheduleOpen ? (
        <ScheduleDialog
          workflowId={workflow.id}
          startVars={startVarFields}
          onSaveWorkflow={async () => {
            const base = useWorkflowStore.getState().current;
            if (!base) return false;
            const wf = buildWorkflow(base);
            return saveCurrent({
              name: wf.name,
              nodes: wf.nodes,
              edges: wf.edges,
              viewport: wf.viewport,
              variables: wf.variables,
            });
          }}
          onClose={() => setScheduleOpen(false)}
        />
      ) : null}

      {varModal ? (
        <WorkflowVarModal
          scope={varModal}
          variables={varModal === "global" ? globalVars : localVars}
          onSave={handleSaveVars}
          onClose={() => setVarModal(null)}
        />
      ) : null}
    </div>
    </ScopeVarsContext.Provider>
  );
}

type PreviewRect = { x: number; y: number; width: number; height: number };

/** ============ 浏览器预览面板（Task 10） ============ */
type PreviewBox = { left: number; top: number; width: number; height: number };
type PreviewResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
type PreviewViewport = { rect: PreviewRect; zoom: number };

/** 工作流浏览器的固定桌面逻辑视口：预览框怎么缩放，页面布局都保持 1280×800 */
const BROWSER_VIEW_WIDTH = 1280;
const BROWSER_VIEW_HEIGHT = 800;
const PREVIEW_MIN_WIDTH = 480;
const PREVIEW_MIN_HEIGHT = 320;
const PREVIEW_RESIZE_DIRS: PreviewResizeDir[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

/** 在预览框内取最大的 16:10 区域承载浏览器，剩余部分作为黑边 */
function fitBrowserViewport(frame: PreviewRect): PreviewViewport {
  const zoom = Math.max(
    0.25,
    Math.min(1, frame.width / BROWSER_VIEW_WIDTH, frame.height / BROWSER_VIEW_HEIGHT),
  );
  const width = BROWSER_VIEW_WIDTH * zoom;
  const height = BROWSER_VIEW_HEIGHT * zoom;
  return {
    rect: {
      x: frame.x + (frame.width - width) / 2,
      y: frame.y + (frame.height - height) / 2,
      width,
      height,
    },
    zoom,
  };
}

function BrowserPreview({ workflowId }: { workflowId: string }) {
  const tabId = `wf::${workflowId}`;
  const panelRef = useRef<HTMLElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const pendingViewportRef = useRef<PreviewViewport | null>(null);
  const attachedRef = useRef(false);
  const modalOpenRef = useRef(false);
  const [box, setBox] = useState<PreviewBox | null>(null);
  const dragRef = useRef<{
    mode: "move" | PreviewResizeDir;
    sx: number;
    sy: number;
    start: PreviewBox;
    maxW: number;
    maxH: number;
    origin: { x: number; y: number };
    inset: { left: number; top: number; right: number; bottom: number };
  } | null>(null);
  const syncTimerRef = useRef(0);
  const urlRef = useRef("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");

  const readViewport = useCallback((): PreviewViewport | null => {
    const el = frameRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    return fitBrowserViewport({ x: r.left, y: r.top, width: r.width, height: r.height });
  }, []);

  const sync = useCallback(async (viewportOverride?: PreviewViewport) => {
    // 弹框打开时原生浏览器必须先隐藏，否则它会盖在网页弹框上方
    if (modalOpenRef.current) return;
    pendingViewportRef.current = viewportOverride ?? readViewport();
    if (busyRef.current || !pendingViewportRef.current) return;
    busyRef.current = true;
    try {
      while (pendingViewportRef.current) {
        const viewport = pendingViewportRef.current;
        pendingViewportRef.current = null;
        // 拖拽/缩放时已知最新几何，跳过 browser.state 往返，减少原生控件滞后
        let nextUrl = urlRef.current || "about:blank";
        if (!viewportOverride) {
          try {
            const r = await sendCommand("browser.state", { tab_id: tabId });
            const current = typeof r.url === "string" ? r.url : "";
            if (current) nextUrl = current;
            urlRef.current = nextUrl;
          } catch {
            // 会话尚未创建：用 about:blank 让 attach 先建宿主
          }
        }
        if (viewportOverride && attachedRef.current) {
          try {
            // 拖拽/缩放只更新位置、尺寸与缩放，走轻量命令，避免 attach 的额外开销
            await sendCommand("browser.set_rect_for", {
              tab_id: tabId,
              rect: viewport.rect,
              zoom: viewport.zoom,
            });
            continue;
          } catch {
            attachedRef.current = false;
          }
        }
        await sendCommand("browser.attach", {
          tab_id: tabId,
          url: nextUrl,
          rect: viewport.rect,
          zoom: viewport.zoom,
          show: true,
        });
        attachedRef.current = true;
        if (!mountedRef.current) {
          // 关闭预览时 attach 仍在途：补一次 hide，避免原生控件残留
          void sendCommand("browser.hide", {}).catch(() => {});
          return;
        }
        if (modalOpenRef.current) {
          // 弹框在 attach 途中打开：立即补一次隐藏
          void sendCommand("browser.hide_for", { tab_id: tabId }).catch(() => {});
          continue;
        }
        setUrl(nextUrl === "about:blank" ? "" : nextUrl);
        setError("");
      }
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
    }
  }, [tabId, readViewport]);

  /** 拖拽/缩放后延迟同步原生浏览器覆盖区域，避免拖动时频繁 attach */
  const scheduleSync = useCallback(() => {
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => { void sync(); }, 60);
  }, [sync]);

  useEffect(() => {
    // 原生预览是 WinForms 子窗口，会盖在所有 HTML（含节点属性面板）上方；
    // 这些浮层/面板出现时必须先隐藏预览，否则它们会被预览挡住
    const selector =
      ".settings-mask, .confirm-mask, .prompt-mask, .wf-picker-mask, .wf-workflowpick-mask, .wf-subflow-mask, .wf-varmodal-mask, .wf-props";
    let raf = 0;
    const update = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const open = !!document.querySelector(selector);
        if (open === modalOpenRef.current) return;
        modalOpenRef.current = open;
        if (open) {
          // 原生浏览器是 WinForms 子窗口，会盖在网页弹框/属性面板上方，必须先隐藏
          void sendCommand("browser.hide_for", { tab_id: tabId }).catch(() => {});
        } else {
          void sync();
        }
      });
    };
    const obs = new MutationObserver(update);
    obs.observe(document.body, { childList: true, subtree: true });
    update();
    return () => {
      obs.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [tabId, sync]);

  useEffect(() => {
    mountedRef.current = true;
    const el = frameRef.current;
    if (!el) return;
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(el);
    window.addEventListener("resize", scheduleSync);
    scheduleSync();
    return () => {
      mountedRef.current = false;
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
      ro.disconnect();
      window.removeEventListener("resize", scheduleSync);
      // 关闭预览或离开页面：隐藏原生控件，运行继续
      void sendCommand("browser.hide", {}).catch(() => {});
    };
  }, [scheduleSync]);

  function startDrag(mode: "move" | PreviewResizeDir, e: React.PointerEvent<HTMLElement>) {
    if (e.button !== 0) return;
    const el = panelRef.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return;
    e.preventDefault();
    e.stopPropagation();
    const r = el.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    const fr = frameRef.current?.getBoundingClientRect();
    const start: PreviewBox = {
      left: r.left - pr.left - parent.clientLeft,
      top: r.top - pr.top - parent.clientTop,
      width: r.width,
      height: r.height,
    };
    dragRef.current = {
      mode,
      sx: e.clientX,
      sy: e.clientY,
      start,
      maxW: parent.clientWidth,
      maxH: parent.clientHeight,
      origin: { x: pr.left + parent.clientLeft, y: pr.top + parent.clientTop },
      inset: fr
        ? {
            left: fr.left - r.left,
            top: fr.top - r.top,
            right: r.right - fr.right,
            bottom: r.bottom - fr.bottom,
          }
        : { left: 0, top: 0, right: 0, bottom: 0 },
    };
    setBox(start);
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ }
  }

  function onDragMove(e: React.PointerEvent<HTMLElement>) {
    const d = dragRef.current;
    if (!d) return;
    e.preventDefault();
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    let { left, top, width, height } = d.start;
    if (d.mode === "move") {
      left = Math.max(0, Math.min(left + dx, d.maxW - width));
      top = Math.max(0, Math.min(top + dy, d.maxH - height));
    } else {
      if (d.mode.includes("e")) {
        width = Math.max(PREVIEW_MIN_WIDTH, Math.min(width + dx, d.maxW - left));
      }
      if (d.mode.includes("s")) {
        height = Math.max(PREVIEW_MIN_HEIGHT, Math.min(height + dy, d.maxH - top));
      }
      if (d.mode.includes("w")) {
        const nextLeft = Math.max(0, Math.min(left + dx, left + width - PREVIEW_MIN_WIDTH));
        width += left - nextLeft;
        left = nextLeft;
      }
      if (d.mode.includes("n")) {
        const nextTop = Math.max(0, Math.min(top + dy, top + height - PREVIEW_MIN_HEIGHT));
        height += top - nextTop;
        top = nextTop;
      }
    }
    setBox({ left, top, width, height });
    // 用新盒子的几何位置推算 frame，再按固定 1280×800 视口求居中缩放区域；
    // 不等 React 重排，原生控件跟手更快
    const frameRect: PreviewRect = {
      x: d.origin.x + left + d.inset.left,
      y: d.origin.y + top + d.inset.top,
      width: Math.max(2, width - d.inset.left - d.inset.right),
      height: Math.max(2, height - d.inset.top - d.inset.bottom),
    };
    void sync(fitBrowserViewport(frameRect));
  }

  function endDrag() {
    if (!dragRef.current) return;
    dragRef.current = null;
    scheduleSync();
  }

  return (
    <aside
      className="wf-preview"
      ref={panelRef}
      style={box ? {
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
        bottom: "auto",
      } : undefined}
      onPointerMove={onDragMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <div
        className="wf-preview__head"
        onPointerDown={(e) => startDrag("move", e)}
        title="拖动移动预览窗口"
      >
        <strong>浏览器预览</strong>
        <span>运行中实时显示</span>
      </div>
      <div className="wf-preview__url" title={url || tabId}>{url || `about:blank · ${tabId}`}</div>
      {error ? <div className="wf-preview__error">{error}</div> : null}
      <div className="wf-preview__frame" ref={frameRef}>
        {url ? null : <span className="wf-preview__placeholder">原生浏览器将覆盖此区域</span>}
      </div>
      {PREVIEW_RESIZE_DIRS.map((dir) => (
        <div
          key={dir}
          className={`wf-preview__resize wf-preview__resize--${dir}`}
          onPointerDown={(e) => startDrag(dir, e)}
        />
      ))}
    </aside>
  );
}

/** 浮层通用关闭：点击外部 / Esc */
function useDismiss(
  ref: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  extraRef?: React.RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (extraRef?.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [ref, extraRef, onClose]);
}

/** 浮层跟随锚点：每帧重算位置，子画布弹窗被拖动时菜单不会停留在原地 */
function useAnchorFollow(
  open: boolean,
  anchorRef: React.RefObject<HTMLElement | null>,
  place: (r: DOMRect) => { left: number; top: number },
) {
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const placeRef = useRef(place);
  placeRef.current = place;
  useEffect(() => {
    if (!open) return;
    let raf = 0;
    const tick = () => {
      const el = anchorRef.current;
      if (el) {
        const next = placeRef.current(el.getBoundingClientRect());
        setPos((p) => (p.left === next.left && p.top === next.top ? p : next));
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [open, anchorRef]);
  return pos;
}

/** ============ 添加节点浮层（画布右键 / 底部工具栏面板） ============ */
function NodePickerMenu({ x, y, anchor, connectSide, nativeBrowser, excludeTypes = [], onPick, onOpenPlugins, onOpenWorkflows, onClose }: {
  x: number;
  y: number;
  anchor: "cursor" | "panel";
  /** 连线场景菜单相对松手点的摆放侧（left = 松手点左侧，right = 右侧），让幽灵虚线不被面板盖住 */
  connectSide?: "left" | "right";
  nativeBrowser: boolean | null;
  /** 不出现在列表中的节点类型（如子画布排除开始/结束） */
  excludeTypes?: WorkflowNodeType[];
  onPick: (type: WorkflowNodeType, data?: Record<string, unknown>) => void;
  onOpenPlugins?: () => void;
  /** 工作流节点：先打开工作流选择器，选中目标后再落节点 */
  onOpenWorkflows?: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  // 连线场景先落在松手点旁侧（初值用 CSS 固定宽 310 估算），下一帧再按实测宽高夹紧，避免先闪现到线上再跳位
  const [pos, setPos] = useState(() => {
    const off = connectSide === "right" ? 12 : connectSide === "left" ? -322 : 0;
    return { left: x + off, top: y };
  });
  useDismiss(ref, onClose);

  useEffect(() => {
    if (anchor === "panel") return;
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const off = connectSide === "right" ? 12 : connectSide === "left" ? -(12 + r.width) : 0;
    setPos({
      left: Math.max(8, Math.min(x + off, window.innerWidth - r.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)),
    });
  }, [x, y, anchor, connectSide]);

  const q = query.trim().toLowerCase();
  const browserAvailable = nativeBrowser !== false;
  const categories: NodeCategory[] = ["preferred", "system", "tool", "ai", "browser"];
  const matchNode = (t: WorkflowNodeType) =>
    !excludeTypes.includes(t) && (!q || NODE_META[t].label.toLowerCase().includes(q));

  const nothing = categories.every((cat) => !PALETTE_ORDER.some((t) => NODE_META[t].category === cat && matchNode(t)));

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
          placeholder="搜索节点…"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="wf-addmenu__close" title="关闭" onClick={onClose}><X size={13} /></button>
      </div>
      <div className="wf-addmenu__body">
        {nothing ? <div className="wf-addmenu__empty">没有匹配的节点</div> : null}
        {categories.map((cat) => {
          const list = PALETTE_ORDER.filter((t) => NODE_META[t].category === cat && matchNode(t));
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
                    title={disabled ? "浏览器节点仅 Windows 可用"
                      : t === "plugin" ? "打开插件库，导入或使用插件"
                        : t === "workflow" ? "选择要调用的工作流"
                          : `添加「${meta.label}」`}
                    onClick={() => {
                      if (disabled) return;
                      if (t === "plugin" && onOpenPlugins) {
                        onOpenPlugins();
                        return;
                      }
                      if (t === "workflow" && onOpenWorkflows) {
                        onOpenWorkflows();
                        return;
                      }
                      onPick(t);
                    }}
                  >
                    <Icon size={13} />
                    <span>{meta.label}</span>
                    {t === "plugin" ? <span className="wf-addmenu__note">插件库</span> : null}
                    {t === "workflow" ? <span className="wf-addmenu__note">选择目标</span> : null}
                    {disabled ? <span className="wf-addmenu__note">仅 Windows</span> : null}
                  </button>
                );
              })}
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** ============ 节点右键菜单 ============ */
function NodeContextMenu({ x, y, count, onDuplicate, onOpenAgent, deletable, onUnlink, onDelete, onClear, onClose }: {
  x: number;
  y: number;
  count: number;
  onDuplicate: (() => void) | null;
  /** 单个已绑定全局 Agent 的节点：跳转 Agent 详情页调试 */
  onOpenAgent?: (() => void) | null;
  deletable: boolean;
  onUnlink: () => void;
  onDelete: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useDismiss(ref, onClose);
  const left = Math.max(8, Math.min(x, window.innerWidth - 236));
  const top = Math.max(8, Math.min(y, window.innerHeight - 250));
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
      {onOpenAgent ? (
        <button className="wf-ctxmenu__item" onClick={onOpenAgent}>
          <Bot size={13} /> 打开 Agent 调试
        </button>
      ) : null}
      <button className="wf-ctxmenu__item" onClick={onUnlink}>
        <Unlink size={13} /> 取消链接
      </button>
      {deletable ? (
        <button className="wf-ctxmenu__item danger" onClick={onDelete}>
          <Trash2 size={13} /> 删除{count > 1 ? ` ${count} 个节点` : "节点"}
        </button>
      ) : null}
      <div className="wf-ctxmenu__sep" />
      <button className="wf-ctxmenu__item" onClick={onClear}>
        <MousePointer2 size={13} /> 取消选择
      </button>
    </div>
  );
}

/** ============ 容器节点子画布（循环 / 批处理 / 异步任务） ============ */
interface SubflowBody {
  nodes: { id: string; type: string; x: number; y: number; data: Record<string, unknown> }[];
  edges: { id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }[];
}

function toSubflowBody(raw: unknown): SubflowBody {
  const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const nodes = Array.isArray(body.nodes)
    ? body.nodes.filter((n): n is Record<string, unknown> => !!n && typeof n === "object").map((n) => ({
      id: String(n.id ?? ""),
      type: String(n.type ?? ""),
      x: num(n.x),
      y: num(n.y),
      data: (n.data && typeof n.data === "object" ? n.data : {}) as Record<string, unknown>,
    })).filter((n) => n.id && n.type)
    : [];
  const edges = Array.isArray(body.edges)
    ? body.edges.filter((e): e is Record<string, unknown> => !!e && typeof e === "object").map((e) => ({
      id: String(e.id ?? ""),
      source: String(e.source ?? ""),
      target: String(e.target ?? ""),
      sourceHandle: typeof e.sourceHandle === "string" ? e.sourceHandle : undefined,
      targetHandle: typeof e.targetHandle === "string" ? e.targetHandle : undefined,
    })).filter((e) => e.id && e.source && e.target)
    : [];
  return { nodes, edges };
}

function contextVarGroup(type: string): VarGroup | null {
  if (type === "loop") {
    return {
      id: "loop", label: "循环变量",
      fields: [
        { label: "index", token: "${loop.index}" },
        { label: "item", token: "${loop.item}" },
        { label: "length", token: "${loop.length}" },
      ],
    };
  }
  if (type === "batch") {
    return {
      id: "batch", label: "批处理变量",
      fields: [
        { label: "index", token: "${batch.index}" },
        { label: "item", token: "${batch.item}" },
        { label: "length", token: "${batch.length}" },
      ],
    };
  }
  if (type === "fanout") {
    return {
      id: "fanout", label: "扇出变量",
      fields: [
        { label: "index", token: "${fanout.index}" },
        { label: "item", token: "${fanout.item}" },
        { label: "length", token: "${fanout.length}" },
        { label: "key", token: "${fanout.key}" },
      ],
    };
  }
  return null;
}

function SubflowModal({ title, body, nativeBrowser, contextVar, outerVars, onChange, onClose }: {
  title: string;
  body: SubflowBody;
  nativeBrowser: boolean | null;
  contextVar?: VarGroup | null;
  /** 外层工作流中该容器节点的上游变量（子画布内同样可引用） */
  outerVars?: VarGroup[];
  onChange: (next: SubflowBody) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const initial = useMemo(() => toSubflowBody(body), []);  // 仅在挂载时读取一次
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(
    initial.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      position: { x: n.x, y: n.y },
      data: stripRuntimeData(n.data),
    })),
  );
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>(
    initial.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? undefined,
      targetHandle: e.targetHandle ?? undefined,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    })),
  );
  // v3.2.8 层叠管理（子画布）：节点 zIndex 单调递增计数器
  const subMaxZRef = useRef(0);
  const subBringToFront = useCallback((id: string) => {
    subMaxZRef.current += 1;
    const z = subMaxZRef.current;
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, zIndex: z } : n)));
  }, [setNodes]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [picker, setPicker] = useState<{ x: number; y: number; flowX: number; flowY: number } | null>(null);
  const [pluginLib, setPluginLib] = useState<{ x: number; y: number; flowX: number; flowY: number } | null>(null);
  /** 工作流选择器：与主画布一致，选中目标后落节点 */
  const [workflowPicker, setWorkflowPicker] = useState<{ x: number; y: number; flowX: number; flowY: number } | null>(null);
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  /** 工作流列表：选择器与目标失效提示共用（子画布内不依赖主画布状态） */
  const workflowList = useWorkflowStore((s) => s.list);
  const loadWorkflowList = useWorkflowStore((s) => s.loadList);
  const currentWorkflowId = useWorkflowStore((s) => s.current?.id ?? "");
  useEffect(() => {
    if (workflowList.length === 0) void loadWorkflowList();
  }, [workflowList.length, loadWorkflowList]);
  const [nested, setNested] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ sx: number; sy: number; bx: number; by: number } | null>(null);
  const instRef = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null);
  const activeNode = nodes.find((n) => n.id === selectedId) ?? null;

  const varGroups = useMemo(() => {
    const own = activeNode ? collectUpstreamVars(activeNode.id, nodes, edges, {}) : [];
    // 仅开始节点可读取外层变量；其余节点（含结束）只用当前子画布内的变量
    const sources = [
      ...(contextVar ? [contextVar] : []),
      ...(activeNode?.type === "start" ? (outerVars ?? []) : []),
      ...own,
    ];
    const merged: VarGroup[] = [];
    const seen = new Set<string>();
    for (const g of sources) {
      if (g.id === activeNode?.id || seen.has(g.id)) continue;
      seen.add(g.id);
      merged.push(g);
    }
    return merged;
  }, [activeNode, nodes, edges, contextVar, outerVars]);

  function commit() {
    onChange({
      nodes: nodes.map((n) => ({
        id: n.id,
        type: String(n.type ?? ""),
        x: n.position.x,
        y: n.position.y,
        data: stripRuntimeData(n.data),
      })),
      edges: edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle ?? undefined,
        targetHandle: e.targetHandle ?? undefined,
      })),
    });
    onClose();
  }

  function openPicker(clientX: number, clientY: number) {
    const inst = instRef.current;
    const pos = inst
      ? inst.screenToFlowPosition({ x: clientX, y: clientY })
      : { x: 200, y: 160 };
    setPicker({ x: clientX, y: clientY, flowX: pos.x - 90, flowY: pos.y - 24 });
  }

  function addFromPicker(type: WorkflowNodeType, data?: Record<string, unknown>) {
    if (!picker) return;
    if (NODE_META[type].category === "browser" && nativeBrowser === false) return;
    const node: FlowNode = {
      id: newId(),
      type,
      position: { x: picker.flowX, y: picker.flowY },
      data: { ...NODE_META[type].defaultData, ...(data ?? {}) },
    };
    setNodes((ns) => [...ns, node]);
    setSelectedId(node.id);
    setPicker(null);
  }

  function openPluginLibrary() {
    if (!picker) return;
    setPluginLib(picker);
    setPicker(null);
  }

  function addPluginFromLibrary(plugin: PluginMeta, tool: PluginTool) {
    const base = pluginLib;
    if (!base) return;
    const node: FlowNode = {
      id: newId(),
      type: "plugin",
      position: { x: base.flowX, y: base.flowY },
      data: {
        ...NODE_META.plugin.defaultData,
        plugin_id: plugin.id,
        tool: tool.name,
        inputs: mergedInputsOf(plugin, tool),
        input_types: inputTypesOf(tool),
        output_types: outputTypesOf(tool),
        plugin_name: plugin.name,
        tool_label: tool.label || tool.name,
        plugin_description: plugin.description || "",
        icon_path: plugin.icon_path || "",
      },
    };
    setNodes((ns) => [...ns, node]);
    setSelectedId(node.id);
    setPluginLib(null);
  }

  function openWorkflowPicker() {
    if (!picker) return;
    setWorkflowPicker(picker);
    setPicker(null);
  }

  async function addWorkflowFromPicker(target: WorkflowSummary) {
    const base = workflowPicker;
    if (!base) return;
    try {
      const r = await sendCommand("workflow.get", { id: target.id });
      const wf = r.workflow as Workflow;
      const node: FlowNode = {
        id: newId(),
        type: "workflow",
        position: { x: base.flowX, y: base.flowY },
        data: {
          ...NODE_META.workflow.defaultData,
          workflow_id: wf.id || target.id,
          workflow_name: wf.name || target.name,
          inputs: workflowInputDefs(wf),
          output_types: workflowOutputTypes(wf),
          timeout: 600,
        },
      };
      setNodes((ns) => [...ns, node]);
      setSelectedId(node.id);
      setWorkflowPicker(null);
    } catch (e) {
      toast.err(`添加工作流节点失败：${errText(e)}`);
    }
  }

  const nestedNode = nested ? (nodes.find((n) => n.id === nested) ?? null) : null;

  function removeNode(nodeId: string) {
    setNodes((ns) => ns.filter((n) => n.id !== nodeId));
    setEdges((es) => es.filter((e) => e.source !== nodeId && e.target !== nodeId));
    setSelectedId(null);
  }

  function duplicateNode(nodeId: string) {
    const src = nodes.find((n) => n.id === nodeId);
    if (!src) return;
    // v3.2.8：复制落点按实测宽度偏移（原节点右侧 +24px，同行不重叠）；新复制节点提至最上层
    const w = src.measured?.width ?? 256;
    subMaxZRef.current += 1;
    const node: FlowNode = {
      id: newId(),
      type: src.type,
      position: { x: src.position.x + w + 24, y: src.position.y },
      data: stripRuntimeData(src.data),
      zIndex: subMaxZRef.current,
    };
    setNodes((ns) => [...ns, node]);
    setSelectedId(node.id);
  }

  /** 取消该节点与子画布中所有其它节点的连线 */
  function unlinkNode(nodeId: string) {
    setEdges((es) => es.filter((e) => e.source !== nodeId && e.target !== nodeId));
  }

  function startDrag(e: React.PointerEvent<HTMLElement>) {
    if ((e.target as HTMLElement).closest("button, input, textarea, select")) return;
    e.preventDefault();
    dragRef.current = { sx: e.clientX, sy: e.clientY, bx: dragOffset.x, by: dragOffset.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onDragMove(e: React.PointerEvent<HTMLElement>) {
    const d = dragRef.current;
    if (!d) return;
    setDragOffset({ x: d.bx + e.clientX - d.sx, y: d.by + e.clientY - d.sy });
  }

  function endDrag(e: React.PointerEvent<HTMLElement>) {
    if (!dragRef.current) return;
    dragRef.current = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch { /* 指针已释放 */ }
  }

  return (
    <div className="wf-subflow-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) commit(); }}>
      <div className="wf-subflow" style={{ position: "relative", left: dragOffset.x, top: dragOffset.y }}>
        <header
          className="wf-subflow__head"
          onPointerDown={startDrag}
          onPointerMove={onDragMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <GitBranch size={15} />
          <strong>{title}</strong>
          <span className="wf-subflow__count">{nodes.length} 个节点</span>
          <button className="wf-btn primary" onClick={commit}>完成</button>
          <button className="prompt-dialog__close" title="完成并关闭" onClick={commit}><X size={14} /></button>
        </header>
        <div className="wf-canvas wf-subflow__canvas">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={(c) => setEdges((es) => addEdge<FlowEdge>({
              ...c,
              id: newId(),
              markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
            }, es))}
            onConnectEnd={(e, s) => snapConnectToNode(e, s, setEdges)}
            onInit={(inst) => { instRef.current = inst; }}
            zIndexMode="auto"
            onNodeClick={(_e, node) => { subBringToFront(node.id); setSelectedId(node.id); setPicker(null); setNodeMenu(null); }}
            onPaneClick={() => { setSelectedId(null); setPicker(null); setNodeMenu(null); }}
            onPaneContextMenu={(e) => { e.preventDefault(); setPicker(null); setNodeMenu(null); openPicker(e.clientX, e.clientY); }}
            onNodeContextMenu={(e, node) => {
              e.preventDefault();
              subBringToFront(node.id);
              setSelectedId(node.id);
              setPicker(null);
              setNodeMenu({ x: e.clientX, y: e.clientY, id: node.id });
            }}
            onEdgeDoubleClick={(_e, edge) => {
              setEdges((es) => es.filter((e) => e.id !== edge.id));
            }}
            selectionKeyCode="Control"
            selectionMode={SelectionMode.Partial}
            multiSelectionKeyCode="Shift"
            deleteKeyCode={["Delete", "Backspace"]}
            defaultEdgeOptions={{
              markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
              reconnectable: "source",
            }}
            minZoom={0.2}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} size={1.6} />
          </ReactFlow>
          <div className="wf-subflow__bar">
            <button className="wf-tbtn" onClick={() => openPicker(window.innerWidth / 2, window.innerHeight / 2)}>
              <Plus size={14} /> 添加节点
            </button>
            <span className="wf-subflow__tip">右键画布添加节点 · 拖动圆点连线 · Delete 删除选中节点</span>
          </div>
          {activeNode && activeNode.type !== "note" ? (
            <PropertyPanel
              node={activeNode}
              nativeBrowser={nativeBrowser}
              vars={varGroups}
              inSubflow
              onChange={(patch) => setNodes((ns) => ns.map((n) => (
                n.id === activeNode.id ? { ...n, data: { ...n.data, ...patch } } : n
              )))}
              onDelete={() => removeNode(activeNode.id)}
              onClose={() => setSelectedId(null)}
              onEditSubflow={() => setNested(activeNode.id)}
            />
          ) : null}
        </div>
        {picker ? (
          <NodePickerMenu
            x={picker.x}
            y={picker.y}
            anchor="cursor"
            nativeBrowser={nativeBrowser}
            excludeTypes={["note", "group"]}
            onOpenPlugins={openPluginLibrary}
            onOpenWorkflows={openWorkflowPicker}
            onPick={addFromPicker}
            onClose={() => setPicker(null)}
          />
        ) : null}
        {pluginLib ? (
          <PluginLibraryModal
            onUse={addPluginFromLibrary}
            onClose={() => setPluginLib(null)}
          />
        ) : null}
        {workflowPicker ? (
          <WorkflowPickerModal
            workflows={workflowList}
            currentId={currentWorkflowId}
            onSelect={(target) => void addWorkflowFromPicker(target)}
            onClose={() => setWorkflowPicker(null)}
          />
        ) : null}
        {nodeMenu ? createPortal(
          <NodeContextMenu
            x={nodeMenu.x}
            y={nodeMenu.y}
            count={1}
            onDuplicate={() => { duplicateNode(nodeMenu.id); setNodeMenu(null); }}
            deletable
            onUnlink={() => { unlinkNode(nodeMenu.id); setNodeMenu(null); }}
            onDelete={() => { removeNode(nodeMenu.id); setNodeMenu(null); }}
            onClear={() => { setSelectedId(null); setNodeMenu(null); }}
            onClose={() => setNodeMenu(null)}
          />,
          document.body,
        ) : null}
        {nestedNode ? (
          <SubflowModal
            title={`${NODE_META[nestedNode.type as WorkflowNodeType]?.label ?? "容器"} · 子画布`}
            body={toSubflowBody(nestedNode.data.body)}
            nativeBrowser={nativeBrowser}
            contextVar={contextVarGroup(String(nestedNode.type ?? ""))}
            // 父级上下文变量（loop/batch 同名 key 会在内层运行时被覆盖）不透传
            outerVars={varGroups.filter((g) => g.id !== "loop" && g.id !== "batch")}
            onChange={(next) => setNodes((ns) => ns.map((n) => (
              n.id === nestedNode.id ? { ...n, data: { ...n.data, body: next } } : n
            )))}
            onClose={() => setNested(null)}
          />
        ) : null}
      </div>
    </div>
  );
}

/** ============ 右侧节点属性抽屉（仅选中节点时展开，可拖拽左边界调宽） ============ */
function PropertyPanel({ node, nativeBrowser, vars, inSubflow = false, onChange, onDelete, onClose, onEditSubflow }: {
  node: FlowNode;
  nativeBrowser: boolean | null;
  vars: VarGroup[];
  /** 是否为容器子画布内的节点（开始节点需要展示取值表达式） */
  inSubflow?: boolean;
  onChange: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
  onClose: () => void;
  onEditSubflow: () => void;
}) {
  const type = (node.type ?? "") as WorkflowNodeType;
  const meta = NODE_META[type];
  const Icon = meta?.icon ?? Wrench;
  const browserDisabled = meta?.category === "browser" && nativeBrowser === false;
  const workflowId = useWorkflowStore((s) => s.current?.id ?? "");
  const [width, setWidth] = useState(() => readWorkflowUiPrefs().propsWidth);
  const [offset, setOffset] = useState(() => readWorkflowLayout(workflowId).propsOffset);
  const offsetRef = useRef(offset);
  const rootRef = useRef<HTMLElement | null>(null);
  offsetRef.current = offset;

  /** 拖拽左侧边界调宽：向右拖变窄，向左拖变宽 */
  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let finalW = startW;
    const onMove = (ev: PointerEvent) => {
      finalW = clampPropsWidth(startW + (startX - ev.clientX));
      setWidth(finalW);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("wf-resizing");
      if (finalW !== startW) updateWorkflowUiPrefs({ propsWidth: finalW });
    };
    document.body.classList.add("wf-resizing");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  /** 拖拽标题栏移动面板（限制在画布内） */
  function startMove(e: React.PointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const aside = e.currentTarget.parentElement as HTMLElement | null;
    const canvas = aside?.parentElement;
    if (!aside || !canvas) return;
    const a = aside.getBoundingClientRect();
    const c = canvas.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const base = offset;
    const minDx = c.left + 4 - a.left;
    const maxDx = c.right - 4 - a.right;
    const minDy = c.top + 4 - a.top;
    const maxDy = c.bottom - 4 - a.bottom;
    let finalOffset = base;
    const onMove = (ev: PointerEvent) => {
      finalOffset = {
        x: Math.min(maxDx, Math.max(minDx, base.x + (ev.clientX - startX))),
        y: Math.min(maxDy, Math.max(minDy, base.y + (ev.clientY - startY))),
      };
      offsetRef.current = finalOffset;
      setOffset(finalOffset);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("wf-moving");
      if (finalOffset.x !== base.x || finalOffset.y !== base.y) {
        updateWorkflowLayout(workflowId, { propsOffset: finalOffset });
      }
    };
    document.body.classList.add("wf-moving");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  /** 恢复的面板位置可能来自更大的窗口；挂载 / 画布尺寸变化时夹回画布内并落盘 */
  useEffect(() => {
    let raf = 0;
    const apply = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        const el = rootRef.current;
        const canvas = el?.parentElement;
        if (!el || !canvas) return;
        const cur = offsetRef.current;
        const next = clampPanelOffset(cur, el, canvas);
        if (next.x === cur.x && next.y === cur.y) return;
        offsetRef.current = next;
        setOffset(next);
        updateWorkflowLayout(workflowId, { propsOffset: next });
      });
    };
    apply();
    window.addEventListener("resize", apply);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(apply) : null;
    if (ro && rootRef.current?.parentElement) ro.observe(rootRef.current.parentElement);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", apply);
      ro?.disconnect();
    };
  }, [workflowId]);

  return (
    <aside
      ref={rootRef}
      className="wf-props wf-props--drawer"
      style={{ width, transform: `translate(${offset.x}px, ${offset.y}px)` }}
    >
      <div
        className="wf-props__resizer"
        title="拖动调整宽度"
        onPointerDown={startResize}
      />
      <div className="wf-props__head" title="拖动移动面板" onPointerDown={startMove}>
        <span className={`wf-props__icon wf-props__icon--${meta?.category ?? "tool"}`}>
          <Icon size={15} />
        </span>
        <span className="wf-props__title">
          <span className="wf-props__name">{meta?.label ?? type}</span>
          <span className="wf-props__sub">{meta ? CATEGORY_LABEL[meta.category] : "节点"}</span>
        </span>
        <span className="wf-props__id">#{node.id}</span>
        <button className="wf-props__close" title="收起节点信息" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      {browserDisabled ? (
        <div className="wf-props__warn">浏览器节点仅 Windows 可用，当前环境不支持。</div>
      ) : null}
      <div className="wf-props__body">
        <VarContext.Provider value={vars}>
          <fieldset className="wf-fieldset" disabled={browserDisabled}>
            <NodeForm type={type} data={node.data} inSubflow={inSubflow} onChange={onChange} onEditSubflow={onEditSubflow} />
          </fieldset>
        </VarContext.Provider>
        <NodeIOSummary type={type} data={node.data} />
        <div className="wf-props__hint">
          文本参数支持 {"${节点id.字段}"} 变量引用；点击输入框右侧的「{"{}"}」可插入已注册变量。
        </div>
      </div>
      <div className="wf-props__footer">
        {type === "start" || type === "end" ? (
          <span className="wf-props__fixed">开始 / 结束节点可新增多个，但至少各保留一个。</span>
        ) : null}
        <button className="wf-btn danger wf-props__del" onClick={onDelete}>
          <Trash2 size={13} /> 删除该节点
        </button>
      </div>
    </aside>
  );
}



/** Agent 节点属性：模型配置 / 任务提示词 / 工作区 / 工具白名单 / 只读输出 */
/** 绑定/解绑全局 Agent 时备份与恢复的节点配置字段（绑定后节点只保留 prompt） */
const AGENT_INHERIT_KEYS = [
  "system_prompt", "model", "base_url", "api_key", "temperature", "max_tokens",
  "max_input_tokens", "reasoning_effort", "max_steps", "timeout", "tool_params",
  "tools", "knowledge", "knowledge_bases", "skills", "workspace",
] as const;

/** Agent 绑定选择器：与「上游节点参数」同款的 wf-gemenu 两层列表：
 *  一层 = 分组行（色块 + 名称 + 数量 + >），悬停/点击行激活并对齐二级层顶边；
 *  二层 = 一级左侧弹出的嵌套浮动子面板（flyout），列组内 Agent，点击即绑定；
 *  「不绑定」为一级直选行；已失效的绑定 Agent 置灰提示。 */
function AgentBindingPicker({ agents, groups, boundId, onPick }: {
  agents: Array<{ id: string; name: string; folder_id: string }>;
  groups: Array<{ id: string; name: string; color: string }>;
  boundId: string;
  onPick: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const flyRef = useRef<HTMLDivElement | null>(null);
  /** 当前激活的一层行（分组 id / "__none__"）；空则不展开二层 */
  const [active, setActive] = useState("");
  /** 二层层顶边相对菜单容器的偏移：默认 0（容器顶），悬停/展开时对齐到该行 */
  const [flyTop, setFlyTop] = useState(0);
  useDismiss(wrapRef, () => { setOpen(false); setActive(""); }, menuRef);

  const byFolder = useMemo(() => {
    const m = new Map<string, typeof agents>();
    for (const a of agents) {
      const key = a.folder_id || "__none__";
      const arr = m.get(key);
      if (arr) arr.push(a);
      else m.set(key, [a]);
    }
    return m;
  }, [agents]);

  /** 一层区块：注册分组（服务端顺序）+「未分组」兜底 */
  const sections = useMemo(
    () => groups.map((g) => ({ key: g.id, name: g.name, color: g.color, isNone: false, items: byFolder.get(g.id) ?? [] }))
      .concat([{ key: "__none__", name: "未分组", color: "", isNone: true, items: byFolder.get("__none__") ?? [] }]),
    [groups, byFolder]);
  const activeSection = sections.find((s) => s.key === active);
  const boundName = boundId ? agents.find((a) => a.id === boundId)?.name ?? "" : "";

  /** 把二层层顶边对齐到指定行：按行相对菜单容器的视觉偏移计算，视口顶 8px / 底 8px 夹紧 */
  const alignFlyTo = (row: HTMLElement) => {
    const c = menuRef.current;
    if (!c) return;
    const cr = c.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const fh = flyRef.current?.offsetHeight ?? 0;
    const top = rr.top - cr.top;
    const minT = 8 - cr.top;
    const maxT = fh ? window.innerHeight - fh - 8 - cr.top : top;
    setFlyTop(Math.max(minT, Math.min(top, maxT)));
  };
  // 展开内容变化后按新高度重新夹紧（仍对齐当前激活行）
  useLayoutEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(".wf-gemenu__row.is-active");
    if (el) alignFlyTo(el);
  }, [active]); // eslint-disable-line react-hooks/exhaustive-deps

  const pos = useAnchorFollow(open, btnRef, (r) => {
    const W = 212;
    return {
      // 左侧预留二层展开层宽度（248 + 8 间隙），避免控件贴近屏幕左缘时二层被裁
      left: Math.max(264, Math.min(r.right - W, window.innerWidth - W - 8)),
      top: Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 280)),
    };
  });

  function activate(key: string, row: HTMLElement) {
    setActive(key);
    alignFlyTo(row);
  }

  return (
    <div className="wf-abp" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-input wf-input--sm wf-abp__btn"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="wf-abp__label" title={boundName || undefined}>
          {boundName || "不绑定（使用节点自己的配置）"}
        </span>
        <ChevronDown size={12} className="wf-abp__chev" />
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-gemenu" style={{ left: pos.left, top: pos.top }} role="menu">
          <div className="wf-gemenu__title">绑定全局 Agent</div>
          <button
            type="button"
            className={"wf-gemenu__field" + (boundId === "" ? " is-selected" : "")}
            onClick={() => { onPick(""); setOpen(false); }}
          >
            {boundId === "" ? <Check size={11} /> : <span className="wf-gemenu__dot" style={{ visibility: "hidden" }} />}
            <span className="wf-gemenu__fname">不绑定（使用节点自己的配置）</span>
          </button>
          {agents.length === 0 ? (
            <div className="wf-gemenu__empty">暂无全局 Agent，请先在顶部「Agent」菜单创建</div>
          ) : (
            <>
              <div className="wf-gemenu__sep" />
              <div
                ref={listRef}
                className="wf-gemenu__list"
                onScroll={() => {
                  // 列表滚动后行位置变化：把二层层重新对齐到当前激活行
                  const el = listRef.current?.querySelector<HTMLElement>(".wf-gemenu__row.is-active");
                  if (el) alignFlyTo(el);
                }}
              >
                {sections.map((s) => (
                  <div
                    key={s.key}
                    className={"wf-gemenu__row" + (active === s.key ? " is-active" : "")}
                    onMouseEnter={(e) => activate(s.key, e.currentTarget)}
                    onClick={() => setActive(s.key)}
                  >
                    <span
                      className={s.isNone ? "wf-gemenu__dot" : "wf-gemenu__cube"}
                      style={s.color ? { background: s.color } : undefined}
                    />
                    <span className="wf-gemenu__label" title={s.name}>{s.name}</span>
                    <span className="wf-gemenu__count">{s.items.length}</span>
                    <ChevronRight size={12} className="wf-gemenu__chev" />
                  </div>
                ))}
              </div>
            </>
          )}
          {boundId && !agents.some((a) => a.id === boundId) ? (
            <div className="wf-gemenu__field is-disabled" title="该 Agent 已不存在，重选后恢复配置">
              <span className="wf-gemenu__dot" />
              <span className="wf-gemenu__fname">已失效的 Agent（{boundId}），重选后恢复配置</span>
            </div>
          ) : null}
          {activeSection ? (
            <div className="wf-gemenu__flyout" ref={flyRef} style={{ top: flyTop }}>
              <div className="wf-gemenu__flyhead">{activeSection.name} · 组内 {activeSection.items.length}</div>
              {activeSection.items.length === 0 ? (
                <div className="wf-gemenu__empty">该分组暂无 Agent</div>
              ) : activeSection.items.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className={"wf-gemenu__field" + (boundId === a.id ? " is-selected" : "")}
                  title={a.name}
                  onClick={() => { onPick(a.id); setOpen(false); }}
                >
                  <span className="wf-gemenu__fname">{a.name}</span>
                  {boundId === a.id ? <span className="wf-gemenu__ftype">已绑定</span> : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

function AgentForm({ data, onChange }: {
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const toast = useToast();
  // 全局 Agent 定义：节点可绑定后全量继承，解绑时恢复绑定前的节点配置
  const [agentProfiles, setAgentProfiles] = useState<Array<{ id: string; name: string; folder_id: string }>>([]);
  /** 全局 Agent 分组注册表（agent.group.list）：绑定选择器的一级列表 */
  const [agentGroups, setAgentGroups] = useState<Array<{ id: string; name: string; color: string }>>([]);
  const [agentListError, setAgentListError] = useState("");
  useEffect(() => {
    let canceled = false;
    void (async () => {
      try {
        const [r, gr] = await Promise.all([
          sendCommand("agent.list", {}),
          sendCommand("agent.group.list", {}),
        ]);
        if (canceled) return;
        setAgentProfiles((Array.isArray(r.agents) ? r.agents : [])
          .map((raw) => {
            const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            return { id: str(item.id), name: str(item.name) || "未命名 Agent", folder_id: str(item.folder_id) };
          })
          .filter((item) => item.id));
        setAgentGroups((Array.isArray(gr.groups) ? gr.groups : [])
          .map((raw) => {
            const g = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            return { id: str(g.id), name: str(g.name), color: str(g.color) };
          })
          .filter((g) => g.id));
      } catch (e) {
        if (!canceled) setAgentListError(`读取 Agent 列表失败：${errText(e)}`);
      }
    })();
    return () => { canceled = true; };
  }, []);
  const boundAgentId = str(data.agent_id);
  function bindAgent(nextId: string) {
    if (!nextId) {
      const backup = (data.agent_original && typeof data.agent_original === "object"
        ? data.agent_original
        : {}) as Record<string, unknown>;
      onChange({ agent_id: "", agent_original: null, ...backup });
      return;
    }
    const backup: Record<string, unknown> = {};
    for (const key of AGENT_INHERIT_KEYS) backup[key] = data[key];
    onChange({ agent_id: nextId, agent_original: backup });
  }
  const agentBindingSection = (
    <section className="wf-ai-section">
      <div className="wf-ai-section__head">Agent 定义</div>
      <div className="wf-ai-rows">
        <AiRow name="agent_id" label="绑定" type="string">
          <AgentBindingPicker
            agents={agentProfiles}
            groups={agentGroups}
            boundId={boundAgentId}
            onPick={(id) => bindAgent(id)}
          />
        </AiRow>
        {boundAgentId ? (
          <div className="wf-field__hint">
            已绑定：系统提示词、模型、工具、技能、知识库、工作区与限制全部继承自 Agent 定义，节点只保留任务提示词；解绑会恢复绑定前的节点配置。
          </div>
        ) : (
          <div className="wf-field__hint">
            绑定后可在顶部「Agent」菜单统一维护配置，并在 Agent 详情页直接调试。
          </div>
        )}
        {agentListError ? <div className="wf-field__hint">{agentListError}</div> : null}
      </div>
    </section>
  );
  const [optimize, setOptimize] = useState<{
    kind: PromptOptimizeKind; title: string; text: string;
  } | null>(null);
  const optimizeContext = (kind: PromptOptimizeKind) => ({
    name: str(data.name) || "Agent 节点",
    model: str(data.model),
    tools: Array.isArray(data.tools) ? data.tools.map(String).slice(0, 40) : [],
    workspace: str(data.workspace),
    knowledge: Array.isArray(data.knowledge) && data.knowledge.length ? "已配置" : "",
    skills: Array.isArray(data.skills) ? data.skills.map(String) : [],
    ...(kind === "agent_task"
      ? { paired_system_prompt: str(data.system_prompt) }
      : { paired_task_prompt: str(data.prompt) }),
  });
  const plugins = usePluginStore((s) => s.plugins);
  const loading = usePluginStore((s) => s.loading);
  const pluginsLoaded = usePluginStore((s) => s.loaded);
  const load = usePluginStore((s) => s.load);
  useEffect(() => { void load(); }, [load]);

  const mcpServers = useMcpStore((s) => s.servers);
  const mcpServersLoading = useMcpStore((s) => s.loading);
  const mcpTools = useMcpStore((s) => s.tools);
  const mcpToolErrors = useMcpStore((s) => s.toolErrors);
  const mcpToolsLoading = useMcpStore((s) => s.toolsLoading);
  const loadMcp = useMcpStore((s) => s.load);
  const loadMcpTools = useMcpStore((s) => s.loadTools);
  const [mcpOpen, setMcpOpen] = useState(false);
  useEffect(() => { void loadMcp(); }, [loadMcp]);

  const subagents = useSubagentStore((s) => s.subagents);
  const subagentsLoading = useSubagentStore((s) => s.loading);
  const subagentsLoaded = useSubagentStore((s) => s.loaded);
  const loadSubagents = useSubagentStore((s) => s.load);
  const [subagentMgrOpen, setSubagentMgrOpen] = useState(false);
  useEffect(() => { void loadSubagents(); }, [loadSubagents]);

  const tools = (Array.isArray(data.tools) ? data.tools : [])
    .filter((t): t is string => typeof t === "string");
  const selected = new Set(tools);
  // 节点级插件工具参数：只影响当前节点，不写回插件默认配置
  const toolParams = (data.tool_params && typeof data.tool_params === "object"
    ? data.tool_params : {}) as Record<string, Record<string, unknown>>;
  const [paramOpen, setParamOpen] = useState<Record<string, boolean>>({});
  const toggleTool = (value: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(value); else next.delete(value);
    const patch: Record<string, unknown> = { tools: [...next] };
    if (!checked && toolParams[value]) {
      const rest = { ...toolParams };
      delete rest[value];
      patch.tool_params = rest;
    }
    onChange(patch);
  };
  function setToolParam(token: string, field: string, value: unknown) {
    onChange({
      tool_params: {
        ...toolParams,
        [token]: { ...(toolParams[token] ?? {}), [field]: value },
      },
    });
  }
  function resetToolParams(token: string) {
    const rest = { ...toolParams };
    delete rest[token];
    onChange({ tool_params: rest });
  }

  async function pickWorkspace() {
    try {
      const r = await sendCommand(
        "dialog.pick_folder", { title: "选择 Agent 工作区" }, 600000);
      const path = str(r.path);
      if (path) onChange({ workspace: path });
    } catch (e) {
      toast.err(`选择工作区失败：${errText(e)}`);
    }
  }

  async function openWorkspace() {
    const path = str(data.workspace).trim();
    if (!path) {
      toast.info("请先设置工作区目录");
      return;
    }
    try {
      await sendCommand("shell.open_folder", { path });
    } catch (e) {
      toast.err(`打开工作区失败：${errText(e)}`);
    }
  }

  async function loadWorkspaceFiles() {
    const path = str(data.workspace).trim();
    if (!path) {
      toast.info("请先设置工作区目录");
      return;
    }
    setWsOpen(true);
    setWsLoading(true);
    try {
      const r = await sendCommand("workspace.list", { path });
      setWsRoot(str(r.path));
      const list = Array.isArray(r.entries) ? r.entries : [];
      setWsEntries(list.map((raw) => {
        const item = raw as Record<string, unknown>;
        return {
          path: str(item.path),
          type: str(item.type),
          size: Number(item.size) || 0,
          mtime: Number(item.mtime) || 0,
        };
      }));
    } catch (e) {
      toast.err(`读取工作区产物失败：${errText(e)}`);
      setWsEntries([]);
    } finally {
      setWsLoading(false);
    }
  }

  async function openWorkspaceEntry(entry: { path: string }) {
    const base = wsRoot || str(data.workspace);
    if (!base) return;
    try {
      await sendCommand("shell.open_folder", {
        path: `${base.replace(/[\\/]+$/, "")}/${entry.path}`,
      });
    } catch (e) {
      toast.err(`打开文件失败：${errText(e)}`);
    }
  }
  // 已选插件工具：解析 token 后在已选列表中展示；插件/工具被删除时标记失效
  const selectedPluginTools = tools
    .filter((t) => t.startsWith("plugin:"))
    .map((token) => {
      const parts = token.split(":");
      const pluginId = parts[1] || "";
      const toolName = parts.slice(2).join(":");
      const plugin = plugins.find((p) => p.id === pluginId);
      const tool = plugin?.tools.find((t) => t.name === toolName);
      return { token, pluginId, toolName, plugin, tool };
    });
  const outputs = AI_OUTPUTS.agent ?? [];

  // 节点已勾选的 MCP 工具所在服务，进入面板时自动加载工具列表
  const mcpServerIds = [...new Set(tools
    .filter((t) => t.startsWith("mcp:"))
    .map((t) => t.split(":")[1])
    .filter(Boolean))].join(",");
  useEffect(() => {
    for (const id of mcpServerIds.split(",").filter(Boolean)) {
      if (!mcpTools[id]) void loadMcpTools(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcpServerIds]);

  // 已启用的 MCP 服务：以节点里是否存在 mcp:<服务id>:<工具> 判断
  const selectedMcpServerIds = new Set(
    mcpServers
      .filter((server) => tools.some((t) => t.startsWith(`mcp:${server.id}:`)))
      .map((server) => server.id),
  );
  const selectedMcpServers = mcpServers.filter((server) => selectedMcpServerIds.has(server.id));

  /** 勾选服务即启用其全部工具；取消则移除该服务下的全部工具 */
  async function toggleMcpServer(server: McpServer, checked: boolean) {
    const prefix = `mcp:${server.id}:`;
    if (!checked) {
      onChange({ tools: tools.filter((t) => !t.startsWith(prefix)) });
      return;
    }
    const list = mcpTools[server.id] ?? await loadMcpTools(server.id);
    if (list.length === 0) return;
    const next = new Set(tools);
    for (const tool of list) next.add(`${prefix}${tool.name}`);
    onChange({ tools: [...next] });
  }

  // 子 Agent：节点只保存 ID 引用；参数覆盖仅对当前节点生效
  const subagentIds = tools
    .filter((t) => t.startsWith("subagent:"))
    .map((t) => t.slice("subagent:".length))
    .filter(Boolean);
  const selectedSubagentIds = new Set(subagentIds);
  const subagentParams = (data.subagent_params && typeof data.subagent_params === "object"
    ? data.subagent_params : {}) as Record<string, Record<string, unknown>>;
  const [subagentOpen, setSubagentOpen] = useState<Record<string, boolean>>({});

  function toggleSubagent(id: string, checked: boolean) {
    const token = `subagent:${id}`;
    const next = new Set(selected);
    if (checked) next.add(token); else next.delete(token);
    const patch: Record<string, unknown> = { tools: [...next] };
    if (!checked && subagentParams[id]) {
      const rest = { ...subagentParams };
      delete rest[id];
      patch.subagent_params = rest;
    }
    onChange(patch);
  }

  function setSubagentParam(id: string, field: string, value: unknown) {
    onChange({
      subagent_params: {
        ...subagentParams,
        [id]: { ...(subagentParams[id] ?? {}), [field]: value },
      },
    });
  }

  function resetSubagentParams(id: string) {
    const rest = { ...subagentParams };
    delete rest[id];
    onChange({ subagent_params: rest });
  }

  const kbBases = useKnowledgeStore((s) => s.bases);
  const kbLoading = useKnowledgeStore((s) => s.loading);
  const kbLoaded = useKnowledgeStore((s) => s.loaded);
  const loadKb = useKnowledgeStore((s) => s.load);
  const [kbOpen, setKbOpen] = useState(false);
  useEffect(() => { void loadKb(); }, [loadKb]);

  // 插件库统一收进「工作台设置 → 插件库」标签页管理；「管理」按钮直达该标签页
  const openSettingsModal = useSettingsModal((s) => s.openModal);

  const skills = useSkillStore((s) => s.skills);
  const skillsLoading = useSkillStore((s) => s.loading);
  const skillsLoaded = useSkillStore((s) => s.loaded);
  const loadSkills = useSkillStore((s) => s.load);
  const [skillLibOpen, setSkillLibOpen] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsRoot, setWsRoot] = useState("");
  const [wsEntries, setWsEntries] = useState<Array<{
    path: string; type: string; size: number; mtime: number;
  }>>([]);
  useEffect(() => { void loadSkills(); }, [loadSkills]);

  // 兼容旧节点的本地路径挂载；新节点使用全局知识库 ID 选择
  const knowledgePaths = (Array.isArray(data.knowledge) ? data.knowledge : [])
    .map((p) => (typeof p === "string" ? p : (p && typeof p === "object"
      ? String((p as Record<string, unknown>).path ?? "") : "")))
    .filter(Boolean);
  const setKnowledgePaths = (next: string[]) => onChange({ knowledge: next });
  const knowledgeIds = (Array.isArray(data.knowledge_bases) ? data.knowledge_bases : [])
    .filter((x): x is string => typeof x === "string" && !!x);
  const setKnowledgeIds = (next: string[]) => onChange({ knowledge_bases: next });
  const selectedKbIds = new Set(knowledgeIds);
  const mountedKbCount = knowledgeIds.length + knowledgePaths.length;
  const toggleKb = (id: string, checked: boolean) => {
    const next = new Set(knowledgeIds);
    if (checked) next.add(id); else next.delete(id);
    setKnowledgeIds([...next]);
  };

  const skillIds = (Array.isArray(data.skills) ? data.skills : [])
    .filter((x): x is string => typeof x === "string" && !!x);
  const setSkillIds = (next: string[]) => onChange({ skills: next });
  const selectedSkillIds = new Set(skillIds);
  const mountedSkillCount = skillIds.length;
  const toggleSkill = (id: string, checked: boolean) => {
    const next = new Set(skillIds);
    if (checked) next.add(id); else next.delete(id);
    setSkillIds([...next]);
  };

  // 绑定全局 Agent：其余配置全部继承，节点只展示绑定信息与任务提示词
  if (boundAgentId) {
    return (
      <div className="wf-ai">
        {agentBindingSection}
        <section className="wf-ai-section">
          <div className="wf-ai-section__head">任务</div>
          <div className="wf-ai-rows">
            <AiRow name="prompt" label="任务提示词" type="string" required>
              <AiTextArea
                value={str(data.prompt)}
                onChange={(v) => onChange({ prompt: v })}
                placeholder="描述 Agent 要完成的任务，支持 ${节点id.字段} 变量"
                rows={4}
                onOptimize={() => setOptimize({
                  kind: "agent_task", title: "任务提示词", text: str(data.prompt),
                })}
              />
            </AiRow>
          </div>
        </section>
        {optimize ? (
          <PromptOptimizeDialog
            kind={optimize.kind}
            title={optimize.title}
            original={optimize.text}
            context={optimizeContext(optimize.kind)}
            onClose={() => setOptimize(null)}
            onApply={(text) => onChange({ prompt: text })}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className="wf-ai">
      {agentBindingSection}
      {mcpOpen ? createPortal(
        <McpManagerModal onClose={() => setMcpOpen(false)} />,
        document.body,
      ) : null}
      {subagentMgrOpen ? createPortal(
        <SubagentManagerModal onClose={() => setSubagentMgrOpen(false)} />,
        document.body,
      ) : null}
      {kbOpen ? createPortal(
        <KnowledgeManagerModal onClose={() => setKbOpen(false)} />,
        document.body,
      ) : null}
      {skillLibOpen ? createPortal(
        <SkillLibraryModal onClose={() => setSkillLibOpen(false)} />,
        document.body,
      ) : null}
      {/* 模型 */}
      <section className="wf-ai-section">
        <div className="wf-ai-section__head">模型</div>
        <div className="wf-ai-colhead"><span>参数</span><span>类型</span><span>值</span></div>
        <div className="wf-ai-rows">
          <AiRow name="model" label="模型" type="string" required>
            <ValueInput value={str(data.model)} onChange={(v) => onChange({ model: v })} placeholder="必填，例如 deepseek-chat" />
          </AiRow>
          <AiRow name="base_url" label="接口地址" type="string" required>
            <ValueInput value={str(data.base_url)} onChange={(v) => onChange({ base_url: v })} placeholder="必填，例如 https://api.deepseek.com/v1" />
          </AiRow>
          <AiRow name="api_key" label="API Key" type="string" required>
            <ValueInput value={str(data.api_key)} onChange={(v) => onChange({ api_key: v })} placeholder="必填，仅本节点使用" />
          </AiRow>
          <AiRow name="temperature" label="温度" type="number">
            <input
              className="wf-input wf-input--sm"
              type="number"
              min={0}
              max={2}
              step={0.1}
              value={num(data.temperature, 0.7)}
              onChange={(e) => onChange({ temperature: Number(e.target.value) })}
            />
          </AiRow>
          <AiRow name="max_input_tokens" label="最大输入" type="integer">
            <input
              className="wf-input wf-input--sm"
              type="number"
              min={0}
              step={1024}
              value={num(data.max_input_tokens, 456704)}
              placeholder="0 = 不限制"
              onChange={(e) => onChange({ max_input_tokens: Math.max(0, Math.trunc(Number(e.target.value) || 0)) })}
            />
          </AiRow>
          <AiRow name="max_tokens" label="最大输出" type="integer">
            <input
              className="wf-input wf-input--sm"
              type="number"
              min={1}
              step={128}
              value={num(data.max_tokens, 65536)}
              onChange={(e) => onChange({ max_tokens: Math.max(1, Math.trunc(Number(e.target.value) || 1)) })}
            />
          </AiRow>
          <AiRow name="reasoning_effort" label="思考等级" type="string">
            <select
              className="wf-input wf-input--sm"
              value={str(data.reasoning_effort)}
              onChange={(e) => onChange({ reasoning_effort: e.target.value })}
            >
              <option value="none">默认（关闭思考）</option>
              <option value="minimal">minimal（最少量）</option>
              <option value="low">low（低）</option>
              <option value="medium">medium（中）</option>
              <option value="high">high（高）</option>
              <option value="xhigh">xhigh（极高）</option>
              <option value="max">max（最大）</option>
            </select>
          </AiRow>
          <AiRow name="max_steps" label="最大步数" type="integer">
            <input
              className="wf-input wf-input--sm"
              type="number"
              min={1}
              step={1}
              value={num(data.max_steps, 20)}
              onChange={(e) => onChange({ max_steps: Math.max(1, Math.trunc(Number(e.target.value) || 1)) })}
            />
          </AiRow>
          <AiRow name="timeout" label="超时（秒）" type="number">
            <input
              className="wf-input wf-input--sm"
              type="number"
              min={1}
              step={10}
              value={num(data.timeout, 300)}
              onChange={(e) => onChange({ timeout: Math.max(1, Math.trunc(Number(e.target.value) || 1)) })}
            />
          </AiRow>
        </div>
      </section>

      {/* 任务 */}
      <section className="wf-ai-section">
        <div className="wf-ai-section__head">任务</div>
        <div className="wf-ai-rows">
          <AiRow name="prompt" label="任务提示词" type="string" required>
            <AiTextArea
              value={str(data.prompt)}
              onChange={(v) => onChange({ prompt: v })}
              placeholder="描述 Agent 要完成的任务，支持 ${节点id.字段} 变量"
              rows={4}
              onOptimize={() => setOptimize({
                kind: "agent_task", title: "任务提示词", text: str(data.prompt),
              })}
            />
          </AiRow>
          <AiRow name="system_prompt" label="系统提示词" type="string">
            <AiTextArea
              value={str(data.system_prompt)}
              onChange={(v) => onChange({ system_prompt: v })}
              placeholder="可选，约束角色与输出风格"
              rows={2}
              onOptimize={() => setOptimize({
                kind: "agent_system", title: "系统提示词", text: str(data.system_prompt),
              })}
            />
          </AiRow>
        </div>
      </section>

      {optimize ? (
        <PromptOptimizeDialog
          kind={optimize.kind}
          title={optimize.title}
          original={optimize.text}
          context={optimizeContext(optimize.kind)}
          onClose={() => setOptimize(null)}
          onApply={(text) => {
            if (optimize.kind === "agent_task") onChange({ prompt: text });
            else onChange({ system_prompt: text });
          }}
        />
      ) : null}

      {/* 工作区 */}
      <section className="wf-ai-section">
        <div className="wf-ai-section__head">工作区</div>
        <div className="wf-ai-rows">
          <AiRow name="workspace" label="目录" type="string">
            <div className="wf-agent-knowledge__pick">
              <ValueInput
                value={str(data.workspace)}
                onChange={(v) => onChange({ workspace: v })}
                placeholder="留空则使用节点默认工作区"
              />
              <button type="button" className="wf-btn wf-btn--sm" onClick={() => void pickWorkspace()}>
                <FolderOpen size={13} /> 选择
              </button>
              <button
                type="button"
                className="wf-btn wf-btn--sm"
                disabled={!str(data.workspace)}
                title={str(data.workspace) ? "在文件资源管理器中打开工作区" : "请先设置工作区目录"}
                onClick={() => void openWorkspace()}
              >
                <FolderOpen size={13} /> 打开
              </button>
              <button
                type="button"
                className="wf-btn wf-btn--sm"
                disabled={!str(data.workspace)}
                title="查看工作区中的运行产物"
                onClick={() => void loadWorkspaceFiles()}
              >
                <FileText size={13} /> 产物
              </button>
            </div>
          </AiRow>
        </div>
        <div className="wf-field__hint">
          运行期间创建的文件会写入该目录；留空时自动使用 data/workspaces/&lt;工作流ID&gt;/&lt;节点ID&gt;。
        </div>
      </section>

      {/* 工具白名单 */}
      <section className="wf-ai-section">
        <div className="wf-ai-section__head">工具白名单 · 已选 {tools.length}</div>
        <div className="wf-field__hint">勾选后 Agent 才能在任务中调用对应工具；内置文件工具限制在工作区内，命令工具请谨慎开启。</div>
        <div className="wf-agent-tools">
          <div className="wf-agent-tools__group">
            <div className="wf-agent-tools__title">内置工具</div>
            {AGENT_BUILTIN_TOOLS.map((tool) => {
              const value = `builtin:${tool.name}`;
              return (
                <label className="wf-agent-tool" key={value} title={tool.desc}>
                  <input
                    type="checkbox"
                    checked={selected.has(value)}
                    onChange={(e) => toggleTool(value, e.target.checked)}
                  />
                  <span className="wf-agent-tool__name">{tool.label}</span>
                  <span className="wf-agent-tool__desc">{tool.desc}</span>
                </label>
              );
            })}
          </div>
          <div className="wf-agent-tools__group">
            <div className="wf-agent-tools__title">浏览器工具</div>
            {AGENT_BROWSER_TOOLS.map((tool) => {
              const value = `browser:${tool.name}`;
              return (
                <label className="wf-agent-tool" key={value} title={tool.name}>
                  <input
                    type="checkbox"
                    checked={selected.has(value)}
                    onChange={(e) => toggleTool(value, e.target.checked)}
                  />
                  <span className="wf-agent-tool__name">{tool.label}</span>
                  <span className="wf-agent-tool__desc">{tool.name}</span>
                </label>
              );
            })}
          </div>
          <div className="wf-agent-tools__group">
            <div className="wf-agent-tools__head">
              <span className="wf-agent-tools__title">插件工具</span>
              <div className="wf-agent-tools__headactions">
                <AgentPluginToolPicker
                  plugins={plugins}
                  selected={selected}
                  loading={loading}
                  onToggle={toggleTool}
                />
                <button type="button" className="wf-btn wf-btn--sm" onClick={() => openSettingsModal({ tab: "plugins" })}
                  title="到「工作台设置 → 插件库」管理插件">
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            {selectedPluginTools.length === 0 ? (
              <div className="wf-agent-tools__empty">
                {loading ? "正在读取插件…" : "尚未添加插件工具"}
              </div>
            ) : selectedPluginTools.map(({ token, pluginId, toolName, plugin, tool }) => {
              const missing = pluginsLoaded && (!plugin || !tool);
              const fields = tool?.inputs ?? [];
              const hasParams = !missing && fields.length > 0;
              const defaults = savedDefaultsOf(plugin, tool);
              const overrides = toolParams[token] ?? {};
              const open = hasParams && Boolean(paramOpen[token]);
              return (
                <div className="wf-agent-pluginrow" key={token}>
                  <div
                    className={"wf-agent-tool wf-agent-tool--selected" + (missing ? " is-missing" : "")}
                    title={token}
                  >
                    {hasParams ? (
                      <button
                        type="button"
                        className="wf-agent-tool__expand"
                        title={open ? "收起参数" : "填写参数"}
                        onClick={() => setParamOpen((cur) => ({ ...cur, [token]: !cur[token] }))}
                      >
                        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </button>
                    ) : <span />}
                    <span className="wf-agent-tool__name">
                      {plugin ? plugin.name : pluginId} · {tool ? (tool.label || tool.name) : toolName}
                    </span>
                    <span className="wf-agent-tool__desc">
                      {missing ? "插件或工具已失效" : (tool?.description || toolName)}
                    </span>
                    <button
                      type="button"
                      className="wf-agent-tool__del"
                      title="移除"
                      onClick={() => toggleTool(token, false)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                  {open ? (
                    <div className="wf-agent-tool__params">
                      <div className="wf-varlist wf-varlist--plugin">
                        <div className="wf-varlist__headers">
                          <span>字段</span>
                          <span>类型</span>
                          <span>取值</span>
                        </div>
                        {fields.map((field) => {
                          const hasOverride = Object.prototype.hasOwnProperty.call(overrides, field.name);
                          const raw = hasOverride ? overrides[field.name]
                            : Object.prototype.hasOwnProperty.call(defaults, field.name)
                              ? defaults[field.name] : field.default;
                          let control;
                          if (field.type === "boolean") {
                            const current = raw === true || raw === "true" ? "true"
                              : raw === false || raw === "false" ? "false" : "";
                            control = (
                              <select className="wf-input wf-input--sm" value={current}
                                onChange={(e) => setToolParam(token, field.name,
                                  e.target.value === "" ? "" : e.target.value === "true")}>
                                <option value="">未设置</option>
                                <option value="true">true</option>
                                <option value="false">false</option>
                              </select>
                            );
                          } else if (field.type === "enum" && Array.isArray(field.options)) {
                            control = (
                              <select className="wf-input wf-input--sm" value={str(raw)}
                                onChange={(e) => setToolParam(token, field.name, e.target.value)}>
                                <option value="">未设置</option>
                                {field.options.map((o) => (
                                  <option key={String(o)} value={String(o)}>{String(o)}</option>
                                ))}
                              </select>
                            );
                          } else {
                            control = (
                              <ValueInput
                                value={raw == null ? "" : String(raw)}
                                placeholder={field.description
                                  || `请输入 ${field.label || field.name}`}
                                onChange={(v) => setToolParam(token, field.name, v)} />
                            );
                          }
                          return (
                            <div className="wf-varrow" key={field.name}>
                              <div className="wf-plugin-fieldname"
                                title={[field.name, field.description].filter(Boolean).join(" · ")}>
                                <span>{field.label || field.name}</span>
                                {field.required ? <span className="wf-req">必填</span> : null}
                              </div>
                              <span className="wf-plugin-type" title={field.type}>
                                {field.type || "string"}
                              </span>
                              {control}
                            </div>
                          );
                        })}
                      </div>
                      <div className="wf-agent-tool__paramactions">
                        <span>仅当前节点生效</span>
                        <button type="button" className="wf-btn wf-btn--sm"
                          onClick={() => resetToolParams(token)}>
                          恢复默认
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Skill */}
      <section className="wf-ai-section">
        <div className="wf-agent-tools__head">
          <div className="wf-ai-section__head">Skill · 已挂载 {mountedSkillCount}</div>
          <div className="wf-agent-tools__headactions">
            <AgentSkillPicker
              skills={skills}
              selected={selectedSkillIds}
              loading={skillsLoading}
              onToggle={toggleSkill}
            />
            <button type="button" className="wf-btn wf-btn--sm" onClick={() => setSkillLibOpen(true)}>
              <Settings size={13} /> 管理
            </button>
          </div>
        </div>
        <div className="wf-field__hint">
          在「管理」中维护 Skill 后，选择要启用的技能；系统提示词只注入技能概要，正文由 Agent 按需加载，不会执行目录中的脚本。
        </div>
        <div className="wf-agent-knowledge">
          {mountedSkillCount === 0 ? (
            <div className="wf-agent-tools__empty">未挂载 Skill</div>
          ) : skillIds.map((id) => {
            const skill = skills.find((s) => s.id === id);
            const missing = skillsLoaded && !skill;
            return (
              <div
                className={"wf-agent-knowledge__row" + (missing ? " is-missing" : "")}
                key={id}
                title={skill?.description || id}
              >
                <span className="wf-agent-knowledge__path">
                  {skill ? skill.name : `Skill 已失效（${id}）`}
                  {skill ? <em className="wf-agent-knowledge__sub">{skill.description || skill.category}</em> : null}
                </span>
                <button
                  type="button"
                  className="wf-agent-knowledge__del"
                  title="移除"
                  onClick={() => toggleSkill(id, false)}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {/* MCP 服务 */}
      <section className="wf-ai-section">
        <div className="wf-agent-tools__head">
          <div className="wf-ai-section__head">
            MCP 服务 · 已选 {tools.filter((t) => t.startsWith("mcp:")).length}
          </div>
          <div className="wf-agent-tools__headactions">
            <AgentMcpPicker
              servers={mcpServers}
              selected={selectedMcpServerIds}
              loading={mcpServersLoading}
              toolsLoading={mcpToolsLoading}
              onToggle={(server, checked) => void toggleMcpServer(server, checked)}
            />
            <button type="button" className="wf-btn wf-btn--sm" onClick={() => setMcpOpen(true)}>
              <Settings size={13} /> 管理
            </button>
          </div>
        </div>
        <div className="wf-field__hint">
          在「管理」中维护 MCP 服务后，从下拉中选择要启用的服务；勾选服务会启用其全部工具，可再按需取消单个工具。
        </div>
        <div className="wf-agent-tools">
          {mcpServers.length === 0 ? (
            <div className="wf-agent-tools__empty">暂无 MCP 服务，点击「管理」添加</div>
          ) : selectedMcpServers.length === 0 ? (
            <div className="wf-agent-tools__empty">尚未添加 MCP 服务</div>
          ) : selectedMcpServers.map((server) => {
            const list = mcpTools[server.id];
            const err = mcpToolErrors[server.id];
            return (
              <div className="wf-agent-tools__plugin" key={server.id}>
                <div className="wf-agent-tools__plugin-name" title={server.description || server.name}>
                  {server.name}
                  <span className="wf-agent-tools__transport">{server.transport}</span>
                  <button
                    type="button"
                    className="wf-agent-tools__load"
                    onClick={() => void loadMcpTools(server.id, Boolean(list))}
                  >
                    {mcpToolsLoading[server.id] ? "连接中…" : list ? "刷新工具" : "加载工具"}
                  </button>
                </div>
                {err ? <div className="wf-agent-tools__empty">{err}</div> : null}
                {list && list.length === 0 && !err ? (
                  <div className="wf-agent-tools__empty">该服务没有可用工具</div>
                ) : null}
                {(list ?? []).map((tool) => {
                  const value = `mcp:${server.id}:${tool.name}`;
                  return (
                    <label className="wf-agent-tool" key={value} title={tool.description || tool.name}>
                      <input
                        type="checkbox"
                        checked={selected.has(value)}
                        onChange={(e) => toggleTool(value, e.target.checked)}
                      />
                      <span className="wf-agent-tool__name">{tool.name}</span>
                      <span className="wf-agent-tool__desc">{tool.description || ""}</span>
                    </label>
                  );
                })}
              </div>
            );
          })}
        </div>
      </section>

      {/* 子 Agent */}
      <section className="wf-ai-section">
        <div className="wf-agent-tools__head">
          <div className="wf-ai-section__head">子 Agent · 已选 {subagentIds.length}</div>
          <div className="wf-agent-tools__headactions">
            <AgentSubagentPicker
              subagents={subagents}
              selected={selectedSubagentIds}
              loading={subagentsLoading}
              onToggle={toggleSubagent}
            />
            <button type="button" className="wf-btn wf-btn--sm" onClick={() => setSubagentMgrOpen(true)}>
              <Settings size={13} /> 管理
            </button>
          </div>
        </div>
        <div className="wf-field__hint">
          在「管理」中维护子 Agent 后选择启用；主 Agent 通过工具把任务委派给子 Agent，结果只回传摘要。子 Agent 默认继承主 Agent 的工具（不包含其他子 Agent）。
        </div>
        <div className="wf-agent-tools">
          {subagentIds.length === 0 ? (
            <div className="wf-agent-tools__empty">尚未添加子 Agent</div>
          ) : subagentIds.map((id) => {
            const config = subagents.find((s) => s.id === id);
            const missing = subagentsLoaded && !config;
            const overrides = subagentParams[id] ?? {};
            const open = Boolean(subagentOpen[id]);
            return (
              <div className="wf-agent-pluginrow" key={id}>
                <div
                  className={"wf-agent-tool wf-agent-tool--selected" + (missing ? " is-missing" : "")}
                  title={id}
                >
                  <button
                    type="button"
                    className="wf-agent-tool__expand"
                    title={open ? "收起覆盖参数" : "覆盖参数"}
                    onClick={() => setSubagentOpen((cur) => ({ ...cur, [id]: !cur[id] }))}
                  >
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                  <span className="wf-agent-tool__name">
                    {config ? config.name : `子 Agent 已失效（${id}）`}
                  </span>
                  <span className="wf-agent-tool__desc">
                    {missing
                      ? "请到「管理」中重新创建或移除"
                      : (config?.description || config?.model || id)}
                  </span>
                  <button
                    type="button"
                    className="wf-agent-tool__del"
                    title="移除"
                    onClick={() => toggleSubagent(id, false)}
                  >
                    <X size={12} />
                  </button>
                </div>
                {open ? (
                  <div className="wf-agent-tool__params">
                    <div className="wf-varlist wf-varlist--plugin">
                      <div className="wf-varlist__headers">
                        <span>参数</span><span>类型</span><span>覆盖值</span>
                      </div>
                      <div className="wf-varrow">
                        <div className="wf-plugin-fieldname"><span>模型</span></div>
                        <span className="wf-plugin-type">string</span>
                        <ValueInput value={str(overrides.model)}
                          placeholder={config?.model || "继承主 Agent"}
                          onChange={(v) => setSubagentParam(id, "model", v)} />
                      </div>
                      <div className="wf-varrow">
                        <div className="wf-plugin-fieldname"><span>接口地址</span></div>
                        <span className="wf-plugin-type">string</span>
                        <ValueInput value={str(overrides.base_url)}
                          placeholder={config?.base_url || "继承主 Agent"}
                          onChange={(v) => setSubagentParam(id, "base_url", v)} />
                      </div>
                      <div className="wf-varrow">
                        <div className="wf-plugin-fieldname"><span>API Key</span></div>
                        <span className="wf-plugin-type">string</span>
                        <ValueInput value={str(overrides.api_key)}
                          placeholder={config?.api_key ? "已配置，可覆盖" : "继承主 Agent"}
                          onChange={(v) => setSubagentParam(id, "api_key", v)} />
                      </div>
                      <div className="wf-varrow">
                        <div className="wf-plugin-fieldname"><span>温度</span></div>
                        <span className="wf-plugin-type">number</span>
                        <input className="wf-input wf-input--sm" type="number" min={0} max={2} step={0.1}
                          value={overrides.temperature == null ? "" : String(overrides.temperature)}
                          placeholder={config?.temperature == null ? "继承" : String(config.temperature)}
                          onChange={(e) => setSubagentParam(id, "temperature",
                            e.target.value === "" ? "" : Number(e.target.value))} />
                      </div>
                      <div className="wf-varrow">
                        <div className="wf-plugin-fieldname"><span>最大输出</span></div>
                        <span className="wf-plugin-type">integer</span>
                        <input className="wf-input wf-input--sm" type="number" min={1} step={128}
                          value={overrides.max_tokens == null ? "" : String(overrides.max_tokens)}
                          placeholder={config?.max_tokens == null ? "继承" : String(config.max_tokens)}
                          onChange={(e) => setSubagentParam(id, "max_tokens",
                            e.target.value === "" ? "" : Math.max(1, Math.trunc(Number(e.target.value) || 1)))} />
                      </div>
                      <div className="wf-varrow">
                        <div className="wf-plugin-fieldname"><span>最大步数</span></div>
                        <span className="wf-plugin-type">integer</span>
                        <input className="wf-input wf-input--sm" type="number" min={1} step={1}
                          value={overrides.max_steps == null ? "" : String(overrides.max_steps)}
                          placeholder={String(config?.max_steps ?? 20)}
                          onChange={(e) => setSubagentParam(id, "max_steps",
                            e.target.value === "" ? "" : Math.max(1, Math.trunc(Number(e.target.value) || 1)))} />
                      </div>
                      <div className="wf-varrow">
                        <div className="wf-plugin-fieldname"><span>超时（秒）</span></div>
                        <span className="wf-plugin-type">number</span>
                        <input className="wf-input wf-input--sm" type="number" min={1} step={10}
                          value={overrides.timeout == null ? "" : String(overrides.timeout)}
                          placeholder={String(config?.timeout ?? 300)}
                          onChange={(e) => setSubagentParam(id, "timeout",
                            e.target.value === "" ? "" : Math.max(1, Math.trunc(Number(e.target.value) || 1)))} />
                      </div>
                    </div>
                    <label className="wf-mcpform__full">
                      <span>追加提示词（可选）</span>
                      <textarea className="wf-input wf-input--sm" rows={2}
                        value={str(overrides.prompt_append)}
                        placeholder="追加到子 Agent 任务提示词之后"
                        onChange={(e) => setSubagentParam(id, "prompt_append", e.target.value)} />
                    </label>
                    <div className="wf-agent-tool__paramactions">
                      <span>留空则使用全局子 Agent 配置</span>
                      <button type="button" className="wf-btn wf-btn--sm"
                        onClick={() => resetSubagentParams(id)}>
                        恢复默认
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      {/* 知识库 */}
      <section className="wf-ai-section">
        <div className="wf-agent-tools__head">
          <div className="wf-ai-section__head">知识库 · 已挂载 {mountedKbCount}</div>
          <div className="wf-agent-tools__headactions">
            <AgentKnowledgePicker
              bases={kbBases}
              selected={selectedKbIds}
              loading={kbLoading}
              onToggle={toggleKb}
            />
            <button type="button" className="wf-btn wf-btn--sm" onClick={() => setKbOpen(true)}>
              <Settings size={13} /> 管理
            </button>
          </div>
        </div>
        <div className="wf-field__hint">
          在「管理」中维护知识库后，选择要挂载的知识库；Agent 会自动获得 knowledge_search 工具，只在这些范围内检索。
        </div>
        <div className="wf-agent-knowledge">
          {mountedKbCount === 0 ? (
            <div className="wf-agent-tools__empty">未挂载知识库</div>
          ) : (
            <>
              {knowledgeIds.map((id) => {
                const base = kbBases.find((b) => b.id === id);
                const missing = kbLoaded && !base;
                return (
                  <div
                    className={"wf-agent-knowledge__row" + (missing ? " is-missing" : "")}
                    key={id}
                    title={base?.path || id}
                  >
                    <span className="wf-agent-knowledge__path">
                      {base ? base.name : `知识库已失效（${id}）`}
                      {base ? <em className="wf-agent-knowledge__sub">{base.path}</em> : null}
                    </span>
                    <button
                      type="button"
                      className="wf-agent-knowledge__del"
                      title="移除"
                      onClick={() => toggleKb(id, false)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
              {knowledgePaths.map((path, index) => (
                <div className="wf-agent-knowledge__row" key={`${path}-${index}`} title={path}>
                  <span className="wf-agent-knowledge__path">
                    {path}
                    <em className="wf-agent-knowledge__sub">本地路径</em>
                  </span>
                  <button
                    type="button"
                    className="wf-agent-knowledge__del"
                    title="移除"
                    onClick={() => setKnowledgePaths(knowledgePaths.filter((_, i) => i !== index))}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </>
          )}
        </div>
      </section>

      {/* 输出（只读） */}
      <section className="wf-ai-section">
        <div className="wf-ai-section__head">输出</div>
        <div className="wf-ai-outputs">
          {outputs.map((o) => (
            <div className="wf-ai-output" key={o.name}>
              <span className="wf-ai-output__name">{o.name}</span>
              <span className="wf-ai-output__type">{o.type}</span>
            </div>
          ))}
        </div>
        <div className="wf-field__hint">steps 会记录每一步的工具调用与模型回合，truncated 表示是否因达到最大步数而提前结束。</div>
      </section>

      {wsOpen ? createPortal(
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setWsOpen(false); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              工作区产物
              <button className="prompt-dialog__close" title="关闭" onClick={() => setWsOpen(false)}>
                <X size={14} />
              </button>
            </div>
            <div style={{ padding: "12px 16px", maxHeight: "55vh", overflow: "auto" }}>
              {wsLoading ? (
                <div className="wf-field__hint"><Loader2 size={14} className="spin" /> 读取中…</div>
              ) : wsEntries.length === 0 ? (
                <div className="wf-agent-tools__empty">工作区暂无文件</div>
              ) : (
                wsEntries.map((entry) => (
                  <div
                    key={entry.path}
                    className="wf-agent-knowledge__row"
                    style={{ cursor: "pointer" }}
                    onClick={() => void openWorkspaceEntry(entry)}
                    title={entry.path}
                  >
                    <span className="wf-agent-knowledge__path">
                      {entry.type === "dir" ? "[目录] " : ""}{entry.path}
                    </span>
                    <span className="wf-agent-knowledge__sub">
                      {entry.type === "dir" ? "目录" : `${entry.size} B`}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}


function NodeForm({ type, data, inSubflow, onChange, onEditSubflow }: {
  type: WorkflowNodeType;
  data: Record<string, unknown>;
  inSubflow?: boolean;
  onChange: (patch: Record<string, unknown>) => void;
  onEditSubflow: () => void;
}) {
  switch (type) {
    case "start":
      return <StartForm data={data} inSubflow={inSubflow} onChange={onChange} />;

    case "end":
      return <EndForm data={data} onChange={onChange} />;

    case "plugin":
      return <PluginForm data={data} onChange={onChange} />;

    case "agent":
      return <AgentForm data={data} onChange={onChange} />;

    case "workflow":
      return <WorkflowForm data={data} onChange={onChange} />;

    case "code": {
      const inputVars = (Array.isArray(data.input_vars) ? data.input_vars : []) as Record<string, unknown>[];
      const outputVars = (Array.isArray(data.output_vars) ? data.output_vars : []) as Record<string, unknown>[];
      const setInRow = (i: number, patch: Record<string, unknown>) =>
        onChange({ input_vars: inputVars.map((v, xi) => (xi === i ? { ...v, ...patch } : v)) });
      const addInVar = () =>
        onChange({ input_vars: [...inputVars, { name: "", type: "string", value: "" }] });
      const delInVar = (i: number) =>
        onChange({ input_vars: inputVars.filter((_, xi) => xi !== i) });
      const setOutRow = (i: number, patch: Record<string, unknown>) =>
        onChange({ output_vars: outputVars.map((v, xi) => (xi === i ? { ...v, ...patch } : v)) });
      const addOutVar = () =>
        onChange({ output_vars: [...outputVars, { name: "", type: "string" }] });
      const delOutVar = (i: number) =>
        onChange({ output_vars: outputVars.filter((_, xi) => xi !== i) });

      return (
        <>
          {/* 输入 */}
          <div className="wf-codesec">
            <div className="wf-codesec__head">
              <span className="wf-codesec__title">输入</span>
              <button type="button" className="wf-codesec__add" title="添加输入变量" onClick={addInVar}>
                <Plus size={13} />
              </button>
            </div>
            {inputVars.length > 0 ? (
              <>
                <div className="wf-codesec__colheaders">
                  <span>变量名</span>
                  <span>变量值</span>
                </div>
                <div className="wf-codesec__rows">
                  {inputVars.map((v, i) => (
                    <div className="wf-codesec__row" key={i}>
                      <div className="wf-codesec__name-group">
                        <input
                          className="wf-input wf-input--sm"
                          value={str(v.name)}
                          placeholder="变量名"
                          spellCheck={false}
                          onChange={(e) => setInRow(i, { name: e.target.value })}
                        />
                        <TypeSelect compact value={str(v.type, "string")} onChange={(t) => setInRow(i, { type: t })} />
                      </div>
                      <div className="wf-codesec__val-group">
                        <CodeInputValue
                          value={str(v.value)}
                          onChange={(val) => setInRow(i, { value: val })}
                        />
                        <button type="button" className="wf-codesec__del" title="删除" onClick={() => delInVar(i)}>
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="wf-props__empty">暂无输入变量</div>
            )}
          </div>

          {/* 代码 */}
          <div className="wf-codesec">
            <div className="wf-codesec__head">
              <span className="wf-codesec__title">代码</span>
              <div className="wf-codesec__head-right">
                <select
                  className="wf-codesec__lang-select"
                  value={str(data.language, "javascript")}
                  onChange={(e) => onChange({ language: e.target.value })}
                >
                  <option value="javascript">JavaScript</option>
                  <option value="python">Python</option>
                </select>
                <label className="wf-codesec__timeout">
                  <span>超时</span>
                  <input
                    type="number"
                    className="wf-codesec__timeout-input"
                    min={1}
                    value={num(data.timeout, 30)}
                    onChange={(e) => onChange({ timeout: Number(e.target.value) })}
                  />
                  <span>s</span>
                </label>
              </div>
            </div>
            <textarea
              className="wf-input wf-textarea wf-textarea--dark"
              rows={8}
              value={str(data.code)}
              spellCheck={false}
              onChange={(e) => onChange({ code: e.target.value })}
            />
          </div>

          {/* 输出 */}
          <div className="wf-codesec">
            <div className="wf-codesec__head">
              <span className="wf-codesec__title">输出</span>
              <button type="button" className="wf-codesec__add" title="添加输出变量" onClick={addOutVar}>
                <Plus size={13} />
              </button>
            </div>
            {outputVars.length > 0 ? (
              <>
                <div className="wf-codesec__colheaders">
                  <span>变量名</span>
                  <span>变量类型</span>
                </div>
                <div className="wf-codesec__rows">
                  {outputVars.map((v, i) => (
                    <OutputVarRow
                      key={i}
                      item={v}
                      depth={0}
                      onChange={(patch) => setOutRow(i, patch)}
                      onDelete={() => delOutVar(i)}
                    />
                  ))}
                </div>
              </>
            ) : (
              <div className="wf-props__empty">暂无输出变量</div>
            )}
          </div>
        </>
      );
    }

    case "if":
      return (
        <>
          <TextField label="左值" value={str(data.left)} onChange={(v) => onChange({ left: v })} placeholder="${节点id.字段} 或字面量" />
          <SelectField
            label="判断"
            value={str(data.operator, "==")}
            options={[
              { value: "==", label: "等于" }, { value: "!=", label: "不等于" },
              { value: ">", label: "大于" }, { value: ">=", label: "大于等于" },
              { value: "<", label: "小于" }, { value: "<=", label: "小于等于" },
              { value: "contains", label: "包含" }, { value: "not_contains", label: "不包含" },
              { value: "empty", label: "为空" }, { value: "not_empty", label: "不为空" },
            ]}
            onChange={(v) => onChange({ operator: v })}
          />
          <TextField label="右值" value={str(data.right)} onChange={(v) => onChange({ right: v })} placeholder="比较值；字符串建议加引号" />
          {/* 最大重试次数：仅存在回跳边（输出连回上游）时生效，非法输入回落到默认 5 并夹取 1..50 */}
          <Field label="最大重试次数">
            <input
              className="wf-input"
              type="number"
              min={1}
              max={50}
              value={Number.isFinite(num(data.max_retries, 5)) ? num(data.max_retries, 5) : 5}
              onChange={(e) => {
                const n = Math.floor(Number(e.target.value));
                onChange({ max_retries: Number.isFinite(n) ? Math.min(50, Math.max(1, n)) : 5 });
              }}
            />
            <div className="wf-props__hint">仅当本节点存在回跳边（输出连回上游）时生效（1-50）</div>
          </Field>
          <div className="wf-props__hint">满足条件走「是」，否则走「否」。字符串值请写成 "文本"。</div>
        </>
      );

    case "error":
      return (
        <>
          <div className="wf-props__hint">
            把「可能失败」的节点连到本节点入口：上游<b>失败</b>走「异常」出口做兜底，上游<b>成功</b>走「正常」出口继续原流程。
          </div>
          <div className="wf-props__hint">
            仅判定<b>直接上游</b>；要捕获其它节点的异常，需把它们直接连到本节点。捕获到的
            branch / failed_node / error 可供下游引用。
          </div>
        </>
      );

    case "loop": {
      const loopType = str(data.loop_type, "array");
      return (
        <>
          <SelectField
            label="循环类型"
            value={loopType}
            options={[
              { value: "array", label: "使用数组循环" },
              { value: "count", label: "指定循环次数" },
              { value: "infinite", label: "无限循环" },
            ]}
            onChange={(v) => onChange({ loop_type: v })}
          />
          {loopType === "array" ? (
            <TextField label="循环数组" value={str(data.items)} onChange={(v) => onChange({ items: v })} placeholder='${节点id.list}，或 ["a","b"]' />
          ) : null}
          {loopType === "count" ? (
            <NumberField label="循环次数" value={num(data.count, 1)} onChange={(v) => onChange({ count: v })} />
          ) : null}
          <NumberField
            label={loopType === "array" ? "最大循环次数" : "最大循环次数（安全上限）"}
            value={num(data.max_iterations, 100)}
            onChange={(v) => onChange({ max_iterations: v })}
          />
          <SubflowField
            data={data}
            onEdit={onEditSubflow}
            hint={loopType === "infinite"
              ? "无限循环会持续执行，直到手动停止或达到安全上限"
              : "循环体内可用 ${loop.index} / ${loop.item} 引用当前项"}
          />
        </>
      );
    }

    case "batch":
      return (
        <>
          <TextField label="批处理数组" value={str(data.items)} onChange={(v) => onChange({ items: v })} placeholder='${节点id.list}，或 ["a","b"]' />
          <NumberField label="并发数" value={num(data.concurrency, 3)} onChange={(v) => onChange({ concurrency: v })} />
          <SubflowField data={data} onEdit={onEditSubflow} hint="批处理体内可用 ${batch.index} / ${batch.item} 引用当前项" />
        </>
      );

    case "fanout": {
      const mode = str(data.mode, "agent");
      const steps = Array.isArray(data.steps) ? data.steps : [];
      return (
        <>
          <SelectField
            label="扇出模式"
            value={mode}
            options={[
              { value: "agent", label: "子 Agent 任务" },
              { value: "browser", label: "浏览器自动化任务" },
              { value: "subflow", label: "子流程" },
            ]}
            onChange={(v) => onChange({ mode: v })}
          />
          <TextField
            label="扇出数组"
            value={str(data.items)}
            onChange={(v) => onChange({ items: v })}
            placeholder='${节点id.list}，或 ["a","b"]'
            hint="每项作为一个子任务；任务内可用 ${fanout.index} / ${fanout.item} / ${fanout.length} / ${fanout.key}"
          />
          <NumberField label="并发数" value={num(data.concurrency, 3)} onChange={(v) => onChange({ concurrency: v })} />
          <NumberField label="单子任务超时（秒）" value={num(data.timeout, 120)} onChange={(v) => onChange({ timeout: v })} />
          <CheckField
            label="允许部分子任务失败（输出 status=partial）"
            checked={Boolean(data.allow_partial)}
            onChange={(v) => onChange({ allow_partial: v })}
          />
          {mode === "agent" ? (
            <>
              <TextField
                label="绑定全局 Agent ID（可选）"
                value={str(data.agent_id)}
                onChange={(v) => onChange({ agent_id: v })}
                placeholder="留空则使用下方内联配置"
              />
              <AreaField
                label="任务提示词（逐项插值）"
                value={str(data.prompt)}
                onChange={(v) => onChange({ prompt: v })}
                placeholder="处理 ${fanout.item} …"
              />
              {!str(data.agent_id) ? (
                <>
                  <TextField label="模型" value={str(data.model)} onChange={(v) => onChange({ model: v })} />
                  <TextField label="接口地址" value={str(data.base_url)} onChange={(v) => onChange({ base_url: v })} />
                  <AreaField label="系统提示词（可选）" value={str(data.system_prompt)} onChange={(v) => onChange({ system_prompt: v })} />
                </>
              ) : null}
            </>
          ) : null}
          {mode === "browser" ? (
            <>
              <TextField
                label="网址模板（简化配置，可选）"
                value={str(data.url)}
                onChange={(v) => onChange({ url: v })}
                placeholder="https://example.com/${fanout.item}"
              />
              <AreaField
                label="浏览器步骤（JSON 数组，优先于网址模板）"
                rows={5}
                value={JSON.stringify(steps, null, 2)}
                onChange={(v) => {
                  try {
                    const parsed = JSON.parse(v);
                    if (Array.isArray(parsed)) onChange({ steps: parsed });
                  } catch {
                    // 输入中间态暂不写回，避免半截 JSON 覆盖配置
                  }
                }}
                placeholder='[{"action":"open","url":"${fanout.item.url}"},{"action":"extract","selector":"h1"}]'
              />
            </>
          ) : null}
          {mode === "subflow" ? (
            <SubflowField
              data={data}
              onEdit={onEditSubflow}
              hint="子流程体内可用 ${fanout.index} / ${fanout.item} / ${fanout.length} 引用当前项"
            />
          ) : null}
        </>
      );
    }

    case "aggregate":
      return <AggregateForm data={data} onChange={onChange} />;

    case "async_task":
      return (
        <>
          <NumberField label="超时（秒）" value={num(data.timeout, 60)} onChange={(v) => onChange({ timeout: v })} />
          <SubflowField data={data} onEdit={onEditSubflow} hint="异步分支立即提交，主流程结束后统一等待其完成" />
        </>
      );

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

    case "llm":
    case "image_ai":
    case "video_ai":
    case "audio_ai":
      return <AiModelForm type={type} data={data} onChange={onChange} />;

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

/** ============ 开始节点：输入变量 ============ */
function StartForm({ data, inSubflow = false, onChange }: {
  data: Record<string, unknown>;
  inSubflow?: boolean;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const list = (Array.isArray(data.variables) ? data.variables : []) as Record<string, unknown>[];
  const setRow = (i: number, patch: Record<string, unknown>) => {
    onChange({ variables: list.map((v, xi) => (xi === i ? { ...v, ...patch } : v)) });
  };
  const addRow = () => {
    onChange({ variables: [...list, { name: "", type: "string", required: false, value: "" }] });
  };
  const delRow = (i: number) => {
    onChange({ variables: list.filter((_, xi) => xi !== i) });
  };

  return (
    <>
      <div className="wf-formhead">
        <span className="wf-formhead__title">输入变量</span>
        <button className="wf-mini" onClick={addRow}><Plus size={12} /> 添加变量</button>
      </div>
      {list.length === 0 ? (
        <div className="wf-props__empty">
          {inSubflow
            ? "暂无输入变量。添加后可在「取值」中引用主画布变量或循环项。"
            : "暂无输入变量。添加后，运行时会先弹窗填写参数。"}
        </div>
      ) : (
        <div className={"wf-varlist " + (inSubflow ? "wf-varlist--substart" : "wf-varlist--start")}>
          <div className="wf-varlist__headers">
            <span>变量名</span>
            <span>变量类型</span>
            {inSubflow ? <span>取值</span> : null}
            <span>必填</span>
          </div>
          {list.map((v, i) => (
            <div className="wf-varrow" key={i}>
              <input
                className="wf-input wf-input--sm"
                value={str(v.name)}
                placeholder="变量名"
                spellCheck={false}
                onChange={(e) => setRow(i, { name: e.target.value })}
              />
              <TypeSelect
                compact
                value={str(v.type, "string")}
                onChange={(t) => setRow(i, { type: t })}
              />
              {inSubflow ? (
                <ValueInput
                  value={str(v.value)}
                  placeholder={"${外部节点id.字段} 或 ${loop.item}"}
                  onChange={(val) => setRow(i, { value: val })}
                />
              ) : null}
              <label className="wf-varreq" title="运行时必填">
                <input
                  type="checkbox"
                  checked={bool(v.required)}
                  onChange={(e) => setRow(i, { required: e.target.checked })}
                />
                必填
              </label>
              <button className="wf-varrow__del" title="删除变量" onClick={() => delRow(i)}>
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="wf-props__hint">
        {inSubflow ? (
          <>「取值」支持 {"${节点id.字段}"}、{"${loop.item}"}；下游用 {"${开始节点id.变量名}"} 引用。</>
        ) : (
          <>下游节点用 {"${开始节点id.变量名}"} 引用运行参数。</>
        )}
      </div>
    </>
  );
}

/** ============ AI 模型节点：输入 / 输出 表格面板 ============ */
const AI_OUTPUTS: Record<string, { name: string; type: string }[]> = {
  llm: [
    { name: "content", type: "string" },
    { name: "model", type: "string" },
    { name: "usage", type: "object" },
  ],
  agent: [
    { name: "content", type: "string" },
    { name: "steps", type: "array<object>" },
    { name: "usage", type: "object" },
    { name: "truncated", type: "boolean" },
    { name: "warnings", type: "array<string>" },
  ],
  image_ai: [
    { name: "url", type: "file:image" },
    { name: "b64_json", type: "string" },
    { name: "revised_prompt", type: "string" },
  ],
  video_ai: [
    { name: "url", type: "file:video" },
    { name: "task_id", type: "string" },
    { name: "status", type: "string" },
  ],
  audio_ai: [
    { name: "path", type: "file:audio" },
    { name: "format", type: "string" },
    { name: "model", type: "string" },
  ],
};

function AiRow({ name, label, type, required, onTypeChange, children }: {
  name: string;
  label?: string;
  type: string;
  required?: boolean;
  onTypeChange?: (v: string) => void;
  children: React.ReactNode;
}) {
  const meta = varTypeMeta(type);
  return (
    <div className="wf-ai-row">
      <div className="wf-ai-row__name">
        {label ?? name}
        {required ? <span className="wf-ai-req">*</span> : null}
      </div>
      <div className="wf-ai-row__type">
        {onTypeChange ? (
          <TypeSelect compact value={type} onChange={onTypeChange} />
        ) : (
          <span className="wf-ai-type" title={meta.label}>{meta.label}</span>
        )}
      </div>
      <div className="wf-ai-row__value">{children}</div>
    </div>
  );
}

function AiTextArea({ value, placeholder, rows = 3, onChange, showVars = true, onOptimize }: {
  value: string;
  placeholder?: string;
  rows?: number;
  onChange: (v: string) => void;
  /** 子 Agent 等全局配置没有上游变量上下文，可关闭变量选择入口 */
  showVars?: boolean;
  /** 可选：打开提示词优化预览 */
  onOptimize?: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  return (
    <div className={"wf-ai-textarea" + (onOptimize ? " has-optimize" : "")}>
      <div className="wf-ai-textarea__box">
        <textarea
          ref={ref}
          className="wf-input wf-textarea"
          rows={rows}
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
        />
        {/* 提示词优化按钮：悬浮在输入框右下角（对齐主流对话产品的生成按钮位置） */}
        {onOptimize ? (
          <button
            type="button"
            className="wf-ai-optimize"
            title={value.trim() ? "优化提示词" : "生成提示词"}
            onClick={onOptimize}
          >
            <Sparkles size={13} />
          </button>
        ) : null}
      </div>
      {showVars ? <VarMenu onPick={(t) => insertAtCursor(ref.current, t, value, onChange)} /> : null}
    </div>
  );
}

function AiModelForm({ type, data, onChange }: {
  type: WorkflowNodeType;
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const outputs = AI_OUTPUTS[type] ?? [];
  const isLLM = type === "llm";
  const isImage = type === "image_ai";
  const isVideo = type === "video_ai";
  const isAudio = type === "audio_ai";
  const inputTypes = (data.input_types && typeof data.input_types === "object"
    ? data.input_types : {}) as Record<string, unknown>;
  const outputTypes = (data.output_types && typeof data.output_types === "object"
    ? data.output_types : {}) as Record<string, unknown>;
  const inTypeProps = (name: string, fallback: string) => ({
    type: normalizeVarType(str(inputTypes[name], fallback)),
    onTypeChange: (t: string) => onChange({ input_types: { ...inputTypes, [name]: t } }),
  });
  const outType = (name: string, fallback: string) =>
    normalizeVarType(str(outputTypes[name], fallback));
  const setOutType = (name: string, t: string) =>
    onChange({ output_types: { ...outputTypes, [name]: t } });
  const attachments = (Array.isArray(data.attachments) ? data.attachments : []) as Record<string, unknown>[];
  const setAttachments = (list: Record<string, unknown>[]) => onChange({ attachments: list });
  const addAttachment = () => setAttachments([
    ...attachments,
    { name: `file${attachments.length + 1}`, type: "file", value: "" },
  ]);
  const patchAttachment = (i: number, patch: Record<string, unknown>) =>
    setAttachments(attachments.map((a, xi) => (xi === i ? { ...a, ...patch } : a)));
  const removeAttachment = (i: number) =>
    setAttachments(attachments.filter((_, xi) => xi !== i));
  /** 模型连接参数：AI 对话节点置顶展示，其余 AI 节点保持原有顺序 */
  const connRows = (
    <>
      <AiRow name="model" {...inTypeProps("model", "string")} required>
        <ValueInput value={str(data.model)} onChange={(v) => onChange({ model: v })} placeholder="必填，例如 deepseek-chat" />
      </AiRow>
      <AiRow name="base_url" {...inTypeProps("base_url", "string")} required>
        <ValueInput value={str(data.base_url)} onChange={(v) => onChange({ base_url: v })} placeholder="必填，例如 https://api.deepseek.com/v1" />
      </AiRow>
      <AiRow name="api_key" {...inTypeProps("api_key", "string")} required>
        <ValueInput value={str(data.api_key)} onChange={(v) => onChange({ api_key: v })} placeholder="必填，仅本节点使用" />
      </AiRow>
    </>
  );
  return (
    <div className="wf-ai">
      <section className="wf-ai-section">
        <div className="wf-ai-section__head">输入</div>
        <div className="wf-ai-colhead"><span>变量名</span><span>变量类型</span><span>变量值</span></div>
        <div className="wf-ai-rows">
          {isLLM ? (
            <>
              {connRows}
              <AiRow name="prompt" {...inTypeProps("prompt", "string")} required>
                <AiTextArea value={str(data.prompt)} onChange={(v) => onChange({ prompt: v })} placeholder="输入要发送给模型的内容" rows={3} />
              </AiRow>
              <AiRow name="system_prompt" {...inTypeProps("system_prompt", "string")}>
                <AiTextArea value={str(data.system_prompt)} onChange={(v) => onChange({ system_prompt: v })} placeholder="可选，仅对本节点生效" rows={2} />
              </AiRow>
              <AiRow name="temperature" {...inTypeProps("temperature", "number")}>
                <input className="wf-input wf-input--sm" type="number" min={0} max={2} step={0.1} value={num(data.temperature, 0.7)} onChange={(e) => onChange({ temperature: Number(e.target.value) })} />
              </AiRow>
              <AiRow name="max_input_tokens" label="最大输入" {...inTypeProps("max_input_tokens", "integer")}>
                <input
                  className="wf-input wf-input--sm"
                  type="number"
                  min={0}
                  step={1024}
                  value={num(data.max_input_tokens, 0)}
                  placeholder="0 = 不限制"
                  onChange={(e) => onChange({ max_input_tokens: Math.max(0, Math.trunc(Number(e.target.value) || 0)) })}
                />
              </AiRow>
              <AiRow name="max_tokens" label="最大输出" {...inTypeProps("max_tokens", "integer")}>
                <input className="wf-input wf-input--sm" type="number" min={1} step={128} value={num(data.max_tokens, 2048)} onChange={(e) => onChange({ max_tokens: Math.max(1, Math.trunc(Number(e.target.value) || 1)) })} />
              </AiRow>
              <AiRow name="reasoning_effort" label="思考等级" {...inTypeProps("reasoning_effort", "string")}>
                <select
                  className="wf-input wf-input--sm"
                  value={str(data.reasoning_effort)}
                  onChange={(e) => onChange({ reasoning_effort: e.target.value })}
                >
                  <option value="none">默认（关闭思考）</option>
                  <option value="minimal">minimal（最少量）</option>
                  <option value="low">low（低）</option>
                  <option value="medium">medium（中）</option>
                  <option value="high">high（高）</option>
                  <option value="xhigh">xhigh（极高）</option>
                  <option value="max">max（最大）</option>
                </select>
              </AiRow>
              <div className="wf-ai-attach">
                <div className="wf-ai-attach__head">
                  <span>附件（图片 / 文件，可多个）</span>
                  <button type="button" className="wf-ai-attach__add" onClick={addAttachment}>
                    <Plus size={12} /> 添加
                  </button>
                </div>
                {attachments.length === 0 ? (
                  <div className="wf-ai-attach__empty">可直接填写本地路径 / URL，或通过右侧按钮插入上游文件变量</div>
                ) : null}
                {attachments.map((a, i) => (
                  <div className="wf-ai-row wf-ai-row--attach" key={i}>
                    <div className="wf-ai-row__name">
                      <input
                        className="wf-input wf-input--sm"
                        value={str(a.name)}
                        placeholder="变量名"
                        spellCheck={false}
                        onChange={(e) => patchAttachment(i, { name: e.target.value })}
                      />
                    </div>
                    <div className="wf-ai-row__type">
                      <TypeSelect
                        compact
                        scope="file"
                        value={str(a.type, "file")}
                        onChange={(t) => patchAttachment(i, { type: t })}
                      />
                    </div>
                    <div className="wf-ai-row__value wf-ai-row__value--attach">
                      <ValueInput
                        value={str(a.value)}
                        onChange={(v) => patchAttachment(i, { value: v })}
                        placeholder="路径 / URL / ${节点.字段}"
                      />
                      <button
                        type="button"
                        className="wf-ai-attach__del"
                        title="删除附件"
                        onClick={() => removeAttachment(i)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : null}
          {isImage ? (
            <>
              <AiRow name="prompt" {...inTypeProps("prompt", "string")} required>
                <AiTextArea value={str(data.prompt)} onChange={(v) => onChange({ prompt: v })} placeholder="描述要生成的图片" rows={3} />
              </AiRow>
              <AiRow name="size" {...inTypeProps("size", "enum")}>
                <select className="wf-input wf-input--sm" value={str(data.size, "1024x1024")} onChange={(e) => onChange({ size: e.target.value })}>
                  <option value="1024x1024">1024 × 1024</option>
                  <option value="1024x1792">1024 × 1792</option>
                  <option value="1792x1024">1792 × 1024</option>
                </select>
              </AiRow>
              <AiRow name="n" {...inTypeProps("n", "integer")}>
                <input className="wf-input wf-input--sm" type="number" min={1} max={10} step={1} value={num(data.n, 1)} onChange={(e) => onChange({ n: Number(e.target.value) })} />
              </AiRow>
            </>
          ) : null}
          {isVideo ? (
            <>
              <AiRow name="prompt" {...inTypeProps("prompt", "string")} required>
                <AiTextArea value={str(data.prompt)} onChange={(v) => onChange({ prompt: v })} placeholder="描述要生成的视频" rows={3} />
              </AiRow>
              <AiRow name="size" {...inTypeProps("size", "enum")}>
                <select className="wf-input wf-input--sm" value={str(data.size, "1280x720")} onChange={(e) => onChange({ size: e.target.value })}>
                  <option value="1280x720">1280 × 720</option>
                  <option value="720x1280">720 × 1280</option>
                </select>
              </AiRow>
              <AiRow name="seconds" {...inTypeProps("seconds", "integer")}>
                <input className="wf-input wf-input--sm" type="number" min={1} max={60} step={1} value={num(data.seconds, 4)} onChange={(e) => onChange({ seconds: Number(e.target.value) })} />
              </AiRow>
            </>
          ) : null}
          {isAudio ? (
            <>
              <AiRow name="text" {...inTypeProps("text", "string")} required>
                <AiTextArea value={str(data.text)} onChange={(v) => onChange({ text: v })} placeholder="要合成语音的文本" rows={3} />
              </AiRow>
              <AiRow name="voice" {...inTypeProps("voice", "enum")}>
                <select className="wf-input wf-input--sm" value={str(data.voice, "alloy")} onChange={(e) => onChange({ voice: e.target.value })}>
                  {["alloy", "echo", "fable", "onyx", "nova", "shimmer"].map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </AiRow>
              <AiRow name="format" {...inTypeProps("format", "enum")}>
                <select className="wf-input wf-input--sm" value={str(data.format, "mp3")} onChange={(e) => onChange({ format: e.target.value })}>
                  {["mp3", "opus", "aac", "flac", "wav"].map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </AiRow>
            </>
          ) : null}
          {isLLM ? null : connRows}
          <AiRow name="timeout" {...inTypeProps("timeout", "number")}>
            <input className="wf-input wf-input--sm" type="number" min={1} step={10} value={num(data.timeout, isVideo ? 600 : isLLM ? 120 : 180)} onChange={(e) => onChange({ timeout: Number(e.target.value) })} />
          </AiRow>
        </div>
      </section>
      <section className="wf-ai-section">
        <div className="wf-ai-section__head">输出</div>
        <div className="wf-ai-outputs">
          {outputs.map((o) => (
            <div className="wf-ai-output" key={o.name}>
              <span className="wf-ai-output__name">{o.name}</span>
              <TypeSelect
                compact
                value={outType(o.name, o.type)}
                onChange={(t) => setOutType(o.name, t)}
              />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

/** 变量值输入（支持插入上游变量） */
function ValueInput({ value, placeholder, onChange, showVars = true }: {
  value: string;
  placeholder?: string;
  onChange: (v: string) => void;
  /** 子 Agent 等全局配置没有上游变量上下文，可关闭变量选择入口 */
  showVars?: boolean;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  return (
    <div className="wf-varrow__val">
      <input
        ref={ref}
        className="wf-input wf-input--sm"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      {showVars ? <VarMenu onPick={(t) => insertAtCursor(ref.current, t, value, onChange)} /> : null}
    </div>
  );
}

/** ============ 结束节点：返回变量 / 返回文本 ============ */
function EndForm({ data, onChange }: {
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const mode = str(data.return_mode, "vars") === "text" ? "text" : "vars";
  const list = (Array.isArray(data.return_items) ? data.return_items : []) as Record<string, unknown>[];
  const setRow = (i: number, patch: Record<string, unknown>) => {
    onChange({ return_items: list.map((v, xi) => (xi === i ? { ...v, ...patch } : v)) });
  };
  const addRow = () => {
    onChange({ return_items: [...list, { name: "output", type: "string", value: "" }] });
  };
  const delRow = (i: number) => {
    onChange({ return_items: list.filter((_, xi) => xi !== i) });
  };

  return (
    <>
      <div className="wf-seg">
        <button
          className={mode === "vars" ? "is-active" : ""}
          onClick={() => onChange({ return_mode: "vars" })}
        >
          返回变量
        </button>
        <button
          className={mode === "text" ? "is-active" : ""}
          onClick={() => onChange({ return_mode: "text" })}
        >
          返回文本
        </button>
      </div>
      {mode === "vars" ? (
        <>
          <div className="wf-formhead">
            <span className="wf-formhead__title">输出变量</span>
            <button className="wf-mini" onClick={addRow}><Plus size={12} /> 添加</button>
          </div>
          {list.length === 0 ? (
            <div className="wf-props__empty">暂无输出变量。变量值可引用上游节点输出。</div>
          ) : (
            <div className="wf-varlist wf-varlist--pairs">
              <div className="wf-varlist__headers">
                <span>变量名</span>
                <span>变量类型</span>
                <span>变量值</span>
              </div>
              {list.map((it, i) => (
                <div className="wf-varrow wf-varrow--map" key={i}>
                  <input
                    className="wf-input wf-input--sm"
                    value={str(it.name)}
                    placeholder="变量名"
                    spellCheck={false}
                    onChange={(e) => setRow(i, { name: e.target.value })}
                  />
                  <TypeSelect
                    compact
                    value={str(it.type, "string")}
                    onChange={(t) => setRow(i, { type: t })}
                  />
                  <ValueInput
                    value={str(it.value)}
                    placeholder={"${节点id.字段} 或文本"}
                    onChange={(v) => setRow(i, { value: v })}
                  />
                  <button className="wf-varrow__del" title="删除" onClick={() => delRow(i)}>
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="wf-props__hint">运行结束后，这些变量即工作流的返回结果。</div>
        </>
      ) : (
        <AreaField
          label="返回文本"
          value={str(data.return_text)}
          onChange={(v) => onChange({ return_text: v })}
          placeholder={"支持 ${节点id.字段} 变量，例如：共 ${n2.value} 条结果"}
          rows={5}
        />
      )}
    </>
  );
}

/** 容器节点（循环 / 批处理 / 异步任务）的子画布入口 */
function SubflowField({ data, onEdit, hint }: {
  data: Record<string, unknown>;
  onEdit: () => void;
  hint: string;
}) {
  const body = data.body as { nodes?: unknown[] } | undefined;
  const count = Array.isArray(body?.nodes) ? body.nodes.length : 0;
  return (
    <div className="wf-field">
      <span className="wf-field__label">子画布</span>
      <div className="wf-subflow-entry">
        <span>{count} 个节点</span>
        <button className="wf-btn" onClick={onEdit}>
          <GitBranch size={13} /> 编辑子画布
        </button>
      </div>
      <div className="wf-field__hint">{hint}</div>
    </div>
  );
}

/** 变量聚合：多个变量名 → 值，合并成一个对象输出 */
function AggregateForm({ data, onChange }: {
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const list = (Array.isArray(data.items) ? data.items : []) as Record<string, unknown>[];
  const setRow = (i: number, patch: Record<string, unknown>) => {
    onChange({ items: list.map((v, xi) => (xi === i ? { ...v, ...patch } : v)) });
  };
  const addRow = () => onChange({ items: [...list, { name: `Group${list.length + 1}`, type: "string", value: "" }] });
  const delRow = (i: number) => onChange({ items: list.filter((_, xi) => xi !== i) });
  return (
    <>
      <div className="wf-formhead">
        <span className="wf-formhead__title">聚合变量</span>
        <button className="wf-mini" onClick={addRow}><Plus size={12} /> 添加</button>
      </div>
      {list.length === 0 ? (
        <div className="wf-props__empty">暂无聚合变量。</div>
      ) : (
        <div className="wf-varlist wf-varlist--pairs">
          <div className="wf-varlist__headers">
            <span>变量名</span>
            <span>变量类型</span>
            <span>变量值</span>
          </div>
          {list.map((it, i) => (
            <div className="wf-varrow wf-varrow--map" key={i}>
              <input
                className="wf-input wf-input--sm"
                value={str(it.name)}
                placeholder="变量名"
                spellCheck={false}
                onChange={(e) => setRow(i, { name: e.target.value })}
              />
              <TypeSelect
                compact
                value={str(it.type, "string")}
                onChange={(t) => setRow(i, { type: t })}
              />
              <ValueInput
                value={str(it.value)}
                placeholder={"${节点id.字段} 或文本"}
                onChange={(v) => setRow(i, { value: v })}
              />
              <button className="wf-varrow__del" title="删除" onClick={() => delRow(i)}>
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="wf-props__hint">聚合结果会合并成一个对象，供下游以 {"${聚合节点id.变量名}"} 引用。</div>
    </>
  );
}

/** ============ 节点详情：输入 / 输出变量一览（对齐 coze 输出结构） ============ */
function NodeIOSummary({ type, data }: { type: string; data: Record<string, unknown> }) {
  const inputs = nodeInputFields(type, data);
  const outputs = nodeOutputFields(type, data);
  const [openIn, setOpenIn] = useState(true);
  const [openOut, setOpenOut] = useState(true);
  // 代码节点：用户声明的输出变量打「自定义」标，区别于内置的 stdout/stderr/exit_code
  const custom = new Set<string>();
  if (type === "code" && Array.isArray(data.output_vars)) {
    for (const row of data.output_vars) {
      if (row && typeof row === "object") {
        const name = String((row as Record<string, unknown>).name ?? "").trim();
        if (name) custom.add(name);
      }
    }
  }
  return (
    <div className="wf-iosummary">
      <div className="wf-iosummary__head">输入 / 输出变量</div>
      <div className="wf-iosummary__block">
        <button
          type="button"
          className="wf-iosummary__label"
          aria-expanded={openIn}
          onClick={() => setOpenIn((v) => !v)}
        >
          {openIn ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>输入</span>
          <span className="wf-iosummary__count">{inputs.length}</span>
        </button>
        {openIn ? (
          inputs.length ? (
            <div className="wf-iosummary__list">
              {inputs.map((f) => {
                const t = inputFieldType(type, f, data);
                return (
                  <div className="wf-iosummary__item" key={f}>
                    <span className="wf-iosummary__name" title={f}>{f}</span>
                    {t ? <span className="wf-iosummary__type">{varTypeMeta(t).label}</span> : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="wf-iosummary__empty">（无输入变量）</div>
          )
        ) : null}
      </div>
      <div className="wf-iosummary__block">
        <button
          type="button"
          className="wf-iosummary__label"
          aria-expanded={openOut}
          onClick={() => setOpenOut((v) => !v)}
        >
          {openOut ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>输出</span>
          <span className="wf-iosummary__count">{outputs.length}</span>
        </button>
        {openOut ? (
          outputs.length ? (
            <div className="wf-iosummary__list">
              {outputs.map((f) => (
                <div className="wf-iosummary__item" key={f}>
                  <span className="wf-iosummary__name" title={f}>{f}</span>
                  <span className="wf-iosummary__type">{varTypeMeta(outputFieldType(type, f, data)).label}</span>
                  {custom.has(f) ? <span className="wf-iosummary__tag">自定义</span> : null}
                </div>
              ))}
            </div>
          ) : (
            <div className="wf-iosummary__empty">（无输出变量）</div>
          )
        ) : null}
      </div>
    </div>
  );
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

/** 变量配置模态框：全局与局部作用域共用，保存前做整表校验 */
function WorkflowVarModal({ scope, variables, onSave, onClose }: {
  scope: "global" | "local";
  variables: WorkflowVariable[];
  onSave: (next: WorkflowVariable[]) => Promise<boolean>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<WorkflowVariable[]>(() => {
    const copy = variables.map((v) => ({
      name: v.name,
      type: v.type || "string",
      value: v.value,
      description: v.description ?? "",
    }));
    // 没有变量时保留一行可编辑空行，方便直接录入
    return copy.length > 0 ? copy : [{ name: "", type: "string", value: "", description: "" }];
  });
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const scopeLabel = scope === "global" ? "全局变量" : "局部变量";

  function patchRow(index: number, patch: Partial<WorkflowVariable>) {
    setDraft((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  async function save() {
    const errs = validateVariables(draft);
    if (errs.length > 0) {
      setErrors(errs);
      return;
    }
    setErrors([]);
    setSaving(true);
    const ok = await onSave(draft.map((v) => ({
      name: v.name,
      type: v.type,
      value: v.value,
      description: v.description ?? "",
    })));
    setSaving(false);
    if (!ok) {
      // 全局保存失败：复用 store 中记录的后端错误，保持模态框打开
      setErrors([useGlobalVarStore.getState().error || "保存失败，请稍后重试"]);
      return;
    }
    onClose();
  }

  return (
    <div
      className="wf-varmodal-mask"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="wf-varmodal" role="dialog" aria-modal="true">
        <div className="wf-varmodal__head">
          <Settings size={15} />
          <strong>{scopeLabel}</strong>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-varmodal__body">
          <div className="wf-varmodal__hint">
            {scope === "global"
              ? "全局变量对所有工作流生效，保存在 config/global_variables.json。"
              : "局部变量仅当前工作流可用，随工作流一起保存。"}
            引用方式：{"${" + scope + ".变量名}"}；object / array 类型需填写合法 JSON。
          </div>
          <div className="wf-varmodal__table">
            <div className="wf-varmodal__row wf-varmodal__row--head">
              <span>变量名</span>
              <span>类型</span>
              <span>值</span>
              <span>描述</span>
              <span />
            </div>
            {draft.map((row, i) => {
              const type = String(row.type || "string");
              const json = type === "object" || type.startsWith("array");
              return (
                <div className="wf-varmodal__row" key={i}>
                  <input
                    className="wf-input wf-input--sm"
                    value={row.name}
                    placeholder="变量名"
                    spellCheck={false}
                    onChange={(e) => patchRow(i, { name: e.target.value })}
                  />
                  <TypeSelect compact value={type} onChange={(t) => patchRow(i, { type: t })} />
                  {json ? (
                    <textarea
                      className="wf-input wf-input--sm wf-varmodal__json"
                      value={row.value}
                      placeholder='JSON 文本，如 {"k": 1} 或 [1, 2]'
                      spellCheck={false}
                      onChange={(e) => patchRow(i, { value: e.target.value })}
                    />
                  ) : (
                    <input
                      className="wf-input wf-input--sm"
                      value={row.value}
                      placeholder="变量值"
                      spellCheck={false}
                      onChange={(e) => patchRow(i, { value: e.target.value })}
                    />
                  )}
                  <input
                    className="wf-input wf-input--sm"
                    value={row.description ?? ""}
                    placeholder="可选"
                    spellCheck={false}
                    onChange={(e) => patchRow(i, { description: e.target.value })}
                  />
                  <button
                    type="button"
                    className="wf-varmodal__del"
                    title="删除该变量"
                    onClick={() => setDraft((rows) => rows.filter((_, ri) => ri !== i))}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className="wf-btn wf-varmodal__add"
            onClick={() => setDraft((rows) => [
              ...rows, { name: "", type: "string", value: "", description: "" },
            ])}
          >
            <Plus size={13} /> 添加变量
          </button>
          {errors.length > 0 ? (
            <div className="wf-varmodal__errors">
              <ul>
                {errors.map((err, i) => <li key={i}>{err}</li>)}
              </ul>
            </div>
          ) : null}
        </div>
        <div className="wf-varmodal__foot">
          <button className="wf-btn" onClick={onClose}>取消</button>
          <button className="wf-btn primary" disabled={saving} onClick={() => { void save(); }}>
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 变量选择菜单正文：全局变量 / 局部变量 → 分隔线 → 上游节点变量（两级结构） */
function VarPickerBody({ groups, onPick, onClose, menuRef }: {
  groups: VarGroup[];
  onPick: (token: string) => void;
  onClose: () => void;
  /** 菜单容器 ref（fixed 定位）：二级层对齐悬停行时用它换算纵向偏移 */
  menuRef?: { current: HTMLElement | null };
}) {
  const scopeCtx = useContext(ScopeVarsContext);
  const [active, setActive] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  const flyRef = useRef<HTMLDivElement | null>(null);
  /** 二级层顶边相对菜单容器的偏移：默认 0（容器顶），悬停/展开时对齐到该行 */
  const [flyTop, setFlyTop] = useState(0);
  const activeScope: "global" | "local" | null =
    active === "scope:global" ? "global" : active === "scope:local" ? "local" : null;
  const activeGroup = groups.find((g) => g.id === active);
  const scopeVars = activeScope === "global"
    ? scopeCtx.globals
    : activeScope === "local"
      ? scopeCtx.locals
      : [];
  const scopeLabel = activeScope === "global" ? "全局变量" : "局部变量";

  /** 把二级层顶边对齐到指定行：按行相对菜单容器的视觉偏移计算，视口顶 8px / 底 8px 夹紧 */
  const alignFlyTo = (row: HTMLElement) => {
    const c = menuRef?.current;
    if (!c) return;
    const cr = c.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const fh = flyRef.current?.offsetHeight ?? 0;
    const top = rr.top - cr.top;
    const minT = 8 - cr.top; // 顶边不低于视口 8px
    const maxT = fh ? window.innerHeight - fh - 8 - cr.top : top; // 底边不超视口 8px
    setFlyTop(Math.max(minT, Math.min(top, maxT)));
  };

  // 展开内容变化后按新高度重新夹紧（仍对齐当前悬停/激活行）
  useLayoutEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(".wf-gemenu__row.is-active");
    if (el) alignFlyTo(el);
  }, [active, menuRef]); // eslint-disable-line react-hooks/exhaustive-deps

  const scopeRow = (scope: "global" | "local", label: string) => (
    <div
      className={"wf-gemenu__row" + (active === `scope:${scope}` ? " is-active" : "")}
      onMouseEnter={(e) => { setActive(`scope:${scope}`); alignFlyTo(e.currentTarget); }}
      onClick={() => setActive(`scope:${scope}`)}
    >
      <span className="wf-gemenu__dot" />
      <span className="wf-gemenu__label">{label}</span>
      <ChevronRight size={12} className="wf-gemenu__chev" />
    </div>
  );

  return (
    <>
      <div className="wf-gemenu__title">选择变量</div>
      <div
        ref={listRef}
        className="wf-gemenu__list"
        onScroll={() => {
          // 列表滚动后行位置变化：把二级层重新对齐到当前激活行
          const el = listRef.current?.querySelector<HTMLElement>(".wf-gemenu__row.is-active");
          if (el) alignFlyTo(el);
        }}
      >
        {scopeRow("global", "全局变量")}
        {scopeRow("local", "局部变量")}
        <div className="wf-gemenu__sep" />
        <div className="wf-gemenu__subhead">上游节点变量</div>
        {groups.length === 0 ? (
          <div className="wf-gemenu__empty">当前节点没有可引用的上游输出</div>
        ) : null}
        {groups.map((g) => (
          <div
            key={g.id}
            className={"wf-gemenu__row" + (active === g.id ? " is-active" : "")}
            onMouseEnter={(e) => { setActive(g.id); alignFlyTo(e.currentTarget); }}
            onClick={() => setActive(g.id)}
          >
            <span className="wf-gemenu__dot" />
            <span className="wf-gemenu__label">{g.label}</span>
            <ChevronRight size={12} className="wf-gemenu__chev" />
          </div>
        ))}
      </div>
      {activeScope ? (
        <div className="wf-gemenu__flyout" ref={flyRef} style={{ top: flyTop }}>
          <div className="wf-gemenu__flyhead">{scopeLabel}</div>
          <button
            type="button"
            className="wf-gemenu__field wf-gemenu__config"
            onClick={() => { scopeCtx.onConfigure(activeScope); onClose(); }}
          >
            <Settings size={12} />
            <span className="wf-gemenu__fname">配置变量</span>
          </button>
          <div className="wf-gemenu__sep" />
          {scopeVars.length === 0 ? (
            <div className="wf-gemenu__empty">尚未配置{scopeLabel}</div>
          ) : scopeVars.map((v) => (
            <button
              key={v.name}
              type="button"
              className="wf-gemenu__field"
              title={variableToken(activeScope, v.name)}
              onClick={() => { onPick(variableToken(activeScope, v.name)); onClose(); }}
            >
              <span className="wf-gemenu__fname">{v.name}</span>
              <span className="wf-gemenu__ftype">{varTypeMeta(v.type || "string").label}</span>
            </button>
          ))}
        </div>
      ) : activeGroup ? (
        <div className="wf-gemenu__flyout" ref={flyRef} style={{ top: flyTop }}>
          <div className="wf-gemenu__flyhead">{activeGroup.label}</div>
          {activeGroup.fields.length === 0 ? (
            <div className="wf-gemenu__empty">该节点暂无输出变量</div>
          ) : activeGroup.fields.map((f) => (
            <VarFieldRow key={f.token || f.label} field={f} depth={0} onPick={onPick} />
          ))}
        </div>
      ) : null}
    </>
  );
}

/** 变量树的一行：对象/数组可展开，叶子节点点击插入 ${节点id.路径} */
function VarFieldRow({ field, depth, onPick }: {
  field: VarField;
  depth: number;
  onPick: (token: string) => void;
}) {
  const hasChildren = (field.children?.length ?? 0) > 0;
  // 数组默认收起（可能很长），对象默认展开一层
  const [open, setOpen] = useState(depth === 0 && !String(field.type || "").startsWith("array"));
  if (field.disabled) {
    return (
      <div className="wf-gemenu__field is-disabled" style={{ paddingLeft: 8 + depth * 14 }}>
        <span className="wf-gemenu__caret wf-gemenu__caret--empty" />
        <span className="wf-gemenu__fname">{field.label}</span>
      </div>
    );
  }
  return (
    <>
      <div
        className="wf-gemenu__field"
        style={{ paddingLeft: 8 + depth * 14 }}
        title={hasChildren ? `${field.token}\n点击插入整段变量` : field.token}
        role="button"
        tabIndex={0}
        onClick={() => onPick(field.token)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onPick(field.token); }}
      >
        {hasChildren ? (
          <button
            type="button"
            className="wf-gemenu__caret"
            aria-label={open ? "收起" : "展开"}
            onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
          >
            <ChevronRight size={10} className={open ? "is-open" : ""} />
          </button>
        ) : (
          <span className="wf-gemenu__caret wf-gemenu__caret--empty" />
        )}
        <span className="wf-gemenu__fname">{field.label}</span>
        <span className="wf-gemenu__ftype">{varTypeMeta(field.type || "string").label}</span>
      </div>
      {hasChildren && open
        ? field.children!.map((c, i) => (
          <VarFieldRow key={c.token || `${c.label}-${i}`} field={c} depth={depth + 1} onPick={onPick} />
        ))
        : null}
    </>
  );
}

/** 变量插入按钮：列出上游节点输出，点击插入 ${节点id.字段} */
function VarMenu({ onPick }: { onPick: (token: string) => void }) {
  const groups = useContext(VarContext);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  useDismiss(wrapRef, () => setOpen(false), menuRef);
  const pos = useAnchorFollow(open, btnRef, (r) => {
    const width = 284;
    return {
      // 左侧预留二级展开层宽度（248 + 8 间隙），避免按钮贴近左边缘时二级层被裁
      left: Math.max(256, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: Math.min(r.bottom + 4, window.innerHeight - 312),
    };
  });

  const menu = (
    <div ref={menuRef} className="wf-varmenu" style={{ left: pos.left, top: pos.top }} role="menu">
      <VarPickerBody groups={groups} onPick={(t) => { onPick(t); setOpen(false); }} onClose={() => setOpen(false)} menuRef={menuRef} />
    </div>
  );

  return (
    <div className="wf-varwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={"wf-var-btn" + (open ? " is-active" : "")}
        title="从已注册变量中选择"
        onClick={() => setOpen((v) => !v)}
      >
        <Braces size={12} />
        <ChevronDown size={11} className={`wf-var-btn__chev${open ? " is-open" : ""}`} />
      </button>
      {open ? createPortal(menu, document.body) : null}
    </div>
  );
}

/**
 * 输入值的变量引用入口（对齐 coze）：输入框右侧齿轮，
 * 菜单列上游节点，鼠标悬停/点击节点后展开其输出变量，点击即插入 ${节点id.字段}。
 */
function VarGearMenu({ onPick }: { onPick: (token: string) => void }) {
  const groups = useContext(VarContext);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);
  const pos = useAnchorFollow(open, btnRef, (r) => {
    const W = 212;
    return {
      // 左侧预留展开层宽度（节点 → 参数），避免飞出视口
      left: Math.max(252, Math.min(r.right - W, window.innerWidth - W - 8)),
      top: Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 260)),
    };
  });

  const menu = (
    <div ref={menuRef} className="wf-gemenu" style={{ left: pos.left, top: pos.top }} role="menu">
      <VarPickerBody groups={groups} onPick={(t) => { onPick(t); setOpen(false); }} onClose={() => setOpen(false)} menuRef={menuRef} />
    </div>
  );

  return (
    <div className="wf-varwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={"wf-gear-btn" + (open ? " is-active" : "")}
        title="引用上游节点输出变量"
        onClick={() => setOpen((v) => !v)}
      >
        <Settings size={12} />
      </button>
      {open ? createPortal(menu, document.body) : null}
    </div>
  );
}

/** 代码节点「输入」值输入框：右侧带齿轮变量引用入口 */
function CodeInputValue({ value, onChange }: {
  value: string;
  onChange: (v: string) => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  return (
    <div className="wf-varrow__val">
      <input
        ref={ref}
        className="wf-input wf-input--sm"
        value={value}
        placeholder="输入或引用参数值"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      <VarGearMenu onPick={(t) => insertAtCursor(ref.current, t, value, onChange)} />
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
  return (
    <Field
      label={label}
      hint={hint}
      action={<VarMenu onPick={(t) => insertAtCursor(ref.current, t, value, onChange)} />}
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
  return (
    <Field
      label={label}
      action={<VarMenu onPick={(t) => insertAtCursor(ref.current, t, value, onChange)} />}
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

/* ===== Coze 风格类型选择器 & 类型徽标 ===== */

const VAR_TYPES: { value: string; label: string; icon: string; color: string; group: string; sub?: boolean }[] = [
  { value: "string",  label: "String",  icon: "str.",  color: "#4080ff", group: "基础类型" },
  { value: "integer", label: "Integer", icon: "int.",  color: "#36b37e", group: "基础类型" },
  { value: "number",  label: "Number",  icon: "num.",  color: "#ff7d00", group: "基础类型" },
  { value: "boolean", label: "Boolean", icon: "bool.", color: "#f04438", group: "基础类型" },
  { value: "time",    label: "Time",    icon: "time.", color: "#7c5cff", group: "基础类型" },
  { value: "object",  label: "Object",  icon: "{ }",   color: "#f5a623", group: "基础类型" },

  { value: "file",           label: "File",     icon: "file.", color: "#6b778c", group: "文件类型" },
  { value: "file:image",     label: "Image",    icon: "img.",  color: "#4080ff", group: "文件类型", sub: true },
  { value: "file:video",     label: "Video",    icon: "vid.",  color: "#7c5cff", group: "文件类型", sub: true },
  { value: "file:audio",     label: "Audio",    icon: "aud.",  color: "#36b37e", group: "文件类型", sub: true },
  { value: "file:document",  label: "Document", icon: "doc.",  color: "#ff7d00", group: "文件类型", sub: true },
  { value: "file:pdf",       label: "PDF",      icon: "pdf.",  color: "#f04438", group: "文件类型", sub: true },
  { value: "file:txt",       label: "TXT",      icon: "txt.",  color: "#6b778c", group: "文件类型", sub: true },
  { value: "file:excel",     label: "Excel",    icon: "xls.",  color: "#36b37e", group: "文件类型", sub: true },
  { value: "file:ppt",       label: "PPT",      icon: "ppt.",  color: "#ff7d00", group: "文件类型", sub: true },
  { value: "file:csv",       label: "CSV",      icon: "csv.",  color: "#6b778c", group: "文件类型", sub: true },
  { value: "file:json",      label: "JSON",     icon: "json.", color: "#f5a623", group: "文件类型", sub: true },

  { value: "array",                 label: "Array",           icon: "[..]", color: "#7c5cff", group: "数组类型" },
  { value: "array<string>",         label: "Array<String>",   icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<integer>",        label: "Array<Integer>",  icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<number>",         label: "Array<Number>",   icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<boolean>",        label: "Array<Boolean>",  icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<time>",           label: "Array<Time>",     icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<object>",         label: "Array<Object>",   icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file>",           label: "Array<File>",     icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:image>",     label: "Array<Image>",    icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:video>",     label: "Array<Video>",    icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:audio>",     label: "Array<Audio>",    icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:document>",  label: "Array<Document>", icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:pdf>",       label: "Array<PDF>",      icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
];
const VAR_TYPE_GROUPS = ["基础类型", "文件类型", "数组类型"];
const VAR_TYPE_ALIAS: Record<string, string> = {
  str: "string", text: "string",
  int: "integer",
  num: "number", float: "number",
  bool: "boolean",
};

function normalizeVarType(value: string | undefined): string {
  const raw = String(value || "string").trim();
  if (VAR_TYPE_ALIAS[raw]) return VAR_TYPE_ALIAS[raw];
  if (raw.startsWith("array<") && raw.endsWith(">")) {
    return `array<${normalizeVarType(raw.slice(6, -1))}>`;
  }
  if (raw.startsWith("file:")) return `file:${raw.slice(5).toLowerCase()}`;
  return raw || "string";
}

interface VarTypeMeta {
  value: string;
  label: string;
  icon: string;
  color: string;
  group?: string;
  sub?: boolean;
}

function varTypeMeta(value: string): VarTypeMeta {
  const normalized = normalizeVarType(value);
  const direct = VAR_TYPES.find(t => t.value === normalized);
  if (direct) return direct;
  if (normalized === "enum") return { value: "enum", label: "Enum", icon: "enum.", color: "#6b778c" };
  if (normalized.startsWith("array<") && normalized.endsWith(">")) {
    const inner: VarTypeMeta = varTypeMeta(normalized.slice(6, -1));
    return { value: normalized, label: `Array<${inner.label}>`, icon: "[..]", color: "#7c5cff" };
  }
  if (normalized.startsWith("file:")) {
    const sub = normalized.slice(5);
    return { value: normalized, label: sub.charAt(0).toUpperCase() + sub.slice(1), icon: "file.", color: "#6b778c" };
  }
  return { value: normalized, label: normalized, icon: "?", color: "#6b778c" };
}

const PRIMARY_TYPES = VAR_TYPES.filter(t => t.group === "基础类型");
const FILE_TYPES = VAR_TYPES.filter(t => t.value === "file" || t.value.startsWith("file:"));
const ARRAY_TYPES = VAR_TYPES.filter(t => t.value === "array" || t.value.startsWith("array<"));

/** Coze 风格：一级列表 + 悬停展开二级列表（File / Array），支持搜索 */
function TypeSelect({ value, onChange, compact = false, scope = "all" }: {
  value: string;
  onChange: (v: string) => void;
  compact?: boolean;
  /** file：仅列出文件类型（附件选择用） */
  scope?: "all" | "file";
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const [submenu, setSubmenu] = useState<"array" | "file" | null>(null);
  const [subPos, setSubPos] = useState({ left: 0, top: 0 });
  const ref = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const subPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handler = (e: globalThis.MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      if (subPanelRef.current?.contains(target)) return;
      setOpen(false);
      setSubmenu(null);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  useEffect(() => {
    if (!open) { setQuery(""); setSubmenu(null); }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      if (!btnRef.current) return;
      const r = btnRef.current.getBoundingClientRect();
      const width = 200;
      const height = 340;
      setPos({
        left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
        top: r.bottom + 4 + height > window.innerHeight
          ? Math.max(8, r.top - height - 4)
          : r.bottom + 4,
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  const current = varTypeMeta(value);
  const selected = normalizeVarType(value);
  const q = query.trim().toLowerCase();
  const filtered = (scope === "file" ? FILE_TYPES : VAR_TYPES).filter((t) =>
    !q || t.label.toLowerCase().includes(q) || t.value.toLowerCase().includes(q) || t.group.includes(q),
  );

  const select = (v: string) => {
    onChange(v);
    setOpen(false);
    setSubmenu(null);
  };

  const openSub = (kind: "array" | "file", el: HTMLElement) => {
    const itemRect = el.getBoundingClientRect();
    const panelRect = panelRef.current?.getBoundingClientRect() ?? itemRect;
    const subWidth = 230;
    const rows = kind === "array" ? ARRAY_TYPES.length : FILE_TYPES.length;
    const subHeight = rows * 27 + 44;
    const gap = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 优先在主面板右侧展开；右侧空间不足则翻转到左侧，并与主面板保持间距
    let left = panelRect.right + gap;
    if (left + subWidth > vw - 8) left = panelRect.left - subWidth - gap;
    left = Math.max(8, Math.min(left, vw - subWidth - 8));
    const top = Math.max(8, Math.min(itemRect.top - 6, vh - subHeight - 8));
    setSubmenu(kind);
    setSubPos({ left, top });
  };

  const item = (t: (typeof VAR_TYPES)[number], keepSub = false) => (
    <button
      key={t.value}
      type="button"
      className={`wf-type-select__item${t.sub ? " wf-type-select__item--sub" : ""}${t.value === selected ? " is-selected" : ""}`}
      onMouseEnter={keepSub ? undefined : () => setSubmenu(null)}
      onClick={() => select(t.value)}
    >
      <span className="wf-type-select__check">
        {t.value === selected ? <Check size={13} /> : null}
      </span>
      <span className="wf-type-select__item-icon" style={{ color: t.color }}>{t.icon}</span>
      <span>{t.label}</span>
    </button>
  );

  const parent = (kind: "array" | "file", label: string, icon: string, color: string) => {
    const active = kind === "array" ? selected.startsWith("array") : selected.startsWith("file");
    return (
      <button
        type="button"
        className={`wf-type-select__item wf-type-select__item--parent${active ? " is-selected" : ""}`}
        onMouseEnter={(e) => openSub(kind, e.currentTarget)}
        onClick={(e) => openSub(kind, e.currentTarget)}
      >
        <span className="wf-type-select__check">
          {active ? <Check size={13} /> : null}
        </span>
        <span className="wf-type-select__item-icon" style={{ color }}>{icon}</span>
        <span>{label}</span>
        <ChevronRight size={13} className="wf-type-select__arrow" />
      </button>
    );
  };

  const coreList = scope === "file" ? (
    <>
      <div className="wf-type-select__grouphead">文件类型</div>
      {FILE_TYPES.map((t) => item(t))}
    </>
  ) : (
    <>
      <div className="wf-type-select__grouphead">基础类型</div>
      {PRIMARY_TYPES.map((t) => item(t))}
      <div className="wf-type-select__grouphead">复杂类型</div>
      {parent("array", "Array", "[..]", "#7c5cff")}
      {parent("file", "File", "file.", "#6b778c")}
    </>
  );

  const searchList = VAR_TYPE_GROUPS.map((group) => {
    const items = filtered.filter((t) => t.group === group);
    if (!items.length) return null;
    return (
      <div className="wf-type-select__group" key={group}>
        <div className="wf-type-select__grouphead">{group}</div>
        {items.map((t) => item(t))}
      </div>
    );
  });

  return (
    <div className={`wf-type-select${compact ? " wf-type-select--compact" : ""}`} ref={ref}>
      <button
        ref={btnRef}
        type="button"
        className="wf-type-select__trigger"
        onClick={() => { setOpen((v) => !v); setSubmenu(null); }}
      >
        <span className="wf-type-select__icon" style={{ color: current.color }}>{current.icon}</span>
        <span className="wf-type-select__label" title={current.label}>{current.label}</span>
        <ChevronDown size={11} className={`wf-type-select__chev${open ? " is-open" : ""}`} />
      </button>
      {open ? createPortal(
        <>
          <div
            ref={panelRef}
            className="wf-type-select__panel"
            style={{ position: "fixed", left: pos.left, top: pos.top, width: 200 }}
            onClick={(e) => e.stopPropagation()}
          >
            <input
              className="wf-type-select__search"
              value={query}
              placeholder="输入或选择数据类型"
              autoFocus
              onChange={(e) => { setQuery(e.target.value); setSubmenu(null); }}
            />
            <div className="wf-type-select__list">
              {q ? searchList : coreList}
              {q && !filtered.length ? <div className="wf-type-select__empty">未找到匹配类型</div> : null}
            </div>
          </div>
          {submenu && !q ? (
            <div
              ref={subPanelRef}
              className="wf-type-select__subpanel"
              style={{ position: "fixed", left: subPos.left, top: subPos.top, width: 230 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="wf-type-select__grouphead">
                {submenu === "array" ? "数组元素类型" : "文件类型"}
              </div>
              <div className="wf-type-select__list">
                {(submenu === "array" ? ARRAY_TYPES : FILE_TYPES).map((t) => item(t, true))}
              </div>
            </div>
          ) : null}
        </>,
        document.body,
      ) : null}
    </div>
  );
}

/**
 * 输出变量行（支持嵌套）：object / array 类型可展开，在其下方逐层展示内部字段
 * （对齐 coze：key2 Object 下方缩进展开 key21 String）。
 */
function OutputVarRow({ item, depth, onChange, onDelete }: {
  item: Record<string, unknown>;
  depth: number;
  onChange: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
}) {
  const type = normalizeVarType(str(item.type, "string"));
  const children = (Array.isArray(item.children) ? item.children : []) as Record<string, unknown>[];
  // 仅 Object 需要展开内部字段；Array 只描述元素集合，不再展开 item
  const expandable = type === "object";
  const [open, setOpen] = useState(true);
  const addChild = () => {
    setOpen(true);
    onChange({ children: [...children, { name: "", type: "string" }] });
  };
  return (
    <>
      <div className="wf-codesec__orow">
        <button
          type="button"
          className={"wf-codesec__chev" + (expandable ? "" : " is-placeholder")}
          title={expandable ? (open ? "收起内部字段" : "展开内部字段") : undefined}
          onClick={() => { if (expandable) setOpen((v) => !v); }}
        >
          {expandable ? <ChevronRight size={11} className={open ? "is-open" : ""} /> : null}
        </button>
        <input
          className="wf-input wf-input--sm wf-codesec__oname"
          value={str(item.name)}
          placeholder="变量名"
          spellCheck={false}
          onChange={(e) => onChange({ name: e.target.value })}
        />
        <TypeSelect compact value={type} onChange={(t) => onChange({ type: t })} />
        <button
          type="button"
          className={"wf-codesec__addchild" + (expandable ? "" : " is-placeholder")}
          title={expandable ? "添加内部字段" : undefined}
          onClick={() => { if (expandable) addChild(); }}
        >
          {expandable ? <Plus size={11} /> : null}
        </button>
        <button type="button" className="wf-codesec__del" title="删除" onClick={onDelete}>
          <Trash2 size={11} />
        </button>
      </div>
      {expandable ? (open ? (
        <div className="wf-codesec__children">
          {children.length === 0 ? (
            <div className="wf-props__empty">暂无内部字段</div>
          ) : children.map((c, i) => (
            <OutputVarRow
              key={i}
              item={c}
              depth={depth + 1}
              onChange={(patch) => onChange({
                children: children.map((x, xi) => (xi === i ? { ...x, ...patch } : x)),
              })}
              onDelete={() => onChange({ children: children.filter((_, xi) => xi !== i) })}
            />
          ))}
          <button type="button" className="wf-codesec__child-add" onClick={addChild}>
            <Plus size={11} /> 添加字段
          </button>
        </div>
      ) : null) : null}
    </>
  );
}

/** ============ 工作流调用节点 ============ */
function WorkflowForm({ data, onChange }: {
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const toast = useToast();
  const workflows = useWorkflowStore((s) => s.list);
  const loadWorkflows = useWorkflowStore((s) => s.loadList);
  const currentId = useWorkflowStore((s) => s.current?.id ?? "");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [missing, setMissing] = useState(false);
  const [loading, setLoading] = useState(false);
  const workflowId = str(data.workflow_id);
  /** 已从后端刷新的目标 id：避免 onChange 引起的重复拉取 */
  const loadedRef = useRef("");

  useEffect(() => {
    if (workflows.length === 0) void loadWorkflows();
  }, [workflows.length, loadWorkflows]);

  // 表单打开时若已有目标，拉取目标刷新输出预览与失效状态；输入值按名称保留
  useEffect(() => {
    if (!workflowId) return;
    if (loadedRef.current === workflowId) return;
    loadedRef.current = workflowId;
    let cancelled = false;
    setLoading(true);
    void sendCommand("workflow.get", { id: workflowId })
      .then((r) => {
        if (cancelled) return;
        const wf = r.workflow as Workflow;
        setMissing(false);
        // 仅在输入/输出确有变化时回写，避免单纯打开表单就把工作流标脏
        const nextInputs = mergeWorkflowInputs(workflowInputDefs(wf), data.inputs);
        const nextOutputs = workflowOutputTypes(wf);
        const changed = JSON.stringify(nextInputs) !== JSON.stringify(Array.isArray(data.inputs) ? data.inputs : [])
          || JSON.stringify(nextOutputs) !== JSON.stringify(data.output_types ?? {})
          || (!data.workflow_name && !!wf.name);
        if (changed) {
          onChange({
            workflow_name: wf.name || str(data.workflow_name),
            inputs: nextInputs,
            output_types: nextOutputs,
          });
        }
      })
      .catch(() => { if (!cancelled) setMissing(true); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // 仅在目标变化时拉取：data 取触发变化当次渲染的快照，避免 onChange 身份变化导致重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId]);

  const inputs = (Array.isArray(data.inputs) ? data.inputs : []) as Record<string, unknown>[];
  const outputTypes = (data.output_types && typeof data.output_types === "object"
    ? data.output_types
    : {}) as Record<string, unknown>;
  // 列表中已无该目标：目标被删除或重命名后提示重新选择
  const targetMissing = !!workflowId && (missing
    || (workflows.length > 0 && !workflows.some((w) => w.id === workflowId)));

  function setInputValue(index: number, value: string) {
    onChange({ inputs: inputs.map((row, i) => (i === index ? { ...row, value } : row)) });
  }

  async function selectTarget(target: WorkflowSummary) {
    setPickerOpen(false);
    try {
      const r = await sendCommand("workflow.get", { id: target.id });
      const wf = r.workflow as Workflow;
      loadedRef.current = wf.id || target.id;
      setMissing(false);
      onChange({
        workflow_id: wf.id || target.id,
        workflow_name: wf.name || target.name,
        inputs: mergeWorkflowInputs(workflowInputDefs(wf), data.inputs),
        output_types: workflowOutputTypes(wf),
      });
    } catch (e) {
      toast.err(`读取工作流失败：${errText(e)}`);
    }
  }

  return (
    <>
      {/* 目标工作流 */}
      <div className="wf-field">
        <span className="wf-field__label">目标工作流</span>
        <div className="wf-wftarget">
          <span className="wf-wftarget__name" title={str(data.workflow_name) || workflowId}>
            {str(data.workflow_name) || "请选择目标工作流"}
          </span>
          <button type="button" className="wf-btn wf-btn--sm" onClick={() => setPickerOpen(true)}>
            {workflowId ? "更换" : "选择"}
          </button>
        </div>
        {targetMissing ? (
          <div className="wf-wftarget__warn">
            目标工作流不存在或已被删除，请重新选择。
          </div>
        ) : null}
        {loading ? <div className="wf-field__hint">正在读取目标工作流…</div> : null}
      </div>

      {!workflowId ? (
        <div className="wf-props__empty">请选择目标工作流后配置输入映射。</div>
      ) : (
        <>
          {/* 输入映射：名称 / 类型 / 必填只读，值支持变量选择 */}
          <div className="wf-formhead">
            <span className="wf-formhead__title">输入映射</span>
          </div>
          {inputs.length === 0 ? (
            <div className="wf-props__empty">目标工作流没有开始变量。</div>
          ) : (
            <div className="wf-varlist wf-varlist--substart">
              <div className="wf-varlist__headers">
                <span>变量名</span>
                <span>类型</span>
                <span>变量值</span>
                <span>必填</span>
              </div>
              {inputs.map((row, i) => (
                <div className="wf-varrow" key={str(row.name) || i}>
                  <span className="wf-wfmap__name" title={str(row.name)}>{str(row.name)}</span>
                  <span className="wf-wfmap__type">{varTypeMeta(str(row.type, "string")).label}</span>
                  <ValueInput
                    value={str(row.value)}
                    placeholder={"${节点id.字段} 或文本"}
                    onChange={(v) => setInputValue(i, v)}
                  />
                  <span className="wf-wfmap__req">{row.required ? "是" : "否"}</span>
                </div>
              ))}
            </div>
          )}

          {/* 输出预览：运行前展示目标结束节点输出字段 */}
          <div className="wf-formhead">
            <span className="wf-formhead__title">输出预览</span>
          </div>
          {Object.keys(outputTypes).length === 0 ? (
            <div className="wf-props__empty">目标工作流未声明结束输出。</div>
          ) : (
            <div className="wf-varlist wf-varlist--pairs">
              <div className="wf-varlist__headers">
                <span>变量名</span>
                <span>变量类型</span>
                <span />
                <span />
              </div>
              {Object.entries(outputTypes).map(([name, type]) => (
                <div className="wf-varrow" key={name}>
                  <span className="wf-wfmap__name" title={name}>{name}</span>
                  <span className="wf-wfmap__type">{varTypeMeta(String(type ?? "string")).label}</span>
                  <span />
                  <span />
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <NumberField label="超时（秒）" value={num(data.timeout, 600)} onChange={(v) => onChange({ timeout: v })} />

      {pickerOpen ? (
        <WorkflowPickerModal
          workflows={workflows}
          currentId={currentId}
          onSelect={(target) => void selectTarget(target)}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}
    </>
  );
}

/** 工作流选择器：排除当前工作流，展示节点数与更新时间 */
function WorkflowPickerModal({ workflows, currentId, onSelect, onClose }: {
  workflows: WorkflowSummary[];
  currentId?: string;
  onSelect: (workflow: WorkflowSummary) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  // 直接打开画布 URL 时列表可能尚未加载，选择器自行补齐
  useEffect(() => {
    if (workflows.length === 0) void useWorkflowStore.getState().loadList();
  }, [workflows.length]);
  const visible = useMemo(() => workflows
    .filter((w) => w.id !== currentId)
    .filter((w) => !q || w.name.toLowerCase().includes(q))
    .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || ""))), [workflows, currentId, q]);

  return createPortal(
    <div
      className="wf-workflowpick-mask"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="wf-picker wf-workflowpick" role="dialog" aria-modal="true">
        <div className="wf-picker__head">
          <strong>选择工作流</strong>
          <button className="wf-picker__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <input
          className="wf-picker__search"
          autoFocus
          value={query}
          placeholder="搜索工作流…"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="wf-picker__list">
          {visible.length === 0 ? (
            <div className="wf-picker__empty">
              {workflows.length <= 1 ? "还没有可调用的工作流。" : "没有匹配的工作流。"}
            </div>
          ) : visible.map((w) => (
            <button
              key={w.id}
              type="button"
              className="wf-picker__item"
              onClick={() => onSelect(w)}
            >
              <span className="wf-picker__name">{w.name}</span>
              <span className="wf-picker__meta">{Number(w.node_count) || 0} 个节点 · {formatTime(w.updated_at)}</span>
            </button>
          ))}
        </div>
        <div className="wf-field__hint">当前工作流不会出现在列表中，避免自调用。</div>
      </div>
    </div>,
    document.body,
  );
}

/** ============ 本地插件库 ============ */

/** 插件节点属性表单：按工具清单的 inputs / outputs 动态生成 */
function PluginForm({ data, onChange }: {
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const plugins = usePluginStore((s) => s.plugins);
  const loading = usePluginStore((s) => s.loading);
  const load = usePluginStore((s) => s.load);
  useEffect(() => { void load(); }, [load]);

  const pid = str(data.plugin_id);
  const plugin = plugins.find((p) => p.id === pid);
  const tool = plugin?.tools.find((t) => t.name === str(data.tool));
  const inputs = (data.inputs && typeof data.inputs === "object"
    ? data.inputs
    : {}) as Record<string, unknown>;

  // 旧插件节点 / 插件清单更新后，自动回填工具输入输出类型，保证详情展示与下游变量可选
  useEffect(() => {
    if (!tool) return;
    const expectedIn = inputTypesOf(tool);
    const expectedOut = outputTypesOf(tool);
    const currentIn = data.input_types && typeof data.input_types === "object"
      ? data.input_types : {};
    const currentOut = data.output_types && typeof data.output_types === "object"
      ? data.output_types : {};
    const patch: Record<string, unknown> = {};
    if (JSON.stringify(currentIn) !== JSON.stringify(expectedIn)) patch.input_types = expectedIn;
    if (JSON.stringify(currentOut) !== JSON.stringify(expectedOut)) patch.output_types = expectedOut;
    if (Object.keys(patch).length) onChange(patch);
  }, [pid, data.tool, data.input_types, data.output_types, onChange, tool]);

  if (!pid) {
    return <div className="wf-plugin-empty">未选择插件，请从「添加节点 → 首选节点 → 插件」打开插件库。</div>;
  }
  if (!plugin) {
    return (
      <div className="wf-plugin-empty">
        {loading ? <><Loader2 size={13} className="spin" /> 正在读取插件…</> : "插件不存在或已被删除，请重新从插件库添加。"}
      </div>
    );
  }

  function switchTool(name: string) {
    const next = plugin!.tools.find((t) => t.name === name);
    if (!next) return;
    onChange({
      tool: next.name,
      inputs: mergedInputsOf(plugin!, next),
      input_types: inputTypesOf(next),
      output_types: outputTypesOf(next),
      tool_label: next.label || next.name,
      plugin_description: plugin!.description || "",
      icon_path: plugin!.icon_path || "",
    });
  }

  function setInput(name: string, value: unknown) {
    onChange({ inputs: { ...inputs, [name]: value } });
  }

  function control(field: NonNullable<PluginTool["inputs"]>[number]) {
    const raw = inputs[field.name];
    if (field.type === "boolean") {
      const value = raw === true || raw === "true" ? "true" : "false";
      return (
        <select className="wf-input wf-input--sm" value={value}
          onChange={(e) => setInput(field.name, e.target.value === "true")}>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }
    if (field.type === "enum" && Array.isArray(field.options)) {
      return (
        <select className="wf-input wf-input--sm" value={str(raw)}
          onChange={(e) => setInput(field.name, e.target.value)}>
          {field.options.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
        </select>
      );
    }
    return (
      <ValueInput
        value={raw == null ? "" : String(raw)}
        placeholder={field.description || `请输入 ${field.label || field.name}`}
        onChange={(v) => setInput(field.name, v)}
      />
    );
  }

  return (
    <div className="wf-plugin-form">
      <div className="wf-plugin-form__head">
        <div className="wf-plugin-form__icon"><Puzzle size={16} /></div>
        <div className="wf-plugin-form__info">
          <div className="wf-plugin-form__name">{plugin.name}</div>
          <div className="wf-plugin-form__desc">{plugin.description || "暂无描述"}</div>
        </div>
        <span className="wf-plugin-form__badge">
          {plugin.runtime === "python" ? "Python" : "HTTP"}
        </span>
      </div>

      {plugin.tools.length > 1 ? (
        <label className="wf-field">
          <span className="wf-field__label">工具</span>
          <select className="wf-input wf-input--sm" value={str(data.tool)}
            onChange={(e) => switchTool(e.target.value)}>
            {plugin.tools.map((t) => (
              <option key={t.name} value={t.name}>{t.label || t.name}</option>
            ))}
          </select>
        </label>
      ) : null}

      {tool?.description ? <div className="wf-field__hint">{tool.description}</div> : null}

      <div className="wf-plugin-iosection">
        <div className="wf-plugin-iosection__title">
          输入参数 <em>{tool?.inputs?.length ?? 0}</em>
        </div>
        <div className="wf-varlist wf-varlist--plugin">
          <div className="wf-varlist__headers">
            <span>字段</span>
            <span>类型</span>
            <span>取值</span>
          </div>
          {(tool?.inputs ?? []).length ? tool!.inputs!.map((field) => (
            <div className="wf-varrow" key={field.name}>
              <div className="wf-plugin-fieldname"
                title={[field.name, field.description].filter(Boolean).join(" · ")}>
                <span>{field.label || field.name}</span>
                {field.required ? <span className="wf-req">必填</span> : null}
              </div>
              <span className="wf-plugin-type" title={field.type}>{field.type || "string"}</span>
              {control(field)}
            </div>
          )) : (
            <div className="wf-plugin-emptyrow">该工具没有输入参数</div>
          )}
        </div>
      </div>

      <div className="wf-plugin-iosection">
        <div className="wf-plugin-iosection__title">
          输出参数 <em>{tool?.outputs?.length ?? 0}</em>
        </div>
        <div className="wf-varlist wf-varlist--pluginout">
          <div className="wf-varlist__headers">
            <span>字段</span>
            <span>类型</span>
          </div>
          {(tool?.outputs ?? []).length ? tool!.outputs!.map((o) => (
            <div className="wf-varrow" key={o.name}>
              <div className="wf-plugin-fieldname" title={o.label || o.name}>
                <span className="wf-plugin-fieldname__code">{o.name}</span>
              </div>
              <span className="wf-plugin-type" title={o.type}>{o.type || "string"}</span>
            </div>
          )) : (
            <div className="wf-plugin-emptyrow">该工具没有输出字段</div>
          )}
        </div>
      </div>
    </div>
  );
}


/** ============ 定时执行配置（应用运行期间生效） ============ */
interface ScheduleEntry {
  workflow_id?: string;
  enabled?: boolean;
  cron?: string;
  inputs?: Record<string, string>;
  last_fired_at?: string;
  last_error?: string;
  last_run_id?: string;
  updated_at?: string;
}

const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: "每小时", cron: "0 * * * *" },
  { label: "每天 9:00", cron: "0 9 * * *" },
  { label: "每周一 9:00", cron: "0 9 * * 1" },
  { label: "每 30 分钟", cron: "*/30 * * * *" },
];

function cronLabel(cron: string): string {
  const expr = String(cron || "").trim();
  return CRON_PRESETS.find((p) => p.cron === expr)?.label ?? expr;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 定时运行日志条目（内存态，随窗口生命周期；会话重启后清空） */
interface ScheduleRunEntry {
  run_id: string;
  trigger: "定时触发" | "立即运行";
  started_at?: string;
  finished_at?: string;
  status: RunStatus;
  error?: string;
  /** 已观测到的节点终态计数 */
  counts: Partial<Record<RunStatus, number>>;
  logs: string[];
}

const RUN_STATUS_TAG: Record<string, { label: string; cls: string }> = {
  running: { label: "运行中", cls: "is-running" },
  success: { label: "成功", cls: "is-success" },
  failed: { label: "失败", cls: "is-failed" },
  cancelled: { label: "已取消", cls: "is-cancelled" },
  pending: { label: "等待", cls: "" },
  skipped: { label: "跳过", cls: "" },
};

function runStatusTag(status: string) {
  return RUN_STATUS_TAG[status] ?? { label: status || "未知", cls: "" };
}

function ScheduleDialog({ workflowId, startVars, onSaveWorkflow, onClose }: {
  workflowId: string;
  startVars: StartVarDef[];
  /** 保存定时前先保存当前画布（列表页无画布时传空） */
  onSaveWorkflow?: () => Promise<boolean>;
  onClose: () => void;
}) {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [cron, setCron] = useState("0 9 * * *");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState("");
  const [lastFiredAt, setLastFiredAt] = useState("");
  const [lastError, setLastError] = useState("");
  const [saving, setSaving] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  // ---- 定时运行日志（内存态）：打开弹窗时拉一次最近 200 条，运行事件实时追加 ----
  const [runs, setRuns] = useState<ScheduleRunEntry[]>([]);

  const updateRun = useCallback((runId: string, patch: Partial<ScheduleRunEntry>) => {
    setRuns((cur) => {
      const i = cur.findIndex((r) => r.run_id === runId);
      if (i < 0) return cur;
      const next = cur.slice();
      next[i] = { ...next[i], ...patch };
      return next;
    });
  }, []);

  const appendRun = useCallback((entry: ScheduleRunEntry) => {
    setRuns((cur) => {
      if (cur.some((r) => r.run_id === entry.run_id)) return cur;
      return [...cur, entry].slice(-200);
    });
  }, []);

  // 拉取该工作流最近一次运行（定时触发会实时广播事件；错过的事件用快照兜底补一条）
  const seedRuns = useCallback(async () => {
    try {
      const r = await sendCommand("workflow.status", { id: workflowId });
      const run = (r.run ?? null) as {
        run_id?: string; status?: string; started_at?: string; finished_at?: string;
        nodes?: Record<string, { status?: string; type?: string; logs?: string[] }>;
      } | null;
      if (!run?.run_id) return;
      const counts: Partial<Record<RunStatus, number>> = {};
      const logs: string[] = [];
      for (const [nid, nd] of Object.entries(run.nodes ?? {})) {
        const st = String(nd.status ?? "");
        const mark = st === "success" ? "✔" : st === "failed" ? "✘" : "·";
        logs.push(`${mark} [${nd.type ?? ""} ${nid.slice(0, 8)}] ${st}`);
        if (st) counts[st as RunStatus] = (counts[st as RunStatus] ?? 0) + 1;
      }
      appendRun({
        run_id: run.run_id,
        trigger: "定时触发",
        started_at: run.started_at,
        finished_at: run.finished_at,
        status: (String(run.status ?? "running") as RunStatus),
        counts,
        logs: logs.slice(-200),
      });
    } catch { /* 无运行记录（从未跑过）忽略 */ }
  }, [workflowId, appendRun]);

  // 弹窗打开时初始化
  useEffect(() => { void seedRuns(); }, [seedRuns]);
  // 弹窗打开期间订阅运行事件：定时触发（全局 bus 广播）与「立即运行」都会进日志
  useEffect(() => {
    const offNode = subscribeEvent("workflow.node.updated", (p) => {
      const q = p as Record<string, unknown>;
      const rid = String(q.run_id ?? "");
      const wid = String(q.workflow_id ?? "");
      if (!rid || wid !== workflowId) return;
      const node = (q.node ?? {}) as Record<string, unknown>;
      const status = String(node.status ?? "") as RunStatus;
      const nid = String(node.id ?? "");
      const nt = String(node.type ?? "");
      if (!status) return;
      const mark = status === "success" ? "✔" : status === "failed" ? "✘" : "·";
      const line = `${mark} [${nt} ${nid.slice(0, 8)}] ${status}`;
      setRuns((cur) => {
        const i = cur.findIndex((r) => r.run_id === rid);
        if (i < 0) return cur;
        const next = cur.slice();
        const e = { ...next[i], counts: { ...next[i].counts } };
        e.counts[status] = (e.counts[status] ?? 0) + 1;
        e.logs = [...e.logs, line].slice(-200);
        next[i] = e;
        return next;
      });
    });
    const offFinished = subscribeEvent("workflow.run.finished", (p) => {
      const q = p as Record<string, unknown>;
      const rid = String(q.run_id ?? "");
      if (!rid || String(q.workflow_id ?? "") !== workflowId) return;
      const errObj = (q.error ?? {}) as Record<string, unknown>;
      updateRun(rid, {
        status: (String(q.status ?? "failed")) as RunStatus,
        finished_at: String(q.finished_at ?? ""),
        error: errObj.message ? `${String(errObj.code ?? "")} ${String(errObj.message)}`.trim() : "",
      });
    });
    return () => { offNode(); offFinished(); };
  }, [workflowId, updateRun]);

  // 读取已保存配置；没有配置时用开始节点变量的默认值预填
  useEffect(() => {
    let alive = true;
    void sendCommand("workflow.schedule.get", { id: workflowId })
      .then((r) => {
        if (!alive) return;
        const s = (r.schedule ?? null) as ScheduleEntry | null;
        if (s) {
          setEnabled(!!s.enabled);
          if (s.cron) setCron(s.cron);
          setInputs(s.inputs ?? {});
          setLastFiredAt(s.last_fired_at ?? "");
          setLastError(s.last_error ?? "");
          return;
        }
        const defaults: Record<string, string> = {};
        for (const v of startVars) if (v.value) defaults[v.name] = str(v.value);
        setInputs(defaults);
      })
      .catch((e) => { if (alive) toast.err(`读取定时配置失败：${errText(e)}`); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowId]);

  // Cron 改动后延迟 300ms 预览未来 5 次
  useEffect(() => {
    let alive = true;
    const expr = cron.trim();
    if (!expr) {
      setPreview([]);
      setPreviewError("");
      return;
    }
    const timer = setTimeout(() => {
      void sendCommand("workflow.schedule.preview", { cron: expr, count: 5 })
        .then((r) => {
          if (!alive) return;
          setPreview((Array.isArray(r.runs) ? r.runs : []).map(String));
          setPreviewError("");
        })
        .catch((e) => {
          if (!alive) return;
          setPreview([]);
          setPreviewError(errText(e));
        });
    }, 300);
    return () => { alive = false; clearTimeout(timer); };
  }, [cron]);

  function missingRequired(): StartVarDef | undefined {
    return startVars.find((v) => v.required && !(inputs[v.name] ?? "").trim());
  }

  async function handleSave() {
    const expr = cron.trim();
    if (!expr) {
      toast.err("请填写 Cron 表达式");
      return;
    }
    const missing = missingRequired();
    if (missing) {
      toast.err(`「${missing.name}」为必填项`);
      return;
    }
    setSaving(true);
    try {
      // 定时执行读取的是已保存的工作流版本，先保存画布再写入定时配置
      if (onSaveWorkflow) {
        const saved = await onSaveWorkflow();
        if (!saved) {
          // 失败详情由 errors → 右上角 toast 统一提示；仅无错误对象时兜底
          if (useWorkflowStore.getState().errors.length === 0) {
            toast.err("保存工作流失败，定时配置未保存");
          }
          return;
        }
      }
      const r = await sendCommand("workflow.schedule.save", {
        id: workflowId, enabled, cron: expr, inputs,
      });
      const s = (r.schedule ?? {}) as ScheduleEntry;
      setLastFiredAt(s.last_fired_at ?? lastFiredAt);
      setLastError(s.last_error ?? "");
      toast.ok(enabled ? "定时已保存，将在应用运行期间按计划执行" : "定时配置已保存（当前未启用）");
      onClose();
    } catch (e) {
      toast.err(`保存定时失败：${errText(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    const ok = await confirmOpen({
      title: "删除定时配置？",
      message: "删除后该工作流不再按计划执行。",
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("workflow.schedule.delete", { id: workflowId });
      toast.ok("定时配置已删除");
      onClose();
    } catch (e) {
      toast.err(`删除定时失败：${errText(e)}`);
    }
  }

  async function handleRunNow() {
    const missing = missingRequired();
    if (missing) {
      toast.err(`「${missing.name}」为必填项`);
      return;
    }
    setRunBusy(true);
    try {
      const r = await sendCommand("workflow.run_now", { id: workflowId, inputs });
      const rid = str(r.run_id);
      appendRun({
        run_id: rid, trigger: "立即运行", started_at: new Date().toISOString(),
        status: "running", counts: {}, logs: [],
      });
      toast.ok(`已启动运行（${rid.slice(0, 8)}）`);
    } catch (e) {
      toast.err(`启动运行失败：${errText(e)}`);
    } finally {
      setRunBusy(false);
    }
  }

  return (
    <div
      className="prompt-mask"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="prompt-dialog wf-schedule-dialog" role="dialog" aria-modal="true">
        <div className="prompt-dialog__title">
          定时执行
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {loading ? (
          <div className="wf-schedule__loading"><Loader2 size={14} className="spin" /> 读取中…</div>
        ) : (
          <>
            <label className="wf-schedule__switch">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>启用定时执行</span>
            </label>

            <label className="wf-field">
              <span className="wf-field__label">Cron 表达式（分 时 日 月 周）</span>
              <input
                className="wf-input"
                value={cron}
                spellCheck={false}
                placeholder="0 9 * * *"
                onChange={(e) => setCron(e.target.value)}
              />
            </label>

            <div className="wf-schedule__presets">
              {CRON_PRESETS.map((p) => (
                <button
                  key={p.cron}
                  type="button"
                  className={`wf-schedule__chip${cron.trim() === p.cron ? " is-active" : ""}`}
                  title={p.cron}
                  onClick={() => setCron(p.cron)}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div className="wf-schedule__preview">
              <div className="wf-schedule__preview-head">未来 5 次</div>
              {previewError ? (
                <div className="wf-schedule__error">Cron 表达式无效：{previewError}</div>
              ) : preview.length === 0 ? (
                <div className="wf-schedule__muted">暂无（请检查表达式）</div>
              ) : (
                <ol>
                  {preview.map((t) => <li key={t}>{formatTime(t)}</li>)}
                </ol>
              )}
            </div>

            {startVars.length > 0 ? (
              <div className="wf-runparams">
                <div className="wf-field__hint">开始节点运行参数（定时触发时使用）</div>
                {startVars.map((v) => (
                  <label className="wf-field" key={v.name}>
                    <span className="wf-field__label">
                      {v.name}
                      {v.required ? <span className="wf-req">必填</span> : null}
                    </span>
                    <input
                      className="wf-input"
                      value={inputs[v.name] ?? ""}
                      spellCheck={false}
                      placeholder={`请输入 ${v.name}`}
                      onChange={(e) => {
                        const value = e.target.value;
                        setInputs((cur) => ({ ...cur, [v.name]: value }));
                      }}
                    />
                  </label>
                ))}
              </div>
            ) : null}

            <div className="wf-schedule__meta">
              <span>上次触发：{lastFiredAt ? formatTime(lastFiredAt) : "从未"}</span>
              {lastError ? <span className="wf-schedule__error">上次结果：{lastError}</span> : null}
            </div>

            {/* 定时运行日志：本会话内的触发/立即运行记录（应用重启后清空；后端运行记录上限 200 条，更早的无法回看） */}
            <div className="wf-schedule__runs">
              <div className="wf-schedule__runs-head">
                <span>运行日志</span>
                <span className="wf-schedule__runs-count">{runs.length} 条</span>
                <button
                  type="button"
                  className="wf-schedule__runs-clear"
                  onClick={() => setRuns([])}
                  disabled={runs.length === 0}
                >
                  清空
                </button>
              </div>
              {runs.length === 0 ? (
                <div className="wf-schedule__muted">
                  暂无记录。开启定时后到点执行，或点「立即运行」，日志会显示在这里（本会话有效，应用重启后清空）。
                </div>
              ) : (
                <ul className="wf-schedule__runs-list">
                  {[...runs].reverse().map((r) => {
                    const tag = runStatusTag(r.status);
                    return (
                      <li key={r.run_id} className={`wf-schedule__run ${tag.cls}`}>
                        <div className="wf-schedule__run-head">
                          <span className="wf-schedule__run-trigger">{r.trigger}</span>
                          <span className={`wf-schedule__run-status ${tag.cls}`}>{tag.label}</span>
                          <span className="wf-schedule__run-time">
                            {formatTime(r.started_at ?? "")}
                            {r.finished_at ? ` → ${formatTime(r.finished_at)}` : ""}
                          </span>
                        </div>
                        {Object.values(r.counts).some((v) => v && v > 0) ? (
                          <div className="wf-schedule__run-counts">
                            {(["success", "failed", "skipped", "running", "cancelled"] as RunStatus[])
                              .filter((k) => (r.counts[k] ?? 0) > 0)
                              .map((k) => <span key={k} className={`is-${k}`}>{RUN_STATUS_TAG[k]?.label ?? k} {r.counts[k]}</span>)}
                          </div>
                        ) : null}
                        {r.error ? <div className="wf-schedule__run-error">{r.error}</div> : null}
                        {r.logs.length > 0 ? (
                          <details className="wf-schedule__run-logs">
                            <summary>过程明细（{r.logs.length}）</summary>
                            <pre>{r.logs.slice().reverse().join("\n")}</pre>
                          </details>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <p className="wf-schedule__hint">
              使用本机本地时间；同一分钟只触发一次。应用退出后不会执行；到点时若上次运行尚未结束，本次跳过。
              立即运行使用已保存的工作流版本。运行日志仅在本会话内保留。
            </p>

            <div className="prompt-dialog__row">
              <button className="prompt-dialog__btn danger" onClick={() => void handleDelete()}>
                删除定时
              </button>
              <div className="prompt-dialog__btns">
                <button
                  className="prompt-dialog__btn"
                  disabled={runBusy || saving}
                  onClick={() => void handleRunNow()}
                >
                  {runBusy ? "启动中…" : "立即运行"}
                </button>
                <button
                  className="prompt-dialog__btn primary"
                  disabled={saving || !!previewError}
                  onClick={() => void handleSave()}
                >
                  {saving ? "保存中…" : "保存"}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
