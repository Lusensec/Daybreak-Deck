import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useParams } from "react-router";
import {
  addEdge, Background, BackgroundVariant, MarkerType, MiniMap, ReactFlow, SelectionMode,
  useEdgesState, useNodesState,
  type Connection, type Edge, type FinalConnectionState,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AlertTriangle, Bot, Braces, Check, ChevronDown, ChevronRight, Clock, Copy, Download, FileArchive, FileText, FolderOpen, GitBranch, Grid, Loader2, Map as MapIcon, Maximize, Menu, Monitor, MousePointer2, Package, Pencil, Play, Plus, Puzzle, Save, Search, Settings, ShieldCheck, Sparkles, Square, Trash2, Unlink, Wand2, Wrench, X, ZoomIn, ZoomOut } from "lucide-react";
import { sendCommand, apiUrl, bridgeToken, subscribeEvent } from "../services/ws";
import { useMenuStore } from "../features/menu/store";
import { useToast } from "../components/toast";
import { promptOpen } from "../components/PromptDialog";
import { confirmOpen } from "../components/ConfirmDialog";
import { PromptOptimizeDialog, type PromptOptimizeKind } from "../components/PromptOptimizeDialog";
import { CATEGORY_LABEL, NODE_META, PALETTE_ORDER, nodeTypes } from "../features/workflow/nodes";
import type { FlowNode, NodeCategory } from "../features/workflow/nodes";
import { bindWorkflowEvents, bindWorkflowRunEvents, setWorkflowCanvasAutoSaver, setWorkflowCanvasSaver, useWorkflowStore } from "../features/workflow/store";
import type { Workflow, WorkflowNodeType, WorkflowSummary, WorkflowVariable, WorkflowViewport } from "../features/workflow/store";
import { findRefsToNodes, useGlobalVarStore, validateVariables, variableToken } from "../features/workflow/variables";
import { WorkflowTabBar } from "../features/workflow/WorkflowTabBar";
import { AgentChatPanel } from "../features/workflow/agent/AgentChatPanel";
import { AgentSkillPicker } from "../features/workflow/agent/pickers/AgentSkillPicker";
import { AgentKnowledgePicker } from "../features/workflow/agent/pickers/AgentKnowledgePicker";
import { useWorkflowTabs } from "../features/workflow/tabs";
import {
  inputTypesOf, mergedInputsOf, outputTypesOf, savedDefaultsOf, usePluginStore,
  type PluginMeta, type PluginTool,
} from "../features/workflow/plugins";
import { useKnowledgeStore, type KnowledgeBase } from "../features/workflow/knowledge";
import {
  installSkillMarket, listSkillMarket, searchSkillMarket, useSkillStore,
  type MarketSkill, type MarketTab, type SkillDetail, type SkillMeta,
} from "../features/workflow/skills";
import { useDraggable } from "../hooks/useDraggable";
import { useMcpStore, type McpServer } from "../features/workflow/mcp";
import { useSubagentStore, type SubagentConfig } from "../features/workflow/subagents";
import { clampPropsWidth, readWorkflowUiPrefs, updateWorkflowUiPrefs } from "../features/workflow/uiPrefs";
import "./WorkflowPage.css";

type FlowEdge = Edge;

function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function toFlowNodes(nodes: Workflow["nodes"]): FlowNode[] {
  const flow: FlowNode[] = nodes.map((n) => ({
    id: n.id,
    type: n.type,
    position: { x: n.x, y: n.y },
    data: stripRuntimeData(n.data),
  }));
  // 开始/结束节点支持多个，但至少要各有一个
  if (!flow.some((n) => n.type === "start")) {
    flow.unshift({ id: newId(), type: "start", position: { x: 120, y: 120 }, data: { variables: [] } });
  }
  if (!flow.some((n) => n.type === "end")) {
    flow.push({
      id: newId(),
      type: "end",
      position: { x: 440, y: 120 },
      data: { return_mode: "vars", return_items: [] },
    });
  }
  return flow;
}

function toFlowEdges(edges: Workflow["edges"]): FlowEdge[] {
  return edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.sourceHandle ?? undefined,
    targetHandle: e.targetHandle ?? undefined,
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
  const loading = useWorkflowStore((s) => s.loading);
  const loadList = useWorkflowStore((s) => s.loadList);
  const create = useWorkflowStore((s) => s.create);
  const rename = useWorkflowStore((s) => s.rename);
  const remove = useWorkflowStore((s) => s.remove);

  const [creating, setCreating] = useState(false);
  const [docsOpen, setDocsOpen] = useState(false);
  const [newName, setNewName] = useState("未命名工作流");
  const [busy, setBusy] = useState(false);
  const [delTarget, setDelTarget] = useState<WorkflowSummary | null>(null);
  const [schedules, setSchedules] = useState<Record<string, ScheduleEntry>>({});
  const [scheduleTarget, setScheduleTarget] = useState<{
    item: WorkflowSummary;
    startVars: StartVarDef[];
  } | null>(null);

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
    void loadSchedules();
    // 停在「全部工作流」页 = 没有激活标签，顶栏/侧栏「工作流」入口据此回到列表页
    useWorkflowTabs.getState().setActive("");
    return bindWorkflowEvents();
  }, [loadList, loadSchedules]);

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

  return (
    <div className="wf-page">
      <WorkflowTabBar />
      <div className="wf-topbar">
        <span className="wf-topbar__title"><GitBranch size={15} /> 工作流</span>
        <div className="wf-topbar__spacer" />
        <button className="wf-btn" onClick={() => setDocsOpen(true)}>
          <FileText size={14} /> 工作流文档
        </button>
        <button className="wf-btn primary" onClick={() => { setNewName("未命名工作流"); setCreating(true); }}>
          <Plus size={14} /> 新建工作流
        </button>
      </div>

      <div className="wf-list">
        {loading && list.length === 0 ? (
          <div className="wf-empty"><Loader2 size={16} className="spin" /> 加载工作流列表中…</div>
        ) : list.length === 0 ? (
          <div className="wf-empty">
            <div>还没有工作流</div>
            <div className="wf-empty__hint">点击右上角「新建工作流」，用节点画布编排跨步骤流程</div>
          </div>
        ) : (
          list.map((item) => {
            const sched = schedules[item.id];
            return (
              <div className="wf-card" key={item.id}>
                <button className="wf-card__main" onClick={() => void openWorkflow(item.id, item.name)} title="打开画布">
                  <span className="wf-card__name">{item.name || "未命名工作流"}</span>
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
                  <button className="wf-btn" onClick={() => void openSchedule(item)}>
                    <Clock size={13} /> 定时设置
                  </button>
                  <button className="wf-btn danger" onClick={() => setDelTarget(item)}>
                    <Trash2 size={13} /> 删除
                  </button>
                </div>
              </div>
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
  const [viewport, setViewport] = useState<WorkflowViewport>(workflow.viewport);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nativeBrowser, setNativeBrowser] = useState<boolean | null>(null);
  const [uiPrefs] = useState(readWorkflowUiPrefs);
  const [showPreview, setShowPreview] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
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
  const [picker, setPicker] = useState<{
    x: number;
    y: number;
    flowX: number;
    flowY: number;
    anchor: "cursor" | "panel";
    /** 从输出圆点拖出、落在空白处时携带：选完节点后自动把这条线接到新节点输入 */
    connect?: { source: string; sourceHandle: string | null };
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
  const markDirty = useWorkflowStore((s) => s.markDirty);
  const saveCurrent = useWorkflowStore((s) => s.saveCurrent);
  const validateCurrent = useWorkflowStore((s) => s.validateCurrent);
  const startRun = useWorkflowStore((s) => s.startRun);
  const stopRun = useWorkflowStore((s) => s.stopRun);
  const running = useWorkflowStore((s) => s.running);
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
        id: crypto.randomUUID(),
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
    setNodeMenu(null);
    setPicker({
      x: pt.x,
      y: pt.y,
      // 让新节点大致以松手点为中心（与子画布新增节点的手感一致）
      flowX: flow.x - 90,
      flowY: flow.y - 24,
      anchor: "cursor",
      connect: { source: from.nodeId, sourceHandle: from.id ?? null },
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
      if (["start", "code", "browser_js"].includes(type)) continue;
      let data: unknown = n.data;
      // 容器 body 延迟到子运行插值，顶层不做引用检查
      if (["loop", "batch", "async_task"].includes(type)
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
    const delIds = new Set(delNodes.map((n) => n.id));
    const remaining = nodes.filter((n) => !delIds.has(n.id));
    const keepId = new Set<string>();
    if (!remaining.some((n) => n.type === "start")) {
      nodes.filter((n) => n.type === "start").forEach((n) => keepId.add(n.id));
    }
    if (!remaining.some((n) => n.type === "end")) {
      nodes.filter((n) => n.type === "end").forEach((n) => keepId.add(n.id));
    }
    const removable = delNodes.filter((n) => !keepId.has(n.id));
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
    return {
      ...base,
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
      viewport,
      variables: localVars,
    };
  }

  // 自动保存需要每轮取最新画布数据（nodes/edges/viewport 是本地 state）
  buildWorkflowRef.current = () => {
    const base = useWorkflowStore.getState().current;
    return base ? buildWorkflow(base) : null;
  };

  async function handleSave() {
    const base = useWorkflowStore.getState().current;
    if (!base) return;
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = 0;
    }
    const wf = buildWorkflow(base);
    const ok = await saveCurrent({
      name: wf.name, nodes: wf.nodes, edges: wf.edges, viewport: wf.viewport,
      variables: wf.variables,
    });
    if (ok) toast.ok("工作流已保存");
    // 失败详情由 errors → 右上角 toast 统一提示；仅无错误对象时兜底
    else if (useWorkflowStore.getState().errors.length === 0) toast.err("保存失败，请查看错误信息");
  }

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

  const selectedNodes = nodes.filter((n) => n.selected);
  const activeNode = selectedNodes.length === 1
    ? selectedNodes[0]
    : (nodes.find((n) => n.id === selectedId) ?? null);

  /** 删除节点（开始/结束可删，但至少各保留一个） */
  async function deleteNodes(ids: string[]) {
    const del = new Set(ids);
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
        <div className="wf-canvas" ref={canvasRef}>
          <div className="wf-canvas__hint"><MousePointer2 size={12} /> 右键画布添加节点 · Shift + 单击多选 · Ctrl + 拖拽框选</div>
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
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onConnectEnd={onConnectEnd}
            onReconnect={onReconnect}
            onReconnectEnd={onReconnectEnd}
            onBeforeDelete={onBeforeDelete}
            edgesReconnectable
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
            onMouseMove={handleMouseMove}
            onEdgeDoubleClick={(_e, edge) => onEdgeDoubleClick(edge)}
            onNodeDragStart={() => { nodeDragRef.current = true; }}
            onNodeDragStop={() => { nodeDragRef.current = false; }}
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
            <button className="wf-ticon" title="保存工作流" disabled={saving} onClick={() => void handleSave()}>
              {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
            </button>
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
            <span className="wf-toolbar__sep" />
            <button
              className={`wf-tbtn${agentOpen ? " is-active" : ""}`}
              title={agentOpen ? "收起画布 Agent" : "展开画布 Agent"}
              onClick={() => setAgentOpen((v) => !v)}
            >
              <Sparkles size={13} /> Agent
            </button>
            {running && runId ? (
              <button
                className="wf-tbtn wf-tbtn--stop"
                onClick={() => void handleStop()}
                title="停止当前运行"
              >
                <Square size={11} /> 停止
              </button>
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

          {activeNode ? (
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
          {/* Agent 与节点详情框一样悬浮在画布内，可拖动标题栏移动、拖左边缘调宽 */}
          {agentOpen ? (
            <AgentChatPanel
              workflowId={workflow.id}
              workflowName={workflow.name}
              rightOffset={activeNode ? uiPrefs.propsWidth + 20 : 10}
              onClose={() => setAgentOpen(false)}
            />
          ) : null}
        </div>
      </div>

      {picker ? (
        <NodePickerMenu
          x={picker.x}
          y={picker.y}
          anchor={picker.anchor}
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
          <div className="prompt-dialog" role="dialog" aria-modal="true">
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
                <button
                  className="prompt-dialog__btn primary"
                  onClick={() => {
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
                  }}
                >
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
function NodePickerMenu({ x, y, anchor, nativeBrowser, excludeTypes = [], onPick, onOpenPlugins, onOpenWorkflows, onClose }: {
  x: number;
  y: number;
  anchor: "cursor" | "panel";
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
    })),
  );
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
    const node: FlowNode = {
      id: newId(),
      type: src.type,
      position: { x: src.position.x + 32, y: src.position.y + 32 },
      data: stripRuntimeData(src.data),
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
            onNodeClick={(_e, node) => { setSelectedId(node.id); setPicker(null); setNodeMenu(null); }}
            onPaneClick={() => { setSelectedId(null); setPicker(null); setNodeMenu(null); }}
            onPaneContextMenu={(e) => { e.preventDefault(); setPicker(null); setNodeMenu(null); openPicker(e.clientX, e.clientY); }}
            onNodeContextMenu={(e, node) => {
              e.preventDefault();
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
          {activeNode ? (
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
  const [width, setWidth] = useState(() => readWorkflowUiPrefs().propsWidth);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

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
    const onMove = (ev: PointerEvent) => {
      setOffset({
        x: Math.min(maxDx, Math.max(minDx, base.x + (ev.clientX - startX))),
        y: Math.min(maxDy, Math.max(minDy, base.y + (ev.clientY - startY))),
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("wf-moving");
    };
    document.body.classList.add("wf-moving");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  return (
    <aside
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

/** Agent 可调用的内置浏览器工具（中文短标签） */
const AGENT_BUILTIN_TOOLS: { name: string; label: string; desc: string }[] = [
  { name: "run_command", label: "执行命令", desc: "在工作区执行 shell 命令" },
  { name: "read_file", label: "读取文件", desc: "读取工作区内的文本文件" },
  { name: "write_file", label: "写入文件", desc: "写入或追加工作区文本文件" },
  { name: "list_files", label: "列出目录", desc: "浏览工作区目录结构" },
  { name: "http_request", label: "HTTP 请求", desc: "发起 HTTP/HTTPS 请求（限制本机与内网地址）" },
];

const AGENT_BROWSER_TOOLS: { name: string; label: string }[] = [
  { name: "browser_open", label: "打开网页" },
  { name: "browser_wait", label: "等待元素" },
  { name: "browser_click", label: "点击元素" },
  { name: "browser_input", label: "输入文本" },
  { name: "browser_extract", label: "提取内容" },
  { name: "browser_js", label: "执行 JS" },
  { name: "browser_screenshot", label: "页面截图" },
];

/** 插件工具选择器：搜索 + 按插件分组的可多选弹层，避免把所有插件铺在表单里 */
function AgentPluginToolPicker({ plugins, selected, loading, onToggle }: {
  plugins: PluginMeta[];
  selected: Set<string>;
  loading: boolean;
  onToggle: (value: string, checked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);
  const pos = useAnchorFollow(open, btnRef, (r) => {
    const width = 320;
    return {
      left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 380)),
    };
  });

  const keyword = query.trim().toLowerCase();
  const groups = plugins
    .map((plugin) => ({
      plugin,
      tools: plugin.tools.filter((tool) => {
        if (!keyword) return true;
        return [plugin.name, plugin.id, tool.name, tool.label, tool.description]
          .filter(Boolean).join(" ").toLowerCase().includes(keyword);
      }),
    }))
    .filter((g) => g.tools.length > 0);

  return (
    <div className="wf-agent-tools__pickerwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-agent-tools__add"
        onClick={() => setOpen((v) => !v)}
        title="添加插件"
      >
        <Plus size={12} />
        添加插件
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-agent-picker" style={{ left: pos.left, top: pos.top }}>
          <div className="wf-agent-picker__head">
            <Search size={12} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索插件或工具"
              spellCheck={false}
            />
          </div>
          <div className="wf-agent-picker__list">
            {loading ? (
              <div className="wf-agent-tools__empty">正在读取插件…</div>
            ) : groups.length === 0 ? (
              <div className="wf-agent-tools__empty">
                {plugins.length === 0 ? "暂无插件，可在插件库导入" : "没有匹配的插件工具"}
              </div>
            ) : groups.map(({ plugin, tools }) => (
              <div className="wf-agent-picker__group" key={plugin.id}>
                <div className="wf-agent-picker__plugin" title={plugin.name}>{plugin.name}</div>
                {tools.map((tool) => {
                  const value = `plugin:${plugin.id}:${tool.name}`;
                  const active = selected.has(value);
                  return (
                    <button
                      key={value}
                      type="button"
                      className={"wf-agent-picker__tool" + (active ? " is-selected" : "")}
                      title={tool.description || tool.name}
                      onClick={() => onToggle(value, !active)}
                    >
                      <span className="wf-agent-picker__check">
                        {active ? <Check size={11} /> : null}
                      </span>
                      <span className="wf-agent-picker__name">{tool.label || tool.name}</span>
                      <span className="wf-agent-picker__desc">{tool.description || tool.name}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/** MCP 服务选择器：只展示已配置的服务，支持搜索与多选（勾选即启用该服务的全部工具） */
function AgentMcpPicker({ servers, selected, loading, toolsLoading, onToggle }: {
  servers: McpServer[];
  selected: Set<string>;
  loading: boolean;
  toolsLoading: Record<string, boolean>;
  onToggle: (server: McpServer, checked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);
  const pos = useAnchorFollow(open, btnRef, (r) => {
    const width = 320;
    return {
      left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 360)),
    };
  });

  const keyword = query.trim().toLowerCase();
  const list = servers.filter((server) => {
    if (!keyword) return true;
    return [server.name, server.id, server.description, server.transport]
      .filter(Boolean).join(" ").toLowerCase().includes(keyword);
  });

  return (
    <div className="wf-agent-tools__pickerwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-agent-tools__add"
        onClick={() => setOpen((v) => !v)}
        title="添加 MCP"
      >
        <Plus size={12} />
        添加 MCP
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-agent-picker wf-agent-picker--kb" style={{ left: pos.left, top: pos.top }}>
          <div className="wf-agent-picker__head">
            <Search size={12} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 MCP 服务"
              spellCheck={false}
            />
          </div>
          <div className="wf-agent-picker__list">
            {loading ? (
              <div className="wf-agent-tools__empty">正在读取 MCP 服务…</div>
            ) : list.length === 0 ? (
              <div className="wf-agent-tools__empty">
                {servers.length === 0 ? "暂无 MCP 服务，请先点击「管理」添加" : "没有匹配的 MCP 服务"}
              </div>
            ) : list.map((server) => {
              const active = selected.has(server.id);
              const busy = Boolean(toolsLoading[server.id]);
              return (
                <button
                  key={server.id}
                  type="button"
                  className={"wf-agent-picker__tool" + (active ? " is-selected" : "")}
                  title={server.description || server.name}
                  onClick={() => onToggle(server, !active)}
                >
                  <span className="wf-agent-picker__check">
                    {active ? <Check size={11} /> : null}
                  </span>
                  <span className="wf-agent-picker__name">{server.name}</span>
                  <span className="wf-agent-picker__desc">
                    {busy ? "连接中…" : (server.description || server.transport)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/** 子 Agent 选择器：从全局子 Agent 库多选 */
function AgentSubagentPicker({ subagents, selected, loading, onToggle }: {
  subagents: SubagentConfig[];
  selected: Set<string>;
  loading: boolean;
  onToggle: (id: string, checked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);
  const pos = useAnchorFollow(open, btnRef, (r) => {
    const width = 320;
    return {
      left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 360)),
    };
  });

  const keyword = query.trim().toLowerCase();
  const list = subagents.filter((item) => {
    if (!keyword) return true;
    return [item.name, item.id, item.description]
      .filter(Boolean).join(" ").toLowerCase().includes(keyword);
  });

  return (
    <div className="wf-agent-tools__pickerwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-agent-tools__add"
        onClick={() => setOpen((v) => !v)}
        title="添加子 Agent"
      >
        <Plus size={12} />
        添加子 Agent
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-agent-picker wf-agent-picker--kb" style={{ left: pos.left, top: pos.top }}>
          <div className="wf-agent-picker__head">
            <Search size={12} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索子 Agent"
              spellCheck={false}
            />
          </div>
          <div className="wf-agent-picker__list">
            {loading ? (
              <div className="wf-agent-tools__empty">正在读取子 Agent…</div>
            ) : list.length === 0 ? (
              <div className="wf-agent-tools__empty">
                {subagents.length === 0
                  ? "暂无子 Agent，请先点击「管理」添加"
                  : "没有匹配的子 Agent"}
              </div>
            ) : list.map((item) => {
              const active = selected.has(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={"wf-agent-picker__tool" + (active ? " is-selected" : "")}
                  title={item.description || item.name}
                  onClick={() => onToggle(item.id, !active)}
                >
                  <span className="wf-agent-picker__check">
                    {active ? <Check size={11} /> : null}
                  </span>
                  <span className="wf-agent-picker__name">{item.name}</span>
                  <span className="wf-agent-picker__desc">
                    {item.description || item.model || item.id}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/** 知识库管理：新增 / 编辑 / 删除全局知识库 */
function KnowledgeManagerModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const bases = useKnowledgeStore((s) => s.bases);
  const loading = useKnowledgeStore((s) => s.loading);
  const load = useKnowledgeStore((s) => s.load);

  type Draft = { id: string; name: string; path: string; description: string };
  const emptyDraft = (): Draft => ({ id: "", name: "", path: "", description: "" });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  // 模态框可拖拽：标题栏作为把手（项目统一使用 useDraggable）
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => { void load(true); }, [load]);

  function startNew() {
    setDraft(emptyDraft());
    setEditing(false);
  }

  function selectBase(base: KnowledgeBase) {
    setDraft({
      id: base.id,
      name: base.name,
      path: base.path,
      description: base.description || "",
    });
    setEditing(true);
  }

  const patch = (value: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  async function pickPath(kind: "folder" | "file") {
    try {
      // 原生对话框停留时长由用户决定 → 10 分钟超时，避免选完才报 timeout
      const picked = await sendCommand(
        kind === "folder" ? "dialog.pick_folder" : "dialog.pick_file",
        { title: kind === "folder" ? "选择知识库文件夹" : "选择知识库文件" }, 600000);
      const path = str(picked.path);
      if (path) patch({ path });
    } catch (e) {
      toast.err(`选择路径失败：${errText(e)}`);
    }
  }

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) { toast.err("请填写知识库名称"); return; }
    if (!draft.path.trim()) { toast.err("请选择知识库路径"); return; }
    setBusy(true);
    try {
      const r = await sendCommand("knowledge.save", {
        base: {
          id: draft.id,
          name: draft.name.trim(),
          path: draft.path.trim(),
          description: draft.description.trim(),
        },
      });
      const saved = (r.base && typeof r.base === "object") ? r.base as KnowledgeBase : null;
      toast.ok(`已保存知识库：${saved?.name || draft.name}`);
      await load(true);
      if (saved) {
        setDraft({
          id: saved.id, name: saved.name,
          path: saved.path, description: saved.description || "",
        });
        setEditing(true);
      }
    } catch (e) {
      toast.err(`保存知识库失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!draft?.id || !editing) return;
    const ok = await confirmOpen({
      title: "删除知识库？",
      message: `将删除「${draft.name || draft.id}」，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await sendCommand("knowledge.delete", { id: draft.id });
      toast.ok("已删除知识库");
      setDraft(null);
      setEditing(false);
      await load(true);
    } catch (e) {
      toast.err(`删除知识库失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} className="wf-pluginlib wf-mcplib" role="dialog" aria-modal="true">
        <div ref={headRef} className="wf-pluginlib__head" {...handleProps}>
          <div className="wf-pluginlib__heading"><FileText size={16} /> 知识库管理</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-pluginlib__body">
          <aside className="wf-pluginlib__side">
            <button className="wf-pluginlib__import" disabled={busy} onClick={startNew}>
              <Plus size={13} /> 新增知识库
            </button>
            <div className="wf-pluginlib__navtitle">已配置</div>
            {bases.length === 0 ? (
              <div className="wf-pluginlib__empty">
                {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : "暂无知识库"}
              </div>
            ) : bases.map((base) => (
              <button
                key={base.id}
                className={`wf-pluginlib__nav${editing && draft?.id === base.id ? " is-active" : ""}`}
                onClick={() => selectBase(base)}
              >
                <span>{base.name}</span>
                <em>{base.type === "file" ? "文件" : "文件夹"}</em>
              </button>
            ))}
          </aside>
          <section className="wf-pluginlib__main">
            {!draft ? (
              <div className="wf-pluginlib__empty">选择左侧知识库进行编辑，或点击「新增知识库」。</div>
            ) : (
              <div className="wf-mcpform">
                <label className="wf-mcpform__full">
                  <span>名称</span>
                  <input
                    className="wf-input wf-input--sm"
                    value={draft.name}
                    placeholder="例如 产品文档"
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
                <label className="wf-mcpform__full">
                  <span>路径</span>
                  <div className="wf-agent-knowledge__pick">
                    <input
                      className="wf-input wf-input--sm"
                      value={draft.path}
                      spellCheck={false}
                      placeholder="选择文件夹或文件"
                      onChange={(e) => patch({ path: e.target.value })}
                    />
                    <button type="button" className="wf-btn wf-btn--sm" disabled={busy} onClick={() => void pickPath("folder")}>
                      <FolderOpen size={13} /> 文件夹
                    </button>
                    <button type="button" className="wf-btn wf-btn--sm" disabled={busy} onClick={() => void pickPath("file")}>
                      <FileText size={13} /> 文件
                    </button>
                  </div>
                </label>
                <label className="wf-mcpform__full">
                  <span>说明（可选）</span>
                  <input
                    className="wf-input wf-input--sm"
                    value={draft.description}
                    onChange={(e) => patch({ description: e.target.value })}
                  />
                </label>
                <div className="wf-mcpform__actions">
                  <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
                    保存
                  </button>
                  {editing ? (
                    <button className="wf-btn danger" disabled={busy} onClick={() => void remove()}>
                      删除
                    </button>
                  ) : null}
                </div>
                <div className="wf-pluginlib__hint">
                  知识库仅用于本地文本检索，Agent 会在挂载的知识库范围内查询。
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

/** Agent 节点属性：模型配置 / 任务提示词 / 工作区 / 工具白名单 / 只读输出 */
/** 绑定/解绑全局 Agent 时备份与恢复的节点配置字段（绑定后节点只保留 prompt） */
const AGENT_INHERIT_KEYS = [
  "system_prompt", "model", "base_url", "api_key", "temperature", "max_tokens",
  "max_input_tokens", "reasoning_effort", "max_steps", "timeout", "tool_params",
  "tools", "knowledge", "knowledge_bases", "skills", "workspace",
] as const;

function AgentForm({ data, onChange }: {
  data: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const toast = useToast();
  // 全局 Agent 定义：节点可绑定后全量继承，解绑时恢复绑定前的节点配置
  const [agentProfiles, setAgentProfiles] = useState<Array<{ id: string; name: string }>>([]);
  const [agentListError, setAgentListError] = useState("");
  useEffect(() => {
    let canceled = false;
    void (async () => {
      try {
        const r = await sendCommand("agent.list", {});
        if (canceled) return;
        setAgentProfiles((Array.isArray(r.agents) ? r.agents : [])
          .map((raw) => {
            const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
            return { id: str(item.id), name: str(item.name) || "未命名 Agent" };
          })
          .filter((item) => item.id));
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
          <select
            className="wf-input wf-input--sm"
            value={boundAgentId}
            onChange={(e) => bindAgent(e.target.value)}
          >
            <option value="">不绑定（使用节点自己的配置）</option>
            {agentProfiles.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
            {boundAgentId && !agentProfiles.some((item) => item.id === boundAgentId) ? (
              <option value={boundAgentId}>已失效的 Agent（{boundAgentId}）</option>
            ) : null}
          </select>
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

  // 插件库：从「管理」直接打开，选中工具后加入当前节点的工具白名单
  const [pluginLibOpen, setPluginLibOpen] = useState(false);
  function addPluginToolFromLibrary(plugin: PluginMeta, tool: PluginTool) {
    const token = `plugin:${plugin.id}:${tool.name}`;
    const next = new Set(tools);
    next.add(token);
    onChange({ tools: [...next] });
    setPluginLibOpen(false);
  }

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
      {pluginLibOpen ? createPortal(
        <PluginLibraryModal onUse={addPluginToolFromLibrary} onClose={() => setPluginLibOpen(false)} />,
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
              <option value="">默认（不发送）</option>
              <option value="none">none（关闭思考）</option>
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
                <button type="button" className="wf-btn wf-btn--sm" onClick={() => setPluginLibOpen(true)}>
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

/** MCP 工具默认参数：按工具的 JSON Schema 生成表单 */
function McpDefaultsModal({ server, onClose }: {
  server: McpServer;
  onClose: () => void;
}) {
  const toast = useToast();
  const loadServers = useMcpStore((s) => s.load);
  const toolsMap = useMcpStore((s) => s.tools);
  const loadingMap = useMcpStore((s) => s.toolsLoading);
  const errorsMap = useMcpStore((s) => s.toolErrors);
  const loadTools = useMcpStore((s) => s.loadTools);
  const tools = toolsMap[server.id] ?? [];
  const [selected, setSelected] = useState("");
  const [values, setValues] = useState<Record<string, Record<string, unknown>>>(() => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [tool, raw] of Object.entries(server.tool_defaults ?? {})) {
      out[tool] = { ...raw };
    }
    return out;
  });
  const [busy, setBusy] = useState(false);

  useEffect(() => { void loadTools(server.id); }, [server.id, loadTools]);
  useEffect(() => {
    if (!selected && tools.length > 0) setSelected(tools[0].name);
  }, [tools, selected]);

  const tool = tools.find((t) => t.name === selected);
  const props = ((tool?.input_schema?.properties ?? {}) as Record<string, Record<string, unknown>>);
  const required = new Set(
    Array.isArray(tool?.input_schema?.required)
      ? (tool!.input_schema!.required as unknown[]).map(String) : [],
  );

  function setValue(field: string, value: unknown) {
    setValues((cur) => ({
      ...cur,
      [selected]: { ...(cur[selected] ?? {}), [field]: value },
    }));
  }

  function control(field: string, spec: Record<string, unknown>) {
    const raw = values[selected]?.[field];
    const type = str(spec.type);
    if (type === "boolean") {
      const current = raw === true || raw === "true" ? "true"
        : raw === false || raw === "false" ? "false" : "";
      return (
        <select className="wf-input wf-input--sm" value={current}
          onChange={(e) => setValue(field,
            e.target.value === "" ? "" : e.target.value === "true")}>
          <option value="">未设置</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }
    if (Array.isArray(spec.enum)) {
      return (
        <select className="wf-input wf-input--sm" value={str(raw)}
          onChange={(e) => setValue(field, e.target.value)}>
          <option value="">未设置</option>
          {spec.enum.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
        </select>
      );
    }
    if (type === "integer" || type === "number") {
      return (
        <input className="wf-input wf-input--sm" type="number"
          value={raw == null ? "" : String(raw)}
          placeholder="未设置"
          onChange={(e) => setValue(field,
            e.target.value === "" ? "" : Number(e.target.value))} />
      );
    }
    if (type === "object" || type === "array") {
      const text = raw == null ? ""
        : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
      return (
        <textarea className="wf-input wf-input--sm" rows={3} spellCheck={false}
          value={text}
          placeholder={type === "array" ? '["a", "b"]' : '{"key": "value"}'}
          onChange={(e) => setValue(field, e.target.value)} />
      );
    }
    return (
      <input className="wf-input wf-input--sm"
        value={raw == null ? "" : String(raw)}
        placeholder={str(spec.description) || "未设置"}
        onChange={(e) => setValue(field, e.target.value)} />
    );
  }

  async function save() {
    if (!selected) return;
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values[selected] ?? {})) {
      if (value === "" || value == null) continue;
      const type = str(props[key]?.type);
      if ((type === "object" || type === "array") && typeof value === "string") {
        try {
          payload[key] = JSON.parse(value);
        } catch {
          toast.err(`参数 ${key} 不是合法 JSON`);
          return;
        }
      } else {
        payload[key] = value;
      }
    }
    setBusy(true);
    try {
      await sendCommand("mcp.defaults.set", { id: server.id, tool: selected, values: payload });
      await loadServers(true);
      toast.ok(`已保存 ${selected} 的默认参数`);
      onClose();
    } catch (e) {
      toast.err(`保存默认参数失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="wf-defaults" role="dialog" aria-modal="true">
        <div className="wf-defaults__head">
          <div className="wf-defaults__title">工具默认参数 · {server.name}</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-field__hint">
          留空表示不预设；Agent 调用对应工具时会自动补充空缺参数。
        </div>
        <div className="wf-defaults__body">
          {loadingMap[server.id] ? (
            <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 读取工具列表…</div>
          ) : errorsMap[server.id] ? (
            <div className="wf-pluginlib__empty">读取工具失败：{errorsMap[server.id]}</div>
          ) : tools.length === 0 ? (
            <div className="wf-pluginlib__empty">该服务没有可用工具。</div>
          ) : (
            <>
              <label className="wf-field">
                <span className="wf-field__label">工具</span>
                <select className="wf-input wf-input--sm" value={selected}
                  onChange={(e) => setSelected(e.target.value)}>
                  {tools.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
                </select>
              </label>
              {tool?.description ? <div className="wf-field__hint">{tool.description}</div> : null}
              {Object.entries(props).length === 0 ? (
                <div className="wf-pluginlib__empty">该工具没有输入参数，无需配置。</div>
              ) : Object.entries(props).map(([field, spec]) => (
                <div className="wf-defaults__row" key={field}>
                  <span className="wf-defaults__label">
                    {field}{required.has(field) ? " *" : ""}
                  </span>
                  {control(field, spec)}
                  {spec.description ? <em>{String(spec.description)}</em> : null}
                </div>
              ))}
            </>
          )}
        </div>
        <div className="wf-defaults__actions">
          <button className="wf-btn" disabled={busy || !selected}
            onClick={() => setValues((cur) => ({ ...cur, [selected]: {} }))}>清空</button>
          <button className="wf-btn primary" disabled={busy || !selected} onClick={() => void save()}>
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** MCP 服务管理：配置 stdio / http 服务并测试工具列表 */
function McpManagerModal({ onClose, initialAdd }: { onClose: () => void; initialAdd?: boolean }) {
  const toast = useToast();
  const servers = useMcpStore((s) => s.servers);
  const loading = useMcpStore((s) => s.loading);
  const load = useMcpStore((s) => s.load);

  type Draft = {
    id: string; name: string; transport: "stdio" | "http"; description: string;
    timeout: number; command: string; argsText: string; envText: string;
    url: string; headersText: string;
    toolDefaults: Record<string, Record<string, unknown>>;
  };
  const emptyDraft = (): Draft => ({
    id: "", name: "", transport: "stdio", description: "", timeout: 60,
    command: "", argsText: "", envText: "", url: "", headersText: "",
    toolDefaults: {},
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testMsg, setTestMsg] = useState("");
  const [testTools, setTestTools] = useState<string[]>([]);
  const [defaultsTarget, setDefaultsTarget] = useState<McpServer | null>(null);

  // 模态框可拖拽：标题栏作为把手（项目统一使用 useDraggable）
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => {
    void load(true);
    if (initialAdd) startNew();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  function serverToDraft(server: McpServer): Draft {
    return {
      id: server.id,
      name: server.name,
      transport: server.transport === "http" ? "http" : "stdio",
      description: server.description || "",
      timeout: Number(server.timeout || 60),
      command: server.command || "",
      argsText: (server.args || []).join("\n"),
      envText: Object.entries(server.env || {}).map(([k, v]) => `${k}=${v}`).join("\n"),
      url: server.url || "",
      headersText: Object.entries(server.headers || {}).map(([k, v]) => `${k}=${v}`).join("\n"),
      toolDefaults: { ...(server.tool_defaults || {}) },
    };
  }

  function parseLines(text: string): string[] {
    return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  function parseMap(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of parseLines(text)) {
      const at = line.indexOf("=");
      if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    return out;
  }

  function startNew() {
    setDraft(emptyDraft());
    setEditing(false);
    setTestMsg("");
    setTestTools([]);
  }

  function selectServer(server: McpServer) {
    setDraft(serverToDraft(server));
    setEditing(true);
    setTestMsg("");
    setTestTools([]);
  }

  const patch = (value: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  async function save() {
    if (!draft) return;
    const id = draft.id.trim();
    if (!id) { toast.err("请填写服务 ID"); return; }
    const server: McpServer = {
      id,
      name: draft.name.trim() || id,
      transport: draft.transport,
      description: draft.description.trim(),
      timeout: Math.max(1, Math.trunc(Number(draft.timeout) || 60)),
      // 默认参数可能刚在子弹窗中更新，优先使用最新配置，避免旧 draft 覆盖
      tool_defaults: servers.find((s) => s.id === draft.id)?.tool_defaults ?? draft.toolDefaults,
      ...(draft.transport === "stdio"
        ? { command: draft.command.trim(), args: parseLines(draft.argsText), env: parseMap(draft.envText) }
        : { url: draft.url.trim(), headers: parseMap(draft.headersText) }),
    };
    setBusy(true);
    try {
      await sendCommand("mcp.save", { server });
      toast.ok(`已保存 MCP 服务：${server.name}`);
      await load(true);
      setDraft(serverToDraft(server));
      setEditing(true);
    } catch (e) {
      toast.err(`保存 MCP 服务失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!draft?.id || !editing) return;
    const ok = await confirmOpen({
      title: "删除 MCP 服务？",
      message: `将删除「${draft.name || draft.id}」的配置，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("mcp.delete", { id: draft.id });
      toast.ok("已删除 MCP 服务");
      setDraft(null);
      setEditing(false);
      setTestMsg("");
      setTestTools([]);
      await load(true);
    } catch (e) {
      toast.err(`删除 MCP 服务失败：${errText(e)}`);
    }
  }

  async function test() {
    if (!draft?.id) { toast.err("请先保存服务再测试"); return; }
    setBusy(true);
    setTestMsg("");
    setTestTools([]);
    try {
      const r = await sendCommand("mcp.tools", { id: draft.id });
      const tools = Array.isArray(r.tools) ? r.tools as { name?: string }[] : [];
      setTestMsg(`连接成功，共 ${Number(r.count) || tools.length} 个工具`);
      setTestTools(tools.map((t) => String(t.name || "")).filter(Boolean));
    } catch (e) {
      setTestMsg(`连接失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} className="wf-pluginlib wf-mcplib" role="dialog" aria-modal="true">
        <div ref={headRef} className="wf-pluginlib__head" {...handleProps}>
          <div className="wf-pluginlib__heading"><Wrench size={16} /> MCP 服务</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-pluginlib__body">
          <aside className="wf-pluginlib__side">
            <button className="wf-pluginlib__import" disabled={busy} onClick={startNew}>
              <Plus size={13} /> 新增服务
            </button>
            <div className="wf-pluginlib__navtitle">已配置</div>
            {servers.length === 0 ? (
              <div className="wf-pluginlib__empty">
                {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : "暂无服务"}
              </div>
            ) : servers.map((server) => (
              <button
                key={server.id}
                className={`wf-pluginlib__nav${editing && draft?.id === server.id ? " is-active" : ""}`}
                onClick={() => selectServer(server)}
              >
                <span>{server.name}</span>
                <em>{server.transport === "http" ? "HTTP" : "stdio"}</em>
              </button>
            ))}
          </aside>
          <section className="wf-pluginlib__main">
            {!draft ? (
              <div className="wf-pluginlib__empty">选择左侧服务进行编辑，或点击「新增服务」。</div>
            ) : (
              <div className="wf-mcpform">
                <div className="wf-mcpform__grid">
                  <label>
                    <span>服务 ID</span>
                    <input className="wf-input wf-input--sm" value={draft.id} spellCheck={false}
                      disabled={editing}
                      placeholder="字母/数字/下划线/短横线"
                      onChange={(e) => patch({ id: e.target.value })} />
                  </label>
                  <label>
                    <span>名称</span>
                    <input className="wf-input wf-input--sm" value={draft.name}
                      placeholder="显示名称"
                      onChange={(e) => patch({ name: e.target.value })} />
                  </label>
                  <label>
                    <span>传输方式</span>
                    <select className="wf-input wf-input--sm" value={draft.transport}
                      onChange={(e) => patch({ transport: e.target.value === "http" ? "http" : "stdio" })}>
                      <option value="stdio">stdio（本地进程）</option>
                      <option value="http">HTTP（Streamable）</option>
                    </select>
                  </label>
                  <label>
                    <span>超时（秒）</span>
                    <input className="wf-input wf-input--sm" type="number" min={1} max={600}
                      value={draft.timeout}
                      onChange={(e) => patch({ timeout: Number(e.target.value) })} />
                  </label>
                </div>
                {draft.transport === "stdio" ? (
                  <>
                    <label className="wf-mcpform__full">
                      <span>启动命令</span>
                      <input className="wf-input wf-input--sm" value={draft.command} spellCheck={false}
                        placeholder="例如 npx / uvx / python"
                        onChange={(e) => patch({ command: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>启动参数（每行一个）</span>
                      <textarea className="wf-input wf-input--sm" rows={3} value={draft.argsText}
                        spellCheck={false}
                        placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:/docs"}
                        onChange={(e) => patch({ argsText: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>环境变量（每行 KEY=VALUE）</span>
                      <textarea className="wf-input wf-input--sm" rows={2} value={draft.envText}
                        spellCheck={false}
                        onChange={(e) => patch({ envText: e.target.value })} />
                    </label>
                  </>
                ) : (
                  <>
                    <label className="wf-mcpform__full">
                      <span>服务地址</span>
                      <input className="wf-input wf-input--sm" value={draft.url} spellCheck={false}
                        placeholder="https://example.com/mcp"
                        onChange={(e) => patch({ url: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>请求头（每行 KEY=VALUE）</span>
                      <textarea className="wf-input wf-input--sm" rows={2} value={draft.headersText}
                        spellCheck={false}
                        placeholder="Authorization=Bearer ..."
                        onChange={(e) => patch({ headersText: e.target.value })} />
                    </label>
                  </>
                )}
                <label className="wf-mcpform__full">
                  <span>说明（可选）</span>
                  <input className="wf-input wf-input--sm" value={draft.description}
                    onChange={(e) => patch({ description: e.target.value })} />
                </label>
                <div className="wf-mcpform__actions">
                  <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
                    保存
                  </button>
                  <button className="wf-btn" disabled={busy || !editing} onClick={() => void test()}>
                    {busy ? "处理中…" : "测试连接"}
                  </button>
                  {editing ? (
                    <button className="wf-btn" disabled={busy} onClick={() => {
                      const target = servers.find((s) => s.id === draft.id);
                      if (!target) {
                        toast.err("请先保存服务再配置默认参数");
                        return;
                      }
                      setDefaultsTarget(target);
                    }}>
                      参数默认值
                    </button>
                  ) : null}
                  {editing ? (
                    <button className="wf-btn danger" disabled={busy} onClick={() => void remove()}>
                      删除
                    </button>
                  ) : null}
                </div>
                {testMsg ? <div className="wf-mcpform__result">{testMsg}</div> : null}
                {testTools.length ? (
                  <div className="wf-mcpform__tools">
                    {testTools.map((name) => <span key={name}>{name}</span>)}
                  </div>
                ) : null}
                <div className="wf-pluginlib__hint">
                  stdio 服务会以当前用户权限启动本地进程，请只配置可信来源。
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
    {defaultsTarget ? (
      <McpDefaultsModal server={defaultsTarget} onClose={() => setDefaultsTarget(null)} />
    ) : null}
    </>
  );
}

/** 子 Agent 管理：全局配置（config/subagents.json），Agent 节点只保存 ID 引用 */
function SubagentManagerModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const subagents = useSubagentStore((s) => s.subagents);
  const loading = useSubagentStore((s) => s.loading);
  const load = useSubagentStore((s) => s.load);

  // 与主 Agent 属性面板共用同一套数据源与选择器
  const plugins = usePluginStore((s) => s.plugins);
  const pluginsLoading = usePluginStore((s) => s.loading);
  const pluginsLoaded = usePluginStore((s) => s.loaded);
  const loadPlugins = usePluginStore((s) => s.load);
  const mcpServers = useMcpStore((s) => s.servers);
  const mcpServersLoading = useMcpStore((s) => s.loading);
  const mcpTools = useMcpStore((s) => s.tools);
  const mcpToolErrors = useMcpStore((s) => s.toolErrors);
  const mcpToolsLoading = useMcpStore((s) => s.toolsLoading);
  const loadMcp = useMcpStore((s) => s.load);
  const loadMcpTools = useMcpStore((s) => s.loadTools);
  const kbBases = useKnowledgeStore((s) => s.bases);
  const kbLoading = useKnowledgeStore((s) => s.loading);
  const kbLoaded = useKnowledgeStore((s) => s.loaded);
  const loadKb = useKnowledgeStore((s) => s.load);
  const skills = useSkillStore((s) => s.skills);
  const skillsLoading = useSkillStore((s) => s.loading);
  const skillsLoaded = useSkillStore((s) => s.loaded);
  const loadSkills = useSkillStore((s) => s.load);

  type Draft = {
    id: string; name: string; description: string;
    system_prompt: string; prompt: string;
    model: string; base_url: string; api_key: string;
    temperature: string; max_input_tokens: string; max_tokens: string;
    reasoning_effort: string; max_steps: string; timeout: string;
    tools_mode: "inherit" | "custom";
    tools: string[]; toolParams: Record<string, Record<string, unknown>>;
    knowledge: string[]; knowledgeBases: string[]; skills: string[];
    workspace: string;
  };
  const emptyDraft = (): Draft => ({
    id: "", name: "", description: "", system_prompt: "", prompt: "",
    model: "", base_url: "", api_key: "",
    temperature: "", max_input_tokens: "", max_tokens: "",
    reasoning_effort: "", max_steps: "", timeout: "",
    tools_mode: "inherit", tools: [], toolParams: {},
    knowledge: [], knowledgeBases: [], skills: [], workspace: "",
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [optimize, setOptimize] = useState<{
    kind: PromptOptimizeKind; title: string; text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [paramOpen, setParamOpen] = useState<Record<string, boolean>>({});
  const [mcpOpen, setMcpOpen] = useState(false);
  const [kbOpen, setKbOpen] = useState(false);
  const [pluginLibOpen, setPluginLibOpen] = useState(false);
  const [skillLibOpen, setSkillLibOpen] = useState(false);

  // 模态框可拖拽：标题栏作为把手
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => { void load(true); }, [load]);
  useEffect(() => { void loadPlugins(); }, [loadPlugins]);
  useEffect(() => { void loadMcp(); }, [loadMcp]);
  useEffect(() => { void loadKb(); }, [loadKb]);
  useEffect(() => { void loadSkills(); }, [loadSkills]);

  // 已选 MCP 工具所在服务：打开配置时自动加载工具列表
  const draftTools = draft?.tools ?? [];
  const mcpServerIds = [...new Set(draftTools
    .filter((t) => t.startsWith("mcp:"))
    .map((t) => t.split(":")[1])
    .filter(Boolean))].join(",");
  useEffect(() => {
    for (const id of mcpServerIds.split(",").filter(Boolean)) {
      if (!mcpTools[id]) void loadMcpTools(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcpServerIds]);

  function toDraft(item: SubagentConfig): Draft {
    return {
      id: item.id,
      name: item.name || "",
      description: item.description || "",
      system_prompt: item.system_prompt || "",
      prompt: item.prompt || "",
      model: item.model || "",
      base_url: item.base_url || "",
      api_key: item.api_key || "",
      temperature: item.temperature == null ? "" : String(item.temperature),
      max_input_tokens: item.max_input_tokens == null ? "" : String(item.max_input_tokens),
      max_tokens: item.max_tokens == null ? "" : String(item.max_tokens),
      reasoning_effort: item.reasoning_effort || "",
      max_steps: item.max_steps == null ? "" : String(item.max_steps),
      timeout: item.timeout == null ? "" : String(item.timeout),
      tools_mode: item.tools_mode === "custom" ? "custom" : "inherit",
      tools: [...(item.tools || [])],
      toolParams: { ...(item.tool_params || {}) },
      knowledge: [...(item.knowledge || [])],
      knowledgeBases: [...(item.knowledge_bases || [])],
      skills: [...(item.skills || [])],
      workspace: item.workspace || "",
    };
  }

  const patch = (value: Partial<Draft>) =>
    setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  function startNew() {
    setOptimize(null);
    setDraft(emptyDraft());
    setEditing(false);
  }

  function selectItem(item: SubagentConfig) {
    setOptimize(null);
    setDraft(toDraft(item));
    setEditing(true);
  }

  async function save() {
    if (!draft) return;
    const id = draft.id.trim();
    if (!id) { toast.err("请填写子 Agent ID"); return; }
    const payload = {
      id,
      name: draft.name.trim() || id,
      description: draft.description.trim(),
      system_prompt: draft.system_prompt,
      prompt: draft.prompt,
      model: draft.model.trim(),
      base_url: draft.base_url.trim(),
      api_key: draft.api_key.trim(),
      temperature: draft.temperature === "" ? null : Number(draft.temperature),
      max_input_tokens: draft.max_input_tokens === ""
        ? null : Math.max(0, Math.trunc(Number(draft.max_input_tokens) || 0)),
      max_tokens: draft.max_tokens === ""
        ? null : Math.max(1, Math.trunc(Number(draft.max_tokens) || 1)),
      reasoning_effort: draft.reasoning_effort,
      max_steps: draft.max_steps === ""
        ? 20 : Math.max(1, Math.trunc(Number(draft.max_steps) || 1)),
      timeout: draft.timeout === ""
        ? 300 : Math.max(1, Math.trunc(Number(draft.timeout) || 1)),
      tools_mode: draft.tools_mode,
      // 继承模式下后端会忽略 tools，但保留自定义选择，方便切回时恢复
      tools: draft.tools,
      tool_params: draft.toolParams,
      knowledge: draft.knowledge,
      knowledge_bases: draft.knowledgeBases,
      skills: draft.skills,
      workspace: draft.workspace.trim(),
    };
    setBusy(true);
    try {
      const r = await sendCommand("subagent.save", { subagent: payload });
      toast.ok(`已保存子 Agent：${payload.name}`);
      await load(true);
      const saved = (r as { subagent?: SubagentConfig }).subagent;
      if (saved) setDraft(toDraft(saved));
      setEditing(true);
    } catch (e) {
      toast.err(`保存子 Agent 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!draft?.id || !editing) return;
    const ok = await confirmOpen({
      title: "删除子 Agent？",
      message: `将删除「${draft.name || draft.id}」的配置，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("subagent.delete", { id: draft.id });
      toast.ok("已删除子 Agent");
      setDraft(null);
      setEditing(false);
      await load(true);
    } catch (e) {
      toast.err(`删除子 Agent 失败：${errText(e)}`);
    }
  }

  async function pickWorkspace() {
    try {
      const r = await sendCommand(
        "dialog.pick_folder", { title: "选择子 Agent 工作区" }, 600000);
      const path = str(r.path);
      if (path) patch({ workspace: path });
    } catch (e) {
      toast.err(`选择工作区失败：${errText(e)}`);
    }
  }

  function toggleTool(value: string, checked: boolean) {
    if (!draft) return;
    const next = new Set(draft.tools);
    if (checked) next.add(value); else next.delete(value);
    const nextPatch: Partial<Draft> = { tools: [...next] };
    if (!checked && draft.toolParams[value]) {
      const rest = { ...draft.toolParams };
      delete rest[value];
      nextPatch.toolParams = rest;
    }
    patch(nextPatch);
  }

  function setToolParam(token: string, field: string, value: unknown) {
    if (!draft) return;
    patch({
      toolParams: {
        ...draft.toolParams,
        [token]: { ...(draft.toolParams[token] ?? {}), [field]: value },
      },
    });
  }

  function resetToolParams(token: string) {
    if (!draft) return;
    const rest = { ...draft.toolParams };
    delete rest[token];
    patch({ toolParams: rest });
  }

  async function toggleMcpServer(server: McpServer, checked: boolean) {
    if (!draft) return;
    const prefix = `mcp:${server.id}:`;
    if (!checked) {
      patch({ tools: draft.tools.filter((t) => !t.startsWith(prefix)) });
      return;
    }
    const list = mcpTools[server.id] ?? await loadMcpTools(server.id);
    if (list.length === 0) return;
    const next = new Set(draft.tools);
    for (const tool of list) next.add(`${prefix}${tool.name}`);
    patch({ tools: [...next] });
  }

  function addPluginToolFromLibrary(plugin: PluginMeta, tool: PluginTool) {
    if (!draft) return;
    const token = `plugin:${plugin.id}:${tool.name}`;
    patch({ tools: [...new Set([...draft.tools, token])] });
    setPluginLibOpen(false);
  }

  function toggleKb(id: string, checked: boolean) {
    if (!draft) return;
    const next = new Set(draft.knowledgeBases);
    if (checked) next.add(id); else next.delete(id);
    patch({ knowledgeBases: [...next] });
  }

  function toggleSkill(id: string, checked: boolean) {
    if (!draft) return;
    const next = new Set(draft.skills);
    if (checked) next.add(id); else next.delete(id);
    patch({ skills: [...next] });
  }

  function removeKnowledgePath(path: string) {
    if (!draft) return;
    patch({ knowledge: draft.knowledge.filter((p) => p !== path) });
  }

  const selectedTools = new Set(draftTools);
  const selectedPluginTools = draftTools
    .filter((t) => t.startsWith("plugin:"))
    .map((token) => {
      const parts = token.split(":");
      const pluginId = parts[1] || "";
      const toolName = parts.slice(2).join(":");
      const plugin = plugins.find((p) => p.id === pluginId);
      const tool = plugin?.tools.find((t) => t.name === toolName);
      return { token, pluginId, toolName, plugin, tool };
    });
  const selectedMcpServerIds = new Set(
    mcpServers
      .filter((server) => draftTools.some((t) => t.startsWith(`mcp:${server.id}:`)))
      .map((server) => server.id),
  );
  const selectedMcpServers = mcpServers.filter((server) => selectedMcpServerIds.has(server.id));
  const selectedKbIds = new Set(draft?.knowledgeBases ?? []);
  const selectedSkillIds = new Set(draft?.skills ?? []);

  return (
    <>
    {mcpOpen ? createPortal(
      <McpManagerModal onClose={() => setMcpOpen(false)} />,
      document.body,
    ) : null}
    {kbOpen ? createPortal(
      <KnowledgeManagerModal onClose={() => setKbOpen(false)} />,
      document.body,
    ) : null}
    {pluginLibOpen ? createPortal(
      <PluginLibraryModal onUse={addPluginToolFromLibrary}
        onClose={() => setPluginLibOpen(false)} />,
      document.body,
    ) : null}
    {skillLibOpen ? createPortal(
      <SkillLibraryModal onClose={() => setSkillLibOpen(false)} />,
      document.body,
    ) : null}
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} className="wf-pluginlib wf-mcplib" role="dialog" aria-modal="true">
        <div ref={headRef} className="wf-pluginlib__head" {...handleProps}>
          <div className="wf-pluginlib__heading"><Sparkles size={16} /> 子 Agent</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-pluginlib__body">
          <aside className="wf-pluginlib__side">
            <button className="wf-pluginlib__import" disabled={busy} onClick={startNew}>
              <Plus size={13} /> 新增子 Agent
            </button>
            <div className="wf-pluginlib__navtitle">已配置</div>
            {subagents.length === 0 ? (
              <div className="wf-pluginlib__empty">
                {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : "暂无子 Agent"}
              </div>
            ) : subagents.map((item) => (
              <button
                key={item.id}
                className={`wf-pluginlib__nav${editing && draft?.id === item.id ? " is-active" : ""}`}
                onClick={() => selectItem(item)}
              >
                <span>{item.name}</span>
                <em>{item.tools_mode === "custom" ? "自定义工具" : "继承工具"}</em>
              </button>
            ))}
          </aside>
          <section className="wf-pluginlib__main">
            {!draft ? (
              <div className="wf-pluginlib__empty">选择左侧子 Agent 进行编辑，或点击「新增子 Agent」。</div>
            ) : (
              <div className="wf-ai wf-subagent-form">
                {/* 基础 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">基础</div>
                  <div className="wf-ai-colhead"><span>参数</span><span>类型</span><span>值</span></div>
                  <div className="wf-ai-rows">
                    <AiRow name="id" label="ID" type="string" required>
                      <input className="wf-input wf-input--sm" value={draft.id} spellCheck={false}
                        disabled={editing}
                        placeholder="字母/数字/下划线/短横线"
                        onChange={(e) => patch({ id: e.target.value })} />
                    </AiRow>
                    <AiRow name="name" label="名称" type="string">
                      <ValueInput value={draft.name} placeholder="显示名称" showVars={false}
                        onChange={(v) => patch({ name: v })} />
                    </AiRow>
                    <AiRow name="description" label="说明" type="string">
                      <AiTextArea value={draft.description} showVars={false}
                        placeholder="描述该子 Agent 擅长什么（会展示给主 Agent）"
                        rows={3}
                        onOptimize={() => setOptimize({
                          kind: "subagent_description", title: "说明",
                          text: draft.description,
                        })}
                        onChange={(v) => patch({ description: v })} />
                    </AiRow>
                    <AiRow name="tools_mode" label="工具来源" type="string">
                      <select className="wf-input wf-input--sm" value={draft.tools_mode}
                        onChange={(e) => patch({ tools_mode: e.target.value === "custom" ? "custom" : "inherit" })}>
                        <option value="inherit">继承主 Agent（不含子 Agent）</option>
                        <option value="custom">自定义白名单</option>
                      </select>
                    </AiRow>
                  </div>
                  <div className="wf-field__hint">ID 保存后不可修改；说明会作为工具用途描述暴露给主 Agent。</div>
                </section>

                {/* 模型 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">模型</div>
                  <div className="wf-ai-colhead"><span>参数</span><span>类型</span><span>值</span></div>
                  <div className="wf-ai-rows">
                    <AiRow name="model" label="模型" type="string">
                      <ValueInput value={draft.model} placeholder="留空继承主 Agent" showVars={false}
                        onChange={(v) => patch({ model: v })} />
                    </AiRow>
                    <AiRow name="base_url" label="接口地址" type="string">
                      <ValueInput value={draft.base_url} placeholder="留空继承主 Agent" showVars={false}
                        onChange={(v) => patch({ base_url: v })} />
                    </AiRow>
                    <AiRow name="api_key" label="API Key" type="string">
                      <ValueInput value={draft.api_key} placeholder="留空继承主 Agent" showVars={false}
                        onChange={(v) => patch({ api_key: v })} />
                    </AiRow>
                    <AiRow name="temperature" label="温度" type="number">
                      <input className="wf-input wf-input--sm" type="number" min={0} max={2} step={0.1}
                        value={draft.temperature}
                        placeholder="留空继承"
                        onChange={(e) => patch({ temperature: e.target.value })} />
                    </AiRow>
                    <AiRow name="max_input_tokens" label="最大输入" type="integer">
                      <input className="wf-input wf-input--sm" type="number" min={0} step={1024}
                        value={draft.max_input_tokens}
                        placeholder="0 = 不限制；留空继承"
                        onChange={(e) => patch({ max_input_tokens: e.target.value })} />
                    </AiRow>
                    <AiRow name="max_tokens" label="最大输出" type="integer">
                      <input className="wf-input wf-input--sm" type="number" min={1} step={128}
                        value={draft.max_tokens}
                        placeholder="留空继承"
                        onChange={(e) => patch({ max_tokens: e.target.value })} />
                    </AiRow>
                    <AiRow name="reasoning_effort" label="思考等级" type="string">
                      <select className="wf-input wf-input--sm" value={draft.reasoning_effort}
                        onChange={(e) => patch({ reasoning_effort: e.target.value })}>
                        <option value="">默认（继承主 Agent）</option>
                        <option value="none">none（关闭思考）</option>
                        <option value="minimal">minimal（最少量）</option>
                        <option value="low">low（低）</option>
                        <option value="medium">medium（中）</option>
                        <option value="high">high（高）</option>
                        <option value="xhigh">xhigh（极高）</option>
                        <option value="max">max（最大）</option>
                      </select>
                    </AiRow>
                    <AiRow name="max_steps" label="最大步数" type="integer">
                      <input className="wf-input wf-input--sm" type="number" min={1} step={1}
                        value={draft.max_steps}
                        placeholder="20"
                        onChange={(e) => patch({ max_steps: e.target.value })} />
                    </AiRow>
                    <AiRow name="timeout" label="超时（秒）" type="number">
                      <input className="wf-input wf-input--sm" type="number" min={1} step={10}
                        value={draft.timeout}
                        placeholder="300"
                        onChange={(e) => patch({ timeout: e.target.value })} />
                    </AiRow>
                  </div>
                  <div className="wf-field__hint">模型相关参数留空时继承主 Agent；最大输入为 0 表示不限制。</div>
                </section>

                {/* 任务 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">任务</div>
                  <div className="wf-ai-rows">
                    <AiRow name="system_prompt" label="系统提示词" type="string">
                      <AiTextArea value={draft.system_prompt}
                        placeholder="可选，约束子 Agent 的角色与输出"
                        rows={2}
                        showVars={false}
                        onOptimize={() => setOptimize({
                          kind: "subagent_system", title: "系统提示词",
                          text: draft.system_prompt,
                        })}
                        onChange={(v) => patch({ system_prompt: v })} />
                    </AiRow>
                    <AiRow name="prompt" label="任务前缀提示词" type="string">
                      <AiTextArea value={draft.prompt}
                        placeholder="每次调用时固定前置在任务之前"
                        rows={2}
                        showVars={false}
                        onOptimize={() => setOptimize({
                          kind: "subagent_prefix", title: "任务前缀提示词",
                          text: draft.prompt,
                        })}
                        onChange={(v) => patch({ prompt: v })} />
                    </AiRow>
                  </div>
                </section>

                {optimize ? (
                  <PromptOptimizeDialog
                    kind={optimize.kind}
                    title={optimize.title}
                    original={optimize.text}
                    context={{
                      name: draft.name || draft.id || "子 Agent",
                      model: draft.model,
                      tools: draft.tools.slice(0, 40),
                      knowledge: draft.knowledge.length ? "已配置" : "",
                      skills: draft.skills,
                      ...(optimize.kind === "subagent_description"
                        ? {
                            paired_system_prompt: draft.system_prompt,
                            paired_task_prompt: draft.prompt,
                          }
                        : optimize.kind === "subagent_system"
                          ? { paired_task_prompt: draft.prompt }
                          : { paired_system_prompt: draft.system_prompt }),
                    }}
                    onClose={() => setOptimize(null)}
                    onApply={(text) => {
                      if (optimize.kind === "subagent_description") {
                        patch({ description: text });
                      } else if (optimize.kind === "subagent_system") {
                        patch({ system_prompt: text });
                      } else {
                        patch({ prompt: text });
                      }
                    }}
                  />
                ) : null}

                {/* 工作区 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">工作区</div>
                  <div className="wf-ai-rows">
                    <AiRow name="workspace" label="目录" type="string">
                      <div className="wf-agent-knowledge__pick">
                        <ValueInput value={draft.workspace} showVars={false}
                          placeholder="留空共享主 Agent 工作区"
                          onChange={(v) => patch({ workspace: v })} />
                        <button type="button" className="wf-btn wf-btn--sm" disabled={busy}
                          onClick={() => void pickWorkspace()}>
                          <FolderOpen size={13} /> 选择
                        </button>
                      </div>
                    </AiRow>
                  </div>
                  <div className="wf-field__hint">留空时共享主 Agent 的工作区。</div>
                </section>

                {/* 工具白名单 */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">工具白名单 · 已选 {draft.tools.length}</div>
                  </div>
                  {draft.tools_mode === "inherit" ? (
                    <div className="wf-field__hint">
                      当前继承主 Agent 的工具（自动排除其他子 Agent）。切换「工具来源」为自定义后可单独配置。
                    </div>
                  ) : (
                    <>
                      <div className="wf-field__hint">勾选后子 Agent 才能在任务中调用对应工具；内置文件工具限制在工作区内。</div>
                      <div className="wf-agent-tools">
                        <div className="wf-agent-tools__group">
                          <div className="wf-agent-tools__title">内置工具</div>
                          {AGENT_BUILTIN_TOOLS.map((tool) => {
                            const value = `builtin:${tool.name}`;
                            return (
                              <label className="wf-agent-tool" key={value} title={tool.desc}>
                                <input type="checkbox" checked={selectedTools.has(value)}
                                  onChange={(e) => toggleTool(value, e.target.checked)} />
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
                                <input type="checkbox" checked={selectedTools.has(value)}
                                  onChange={(e) => toggleTool(value, e.target.checked)} />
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
                              <AgentPluginToolPicker plugins={plugins} selected={selectedTools}
                                loading={pluginsLoading} onToggle={toggleTool} />
                              <button type="button" className="wf-btn wf-btn--sm"
                                onClick={() => setPluginLibOpen(true)}>
                                <Settings size={13} /> 管理
                              </button>
                            </div>
                          </div>
                          {selectedPluginTools.length === 0 ? (
                            <div className="wf-agent-tools__empty">
                              {pluginsLoading ? "正在读取插件…" : "尚未添加插件工具"}
                            </div>
                          ) : selectedPluginTools.map(({ token, pluginId, toolName, plugin, tool }) => {
                            const missing = pluginsLoaded && (!plugin || !tool);
                            const fields = tool?.inputs ?? [];
                            const hasParams = !missing && fields.length > 0;
                            const defaults = savedDefaultsOf(plugin, tool);
                            const overrides = draft?.toolParams[token] ?? {};
                            const open = hasParams && Boolean(paramOpen[token]);
                            return (
                              <div className="wf-agent-pluginrow" key={token}>
                                <div className={"wf-agent-tool wf-agent-tool--selected" + (missing ? " is-missing" : "")}
                                  title={token}>
                                  {hasParams ? (
                                    <button type="button" className="wf-agent-tool__expand"
                                      title={open ? "收起参数" : "填写参数"}
                                      onClick={() => setParamOpen((cur) => ({ ...cur, [token]: !cur[token] }))}>
                                      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                    </button>
                                  ) : <span />}
                                  <span className="wf-agent-tool__name">
                                    {plugin ? plugin.name : pluginId} · {tool ? (tool.label || tool.name) : toolName}
                                  </span>
                                  <span className="wf-agent-tool__desc">
                                    {missing ? "插件或工具已失效" : (tool?.description || toolName)}
                                  </span>
                                  <button type="button" className="wf-agent-tool__del" title="移除"
                                    onClick={() => toggleTool(token, false)}>
                                    <X size={12} />
                                  </button>
                                </div>
                                {open ? (
                                  <div className="wf-agent-tool__params">
                                    <div className="wf-varlist wf-varlist--plugin">
                                      <div className="wf-varlist__headers">
                                        <span>字段</span><span>类型</span><span>取值</span>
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
                                            <ValueInput value={raw == null ? "" : String(raw)} showVars={false}
                                              placeholder={field.description || `请输入 ${field.label || field.name}`}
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
                                      <span>仅当前子 Agent 生效</span>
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
                    </>
                  )}
                </section>

                {/* MCP 服务 */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">
                      MCP 服务 · 已选 {draft.tools.filter((t) => t.startsWith("mcp:")).length}
                    </div>
                    {draft.tools_mode === "custom" ? (
                      <div className="wf-agent-tools__headactions">
                        <AgentMcpPicker servers={mcpServers} selected={selectedMcpServerIds}
                          loading={mcpServersLoading} toolsLoading={mcpToolsLoading}
                          onToggle={(server, checked) => void toggleMcpServer(server, checked)} />
                        <button type="button" className="wf-btn wf-btn--sm" onClick={() => setMcpOpen(true)}>
                          <Settings size={13} /> 管理
                        </button>
                      </div>
                    ) : null}
                  </div>
                  {draft.tools_mode === "inherit" ? (
                    <div className="wf-field__hint">
                      当前继承主 Agent 的 MCP 工具；切换「工具来源」为自定义后可单独配置。
                    </div>
                  ) : (
                    <>
                      <div className="wf-field__hint">
                        选择要启用的 MCP 服务；勾选服务会启用其全部工具，可再按需取消单个工具。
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
                              <button type="button" className="wf-agent-tools__load"
                                onClick={() => void loadMcpTools(server.id, Boolean(list))}>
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
                                  <input type="checkbox" checked={selectedTools.has(value)}
                                    onChange={(e) => toggleTool(value, e.target.checked)} />
                                  <span className="wf-agent-tool__name">{tool.name}</span>
                                  <span className="wf-agent-tool__desc">{tool.description || ""}</span>
                                </label>
                              );
                            })}
                          </div>
                        );
                      })}
                      </div>
                    </>
                  )}
                </section>

                {/* Skill */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">Skill · 已挂载 {draft.skills.length}</div>
                    <div className="wf-agent-tools__headactions">
                      <AgentSkillPicker skills={skills} selected={selectedSkillIds}
                        loading={skillsLoading} onToggle={toggleSkill} />
                      <button type="button" className="wf-btn wf-btn--sm" onClick={() => setSkillLibOpen(true)}>
                        <Settings size={13} /> 管理
                      </button>
                    </div>
                  </div>
                  <div className="wf-field__hint">
                    为空时继承主 Agent 的 Skill；系统提示词只注入技能概要，正文由子 Agent 按需加载。
                  </div>
                  <div className="wf-agent-knowledge">
                    {draft.skills.length === 0 ? (
                      <div className="wf-agent-tools__empty">未挂载 Skill</div>
                    ) : draft.skills.map((id) => {
                      const skill = skills.find((s) => s.id === id);
                      const missing = skillsLoaded && !skill;
                      return (
                        <div className={"wf-agent-knowledge__row" + (missing ? " is-missing" : "")}
                          key={id} title={skill?.description || id}>
                          <span className="wf-agent-knowledge__path">
                            {skill ? skill.name : `Skill 已失效（${id}）`}
                            {skill ? <em className="wf-agent-knowledge__sub">{skill.description || skill.category}</em> : null}
                          </span>
                          <button type="button" className="wf-agent-knowledge__del" title="移除"
                            onClick={() => toggleSkill(id, false)}>
                            <X size={12} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* 知识库 */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">
                      知识库 · 已挂载 {draft.knowledge.length + draft.knowledgeBases.length}
                    </div>
                    <div className="wf-agent-tools__headactions">
                      <AgentKnowledgePicker bases={kbBases} selected={selectedKbIds}
                        loading={kbLoading} onToggle={toggleKb} />
                      <button type="button" className="wf-btn wf-btn--sm" onClick={() => setKbOpen(true)}>
                        <Settings size={13} /> 管理
                      </button>
                    </div>
                  </div>
                  <div className="wf-field__hint">
                    为空时继承主 Agent 的知识库；子 Agent 会自动获得 knowledge_search 工具，只在这些范围内检索。
                  </div>
                  <div className="wf-agent-knowledge">
                    {draft.knowledgeBases.length === 0 && draft.knowledge.length === 0 ? (
                      <div className="wf-agent-tools__empty">未挂载知识库</div>
                    ) : (
                      <>
                        {draft.knowledgeBases.map((id) => {
                          const base = kbBases.find((b) => b.id === id);
                          const missing = kbLoaded && !base;
                          return (
                            <div className={"wf-agent-knowledge__row" + (missing ? " is-missing" : "")}
                              key={id} title={base?.path || id}>
                              <span className="wf-agent-knowledge__path">
                                {base ? base.name : `知识库已失效（${id}）`}
                                {base ? <em className="wf-agent-knowledge__sub">{base.path}</em> : null}
                              </span>
                              <button type="button" className="wf-agent-knowledge__del" title="移除"
                                onClick={() => toggleKb(id, false)}>
                                <X size={12} />
                              </button>
                            </div>
                          );
                        })}
                        {draft.knowledge.map((path) => (
                          <div className="wf-agent-knowledge__row" key={path} title={path}>
                            <span className="wf-agent-knowledge__path">
                              {path}
                              <em className="wf-agent-knowledge__sub">本地路径</em>
                            </span>
                            <button type="button" className="wf-agent-knowledge__del" title="移除"
                              onClick={() => removeKnowledgePath(path)}>
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                </section>

                {/* 输出 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">输出</div>
                  <div className="wf-ai-outputs">
                    {[
                      { name: "content", type: "string" },
                      { name: "model", type: "string" },
                      { name: "steps_count", type: "integer" },
                      { name: "truncated", type: "boolean" },
                      { name: "warnings", type: "array<string>" },
                    ].map((o) => (
                      <div className="wf-ai-output" key={o.name}>
                        <span className="wf-ai-output__name">{o.name}</span>
                        <span className="wf-ai-output__type">{o.type}</span>
                      </div>
                    ))}
                  </div>
                  <div className="wf-field__hint">
                    主 Agent 调用子 Agent 后只会拿到上述摘要；子 Agent 的 usage 会合并到主 Agent。
                  </div>
                </section>

                <div className="wf-mcpform__actions">
                  <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
                    保存
                  </button>
                  {editing ? (
                    <button className="wf-btn danger" disabled={busy} onClick={() => void remove()}>
                      删除
                    </button>
                  ) : null}
                </div>
                <div className="wf-pluginlib__hint">
                  子 Agent 会以独立上下文运行并把摘要返回主 Agent；默认继承主 Agent 工具，但不会自动获得其他子 Agent，避免意外递归。
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
    </>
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
          <div className="wf-props__hint">满足条件走「是」，否则走「否」。字符串值请写成 "文本"。</div>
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
    <div className="wf-ai-textarea">
      <textarea
        ref={ref}
        className="wf-input wf-textarea"
        rows={rows}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
      {onOptimize ? (
        <div className="wf-varwrap">
          <button
            type="button"
            className="wf-var-btn wf-ai-optimize"
            title={value.trim() ? "优化提示词" : "生成提示词"}
            onClick={onOptimize}
          >
            <Sparkles size={12} />
          </button>
        </div>
      ) : null}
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
                  <option value="">默认（不发送）</option>
                  <option value="none">none（关闭思考）</option>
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
function VarPickerBody({ groups, onPick, onClose }: {
  groups: VarGroup[];
  onPick: (token: string) => void;
  onClose: () => void;
}) {
  const scopeCtx = useContext(ScopeVarsContext);
  const [active, setActive] = useState("");
  const activeScope: "global" | "local" | null =
    active === "scope:global" ? "global" : active === "scope:local" ? "local" : null;
  const activeGroup = groups.find((g) => g.id === active);
  const scopeVars = activeScope === "global"
    ? scopeCtx.globals
    : activeScope === "local"
      ? scopeCtx.locals
      : [];
  const scopeLabel = activeScope === "global" ? "全局变量" : "局部变量";

  const scopeRow = (scope: "global" | "local", label: string) => (
    <div
      className={"wf-gemenu__row" + (active === `scope:${scope}` ? " is-active" : "")}
      onMouseEnter={() => setActive(`scope:${scope}`)}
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
      <div className="wf-gemenu__list">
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
            onMouseEnter={() => setActive(g.id)}
            onClick={() => setActive(g.id)}
          >
            <span className="wf-gemenu__dot" />
            <span className="wf-gemenu__label">{g.label}</span>
            <ChevronRight size={12} className="wf-gemenu__chev" />
          </div>
        ))}
      </div>
      {activeScope ? (
        <div className="wf-gemenu__flyout">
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
        <div className="wf-gemenu__flyout">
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
      left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: Math.min(r.bottom + 4, window.innerHeight - 312),
    };
  });

  const menu = (
    <div ref={menuRef} className="wf-varmenu" style={{ left: pos.left, top: pos.top }} role="menu">
      <VarPickerBody groups={groups} onPick={(t) => { onPick(t); setOpen(false); }} onClose={() => setOpen(false)} />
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
      <VarPickerBody groups={groups} onPick={(t) => { onPick(t); setOpen(false); }} onClose={() => setOpen(false)} />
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
function pluginIconUrl(path: string): string {
  return apiUrl(`/api/local-file?path=${encodeURIComponent(path)}&token=${encodeURIComponent(bridgeToken())}`);
}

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

const MARKET_TABS: Array<[MarketTab, string]> = [
  ["hot", "热门"], ["trending", "趋势"], ["featured", "精选"], ["newest", "最新"],
];

function formatCount(value: number): string {
  if (!value) return "0";
  if (value >= 10000) return `${(value / 10000).toFixed(1)}万`;
  return String(value);
}

/** Skill 库：本地 Skill 编辑 + SkillHub 社区安装 */
function SkillLibraryModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const skills = useSkillStore((s) => s.skills);
  const loading = useSkillStore((s) => s.loading);
  const load = useSkillStore((s) => s.load);

  type Draft = {
    id: string; name: string; description: string;
    category: string; version: string; author: string; body: string; create: boolean;
  };
  const emptyDraft = (): Draft => ({
    id: "", name: "", description: "", category: "未分类",
    version: "1.0.0", author: "本地用户", body: "", create: true,
  });
  const toDraft = (detail: SkillDetail): Draft => ({
    id: detail.id,
    name: detail.name,
    description: detail.description || "",
    category: detail.category || "未分类",
    version: detail.version || "1.0.0",
    author: detail.author || "本地用户",
    body: detail.content || "",
    create: false,
  });

  const [view, setView] = useState<"local" | "market">("local");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState<"zip" | "folder" | null>(null);

  const [marketTab, setMarketTab] = useState<MarketTab>("hot");
  const [marketQuery, setMarketQuery] = useState("");
  const [marketSkills, setMarketSkills] = useState<MarketSkill[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState("");
  const [marketSelected, setMarketSelected] = useState<MarketSkill | null>(null);
  const [installing, setInstalling] = useState(false);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => { void load(true); }, [load]);

  useEffect(() => {
    if (view !== "market") return;
    let cancelled = false;
    const keyword = marketQuery.trim();
    const run = async () => {
      setMarketLoading(true);
      setMarketError("");
      try {
        const list = keyword
          ? await searchSkillMarket(keyword, 40)
          : await listSkillMarket(marketTab);
        if (cancelled) return;
        setMarketSkills(list);
        setMarketSelected((cur) => {
          if (!cur) return list[0] ?? null;
          return list.find((s) => s.slug === cur.slug && s.namespace === cur.namespace)
            ?? list[0] ?? null;
        });
      } catch (e) {
        if (cancelled) return;
        setMarketSkills([]);
        setMarketSelected(null);
        setMarketError(`加载社区失败：${errText(e)}`);
      } finally {
        if (!cancelled) setMarketLoading(false);
      }
    };
    const timer = setTimeout(() => void run(), keyword ? 300 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [view, marketTab, marketQuery]);

  const patch = (value: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  const keyword = query.trim().toLowerCase();
  const visible = skills.filter((skill) => {
    if (!keyword) return true;
    return [skill.name, skill.id, skill.description, skill.category, skill.author]
      .filter(Boolean).join(" ").toLowerCase().includes(keyword);
  });

  async function selectSkill(skill: SkillMeta) {
    setBusy(true);
    try {
      const r = await sendCommand("skill.get", { id: skill.id });
      setDraft(toDraft(r.skill as SkillDetail));
    } catch (e) {
      toast.err(`读取 Skill 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function doImport(kind: "zip" | "folder") {
    setImporting(kind);
    try {
      const picked = await sendCommand(
        kind === "zip" ? "dialog.pick_file" : "dialog.pick_folder",
        { title: kind === "zip" ? "选择 Skill zip 包" : "选择 Skill 文件夹" }, 600000);
      const path = str(picked.path);
      if (!path) return;
      const result = await sendCommand("skill.import", { path });
      const detail = result.skill as SkillDetail | undefined;
      toast.ok(`已导入 Skill：${detail?.name || path}`);
      await load(true);
      if (detail) setDraft(toDraft(detail));
    } catch (e) {
      toast.err(`导入 Skill 失败：${errText(e)}`);
    } finally {
      setImporting(null);
    }
  }

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) { toast.err("请填写 Skill 名称"); return; }
    if (!draft.id.trim()) { toast.err("请填写 Skill ID"); return; }
    if (!draft.body.trim()) { toast.err("请填写 Skill 指令正文"); return; }
    setBusy(true);
    try {
      const r = await sendCommand("skill.save", {
        skill: {
          id: draft.id.trim(),
          name: draft.name.trim(),
          description: draft.description.trim(),
          category: draft.category.trim(),
          version: draft.version.trim(),
          author: draft.author.trim(),
          body: draft.body,
          create: draft.create,
        },
      });
      const detail = r.skill as SkillDetail | undefined;
      toast.ok(`已保存 Skill：${detail?.name || draft.name}`);
      await load(true);
      if (detail) setDraft(toDraft(detail));
    } catch (e) {
      toast.err(`保存 Skill 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!draft || draft.create) return;
    const ok = await confirmOpen({
      title: "删除 Skill？",
      message: `将删除「${draft.name || draft.id}」，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await sendCommand("skill.delete", { id: draft.id });
      toast.ok("已删除 Skill");
      setDraft(null);
      await load(true);
    } catch (e) {
      toast.err(`删除 Skill 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function installFromMarket(item: MarketSkill) {
    const existing = skills.find((s) => s.id === item.id);
    if (existing) {
      const updating = existing.version !== item.version;
      const ok = await confirmOpen({
        title: updating ? "更新 Skill？" : "重新安装 Skill？",
        message: `本地已存在「${existing.name}」v${existing.version}，将下载 v${item.version || "-"} 并覆盖。`,
        confirmText: updating ? "更新" : "覆盖安装",
      });
      if (!ok) return;
    }
    setInstalling(true);
    try {
      const detail = await installSkillMarket({
        slug: item.slug,
        namespace: item.namespace,
        version: item.version,
        force: Boolean(existing),
        name: item.name,
        summary: item.description,
        author: item.author,
        homepage: item.homepage,
        requires_api_key: item.requires_api_key,
      });
      toast.ok(`已安装：${detail?.name || item.name}`);
      await load(true);
    } catch (e) {
      toast.err(`安装 Skill 失败：${errText(e)}`);
    } finally {
      setInstalling(false);
    }
  }

  const installedEntry = marketSelected
    ? skills.find((s) => s.id === marketSelected.id)
    : undefined;

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} className="wf-pluginlib wf-mcplib" role="dialog" aria-modal="true">
        <div ref={headRef} className="wf-pluginlib__head" {...handleProps}>
          <div className="wf-pluginlib__heading"><Sparkles size={16} /> Skill 库</div>
          <div className="wf-pluginlib__headtabs">
            <button className={`wf-pluginlib__headtab${view === "local" ? " is-active" : ""}`}
              onClick={() => setView("local")}>已配置</button>
            <button className={`wf-pluginlib__headtab${view === "market" ? " is-active" : ""}`}
              onClick={() => setView("market")}>社区</button>
          </div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-pluginlib__body">
          {view === "local" ? (
            <>
              <aside className="wf-pluginlib__side">
                <div className="wf-pluginlib__search">
                  <Search size={13} />
                  <input value={query} placeholder="搜索 Skill…" spellCheck={false}
                    onChange={(e) => setQuery(e.target.value)} />
                </div>
                <button className="wf-pluginlib__import" disabled={busy} onClick={() => setDraft(emptyDraft())}>
                  <Plus size={13} /> 新建 Skill
                </button>
                <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("zip")}>
                  {importing === "zip" ? <Loader2 size={13} className="spin" /> : <FileArchive size={13} />} 导入 zip 包
                </button>
                <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("folder")}>
                  {importing === "folder" ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />} 导入文件夹
                </button>
                <a className="wf-pluginlib__import" href={apiUrl("/api/skill-template.zip")}
                  download="daybreak-deck-skill-template.zip" title="下载包含 SKILL.md 的 Skill 模板">
                  <Download size={13} /> 下载模板
                </a>
                <div className="wf-pluginlib__navtitle">已配置</div>
                {visible.length === 0 ? (
                  <div className="wf-pluginlib__empty">
                    {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : (skills.length === 0 ? "暂无 Skill" : "没有匹配的 Skill")}
                  </div>
                ) : visible.map((skill) => (
                  <button
                    key={skill.id}
                    className={`wf-pluginlib__nav${!draft?.create && draft?.id === skill.id ? " is-active" : ""}`}
                    onClick={() => void selectSkill(skill)}
                  >
                    <span>{skill.name}</span>
                    <em>{skill.market ? "社区" : skill.category}</em>
                  </button>
                ))}
              </aside>
              <section className="wf-pluginlib__main">
                {!draft ? (
                  <div className="wf-pluginlib__empty">选择左侧 Skill 进行编辑，或点击「新建 Skill」。</div>
                ) : (
                  <div className="wf-mcpform">
                    <div className="wf-mcpform__grid">
                      <label>
                        <span>名称</span>
                        <input className="wf-input wf-input--sm" value={draft.name}
                          placeholder="例如 代码审查规范"
                          onChange={(e) => patch({ name: e.target.value })} />
                      </label>
                      <label>
                        <span>ID</span>
                        <input className="wf-input wf-input--sm" value={draft.id} spellCheck={false}
                          placeholder="例如 code-review" disabled={!draft.create}
                          onChange={(e) => patch({ id: e.target.value })} />
                      </label>
                    </div>
                    <div className="wf-mcpform__grid">
                      <label>
                        <span>分类</span>
                        <input className="wf-input wf-input--sm" value={draft.category}
                          onChange={(e) => patch({ category: e.target.value })} />
                      </label>
                      <label>
                        <span>版本</span>
                        <input className="wf-input wf-input--sm" value={draft.version}
                          onChange={(e) => patch({ version: e.target.value })} />
                      </label>
                    </div>
                    <label className="wf-mcpform__full">
                      <span>描述</span>
                      <input className="wf-input wf-input--sm" value={draft.description}
                        placeholder="说明该 Skill 适用的场景与触发条件"
                        onChange={(e) => patch({ description: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>作者</span>
                      <input className="wf-input wf-input--sm" value={draft.author}
                        onChange={(e) => patch({ author: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>指令正文（Markdown）</span>
                      <textarea className="wf-input" rows={14} value={draft.body} spellCheck={false}
                        placeholder="写下给 Agent 的领域知识、操作规程或输出要求"
                        onChange={(e) => patch({ body: e.target.value })} />
                    </label>
                    <div className="wf-mcpform__actions">
                      <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
                        保存
                      </button>
                      {!draft.create ? (
                        <button className="wf-btn danger" disabled={busy} onClick={() => void remove()}>
                          删除
                        </button>
                      ) : null}
                    </div>
                    <div className="wf-pluginlib__hint">
                      Skill 仅作为提示词注入 Agent，不会执行目录中的脚本；ZIP 包根目录需包含 SKILL.md。
                      {draft && !draft.create && skills.find((s) => s.id === draft.id)?.market ? " 该 Skill 来自 SkillHub 社区。" : ""}
                    </div>
                  </div>
                )}
              </section>
            </>
          ) : (
            <>
              <aside className="wf-pluginlib__side wf-pluginlib__side--market">
                <div className="wf-pluginlib__search">
                  <Search size={13} />
                  <input value={marketQuery} placeholder="搜索社区 Skill…" spellCheck={false}
                    onChange={(e) => setMarketQuery(e.target.value)} />
                </div>
                <div className="wf-pluginlib__navtitle">榜单</div>
                <div className="wf-market-tabs">
                  {MARKET_TABS.map(([key, label]) => (
                    <button
                      key={key}
                      className={`wf-market-tab${!marketQuery.trim() && marketTab === key ? " is-active" : ""}`}
                      onClick={() => { setMarketQuery(""); setMarketTab(key); }}
                    >{label}</button>
                  ))}
                </div>
                <div className="wf-pluginlib__navtitle">
                  {marketQuery.trim() ? "搜索结果" : "推荐"}
                </div>
                {marketLoading ? (
                  <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 加载中…</div>
                ) : marketError ? (
                  <div className="wf-pluginlib__empty">{marketError}</div>
                ) : marketSkills.length === 0 ? (
                  <div className="wf-pluginlib__empty">暂无 Skill</div>
                ) : marketSkills.map((item) => {
                  const installed = skills.find((s) => s.id === item.id);
                  const active = marketSelected?.slug === item.slug
                    && marketSelected?.namespace === item.namespace;
                  return (
                    <button
                      key={`${item.namespace}/${item.slug}`}
                      className={`wf-market-card${active ? " is-active" : ""}`}
                      onClick={() => setMarketSelected(item)}
                    >
                      <div className="wf-market-card__top">
                        <span className="wf-market-card__name">{item.name}</span>
                        {installed ? (
                          <span className="wf-market-badge wf-market-badge--tag">
                            {installed.version === item.version ? "已安装" : "可更新"}
                          </span>
                        ) : null}
                      </div>
                      <div className="wf-market-card__desc">{item.description || "暂无简介"}</div>
                      <div className="wf-market-card__meta">
                        <span>{item.author || "未知作者"}</span>
                        <span>{formatCount(item.installs)} 安装</span>
                        <span>v{item.version || "-"}</span>
                      </div>
                    </button>
                  );
                })}
              </aside>
              <section className="wf-pluginlib__main">
                {!marketSelected ? (
                  <div className="wf-pluginlib__empty">选择左侧社区 Skill 查看详情。</div>
                ) : (
                  <div className="wf-market-detail">
                    <div className="wf-market-detail__top">
                      <div className="wf-market-detail__icon">
                        {marketSelected.icon ? (
                          <img src={marketSelected.icon} alt=""
                            onError={(e) => { e.currentTarget.style.display = "none"; }} />
                        ) : <Sparkles size={22} />}
                      </div>
                      <div>
                        <div className="wf-market-detail__title">{marketSelected.name}</div>
                        <div className="wf-market-detail__sub">
                          <span>{marketSelected.namespace_label || marketSelected.namespace || "SkillHub"}</span>
                          <span>v{marketSelected.version || "-"}</span>
                          {marketSelected.category ? (
                            <span className="wf-market-badge">{marketSelected.category}</span>
                          ) : null}
                          {marketSelected.requires_api_key ? (
                            <span className="wf-market-badge wf-market-badge--warn">需 API Key</span>
                          ) : null}
                          {marketSelected.source ? (
                            <span className="wf-market-badge">{marketSelected.source}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="wf-market-detail__stats">
                      <span>{marketSelected.author || "未知作者"}</span>
                      <span>{formatCount(marketSelected.installs)} 次安装</span>
                      <span>{formatCount(marketSelected.stars)} 星</span>
                    </div>
                    <div className="wf-market-detail__desc">
                      {marketSelected.description || "暂无简介"}
                    </div>
                    {marketSelected.homepage ? (
                      <a className="wf-market-detail__link" href={marketSelected.homepage}
                        target="_blank" rel="noreferrer">查看主页</a>
                    ) : null}
                    <div className="wf-market-detail__actions">
                      <button className="wf-btn primary" disabled={installing}
                        onClick={() => void installFromMarket(marketSelected)}>
                        {installing ? "安装中…" : (installedEntry
                          ? (installedEntry.version === marketSelected.version
                            ? "重新安装" : `更新到 v${marketSelected.version || "-"}`)
                          : "安装")}
                      </button>
                      {installedEntry ? (
                        <span className="wf-market-badge wf-market-badge--tag">
                          已安装 v{installedEntry.version}
                        </span>
                      ) : null}
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** 插件默认参数：插件节点与 Agent 调用时自动补充空缺参数 */
function PluginDefaultsModal({ plugin, onClose }: {
  plugin: PluginMeta;
  onClose: () => void;
}) {
  const toast = useToast();
  const load = usePluginStore((s) => s.load);
  const tools = plugin.tools.filter((t) => (t.inputs?.length ?? 0) > 0);
  const [values, setValues] = useState<Record<string, Record<string, unknown>>>(() => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const tool of plugin.tools) {
      out[tool.name] = { ...(plugin.defaults?.[tool.name] ?? {}) };
    }
    return out;
  });
  const [busy, setBusy] = useState(false);

  function setValue(toolName: string, field: string, value: unknown) {
    setValues((cur) => ({
      ...cur,
      [toolName]: { ...(cur[toolName] ?? {}), [field]: value },
    }));
  }

  function control(toolName: string, field: NonNullable<PluginTool["inputs"]>[number]) {
    const raw = values[toolName]?.[field.name];
    if (field.type === "boolean") {
      const current = raw === true || raw === "true" ? "true"
        : raw === false || raw === "false" ? "false" : "";
      return (
        <select className="wf-input wf-input--sm" value={current}
          onChange={(e) => setValue(toolName, field.name,
            e.target.value === "" ? "" : e.target.value === "true")}>
          <option value="">未设置</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }
    if (field.type === "enum" && Array.isArray(field.options)) {
      return (
        <select className="wf-input wf-input--sm" value={str(raw)}
          onChange={(e) => setValue(toolName, field.name, e.target.value)}>
          <option value="">未设置</option>
          {field.options.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
        </select>
      );
    }
    if (field.type === "integer" || field.type === "number") {
      return (
        <input className="wf-input wf-input--sm" type="number"
          value={raw == null ? "" : String(raw)}
          placeholder="未设置"
          onChange={(e) => setValue(toolName, field.name,
            e.target.value === "" ? "" : Number(e.target.value))} />
      );
    }
    return (
      <input className="wf-input wf-input--sm"
        value={raw == null ? "" : String(raw)}
        placeholder={field.description || "未设置"}
        onChange={(e) => setValue(toolName, field.name, e.target.value)} />
    );
  }

  function useManifestDefaults() {
    const next: Record<string, Record<string, unknown>> = {};
    for (const tool of plugin.tools) {
      const vals: Record<string, unknown> = {};
      for (const field of tool.inputs ?? []) {
        if (field.default !== undefined && field.default !== "") vals[field.name] = field.default;
      }
      next[tool.name] = vals;
    }
    setValues(next);
  }

  async function save() {
    const payload: Record<string, Record<string, unknown>> = {};
    for (const tool of plugin.tools) {
      const vals: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(values[tool.name] ?? {})) {
        if (value === "" || value == null) continue;
        vals[key] = value;
      }
      payload[tool.name] = vals;
    }
    setBusy(true);
    try {
      await sendCommand("plugin.defaults.save", { id: plugin.id, defaults: payload });
      await load(true);
      toast.ok(`已保存「${plugin.name}」的默认参数`);
      onClose();
    } catch (e) {
      toast.err(`保存默认参数失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="wf-defaults" role="dialog" aria-modal="true">
        <div className="wf-defaults__head">
          <div className="wf-defaults__title">配置默认参数 · {plugin.name}</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-field__hint">
          留空表示不预设；插件节点新建时自动填入，Agent 调用时自动补充空缺参数。
        </div>
        <div className="wf-defaults__body">
          {tools.length === 0 ? (
            <div className="wf-pluginlib__empty">该插件的工具没有输入参数，无需配置。</div>
          ) : tools.map((tool) => (
            <section className="wf-defaults__tool" key={tool.name}>
              <div className="wf-defaults__toolhead">{tool.label || tool.name}</div>
              <div className="wf-varlist wf-varlist--plugin">
                <div className="wf-varlist__headers">
                  <span>字段</span>
                  <span>类型</span>
                  <span>取值</span>
                </div>
                {(tool.inputs ?? []).map((field) => (
                  <div className="wf-varrow" key={field.name}>
                    <div className="wf-plugin-fieldname"
                      title={[field.name, field.description].filter(Boolean).join(" · ")}>
                      <span>{field.label || field.name}</span>
                      {field.required ? <span className="wf-req">必填</span> : null}
                    </div>
                    <span className="wf-plugin-type" title={field.type}>
                      {field.type || "string"}
                    </span>
                    {control(tool.name, field)}
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
        <div className="wf-defaults__actions">
          <button className="wf-btn" disabled={busy} onClick={useManifestDefaults}>恢复插件默认</button>
          <button className="wf-btn" disabled={busy} onClick={() => setValues({})}>清空</button>
          <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 插件库：本地导入 + 已安装插件 + 工具展开 + 使用 */
function PluginLibraryModal({ onUse, onClose }: {
  onUse: (plugin: PluginMeta, tool: PluginTool) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const plugins = usePluginStore((s) => s.plugins);
  const loading = usePluginStore((s) => s.loading);
  const load = usePluginStore((s) => s.load);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("__all__");
  const [sort, setSort] = useState<"updated" | "name">("updated");
  const [expanded, setExpanded] = useState("");
  const [configPlugin, setConfigPlugin] = useState<PluginMeta | null>(null);
  const [importing, setImporting] = useState<"zip" | "folder" | null>(null);
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  useEffect(() => { void load(true); }, [load]);

  function startDrag(e: ReactPointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest("button,input,select")) return;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: drag.x, oy: drag.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function moveDrag(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d) return;
    setDrag({ x: d.ox + e.clientX - d.sx, y: d.oy + e.clientY - d.sy });
  }

  function endDrag(e: ReactPointerEvent<HTMLDivElement>) {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of plugins) counts.set(p.category || "未分类", (counts.get(p.category || "未分类") ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
  }, [plugins]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = plugins.filter((p) => {
      if (category !== "__all__" && (p.category || "未分类") !== category) return false;
      if (!q) return true;
      return [p.name, p.description, p.author, ...p.tools.map((t) => t.label || t.name)]
        .some((s) => String(s || "").toLowerCase().includes(q));
    });
    return list.sort((a, b) => sort === "name"
      ? a.name.localeCompare(b.name, "zh-CN")
      : String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  }, [plugins, category, query, sort]);

  async function doImport(kind: "zip" | "folder") {
    setImporting(kind);
    try {
      const picked = await sendCommand(
        kind === "zip" ? "dialog.pick_file" : "dialog.pick_folder",
        { title: kind === "zip" ? "选择插件 zip 包" : "选择插件文件夹" }, 600000);
      const path = str(picked.path);
      if (!path) return;
      const result = await sendCommand("plugin.import", { path });
      const name = str((result.plugin as Record<string, unknown> | undefined)?.name, path);
      toast.ok(`已导入插件：${name}`);
      await load(true);
    } catch (e) {
      toast.err(`导入插件失败：${errText(e)}`);
    } finally {
      setImporting(null);
    }
  }

  async function handleDelete(plugin: PluginMeta) {
    const ok = await confirmOpen({
      title: "删除插件？",
      message: `将删除本地插件「${plugin.name}」及其文件，引用该插件的节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("plugin.delete", { id: plugin.id });
      toast.ok(`已删除插件：${plugin.name}`);
      await load(true);
    } catch (e) {
      toast.err(`删除插件失败：${errText(e)}`);
    }
  }

  function selectPlugin(plugin: PluginMeta) {
    if (plugin.tools.length === 0) {
      toast.err("该插件没有可用工具");
      return;
    }
    if (plugin.tools.length === 1) {
      onUse(plugin, plugin.tools[0]);
      return;
    }
    setExpanded((cur) => (cur === plugin.id ? "" : plugin.id));
  }

  return (
    <>
      <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="wf-pluginlib" role="dialog" aria-modal="true"
        style={{ transform: `translate(${drag.x}px, ${drag.y}px)` }}>
        <div className="wf-pluginlib__head"
          onPointerDown={startDrag} onPointerMove={moveDrag}
          onPointerUp={endDrag} onPointerCancel={endDrag}>
          <div className="wf-pluginlib__heading"><Package size={16} /> 插件库</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-pluginlib__body">
          <aside className="wf-pluginlib__side">
            <div className="wf-pluginlib__search">
              <Search size={13} />
              <input value={query} placeholder="搜索插件…" spellCheck={false}
                onChange={(e) => setQuery(e.target.value)} />
            </div>
            <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("zip")}>
              {importing === "zip" ? <Loader2 size={13} className="spin" /> : <FileArchive size={13} />} 导入 zip 包
            </button>
            <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("folder")}>
              {importing === "folder" ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />} 导入文件夹
            </button>
            <a className="wf-pluginlib__import" href={apiUrl("/api/plugin-template.zip")}
              download="daybreak-deck-plugin-template.zip" title="下载包含 SKILL.md 的插件模板 Skill">
              <Download size={13} /> 下载模板Skill
            </a>
            <div className="wf-pluginlib__navtitle">分类</div>
            <button className={`wf-pluginlib__nav${category === "__all__" ? " is-active" : ""}`}
              onClick={() => setCategory("__all__")}>
              <span>全部</span><em>{plugins.length}</em>
            </button>
            {categories.map(([name, count]) => (
              <button key={name} className={`wf-pluginlib__nav${category === name ? " is-active" : ""}`}
                onClick={() => setCategory(name)}>
                <span>{name}</span><em>{count}</em>
              </button>
            ))}
          </aside>
          <section className="wf-pluginlib__main">
            <div className="wf-pluginlib__toolbar">
              <div className="wf-pluginlib__title">已安装插件 <span>{visible.length}</span></div>
              <select className="wf-input wf-input--sm" value={sort}
                onChange={(e) => setSort(e.target.value as "updated" | "name")}>
                <option value="updated">最近更新</option>
                <option value="name">名称</option>
              </select>
            </div>
            <div className="wf-pluginlib__list">
              {loading && plugins.length === 0 ? (
                <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 读取插件中…</div>
              ) : visible.length === 0 ? (
                <div className="wf-pluginlib__empty">
                  {plugins.length === 0 ? "还没有插件，点击左侧导入 zip 包或插件文件夹。" : "没有匹配的插件。"}
                </div>
              ) : visible.map((plugin) => (
                <article className="wf-plugin-card" key={plugin.id}>
                  <div className="wf-plugin-card__main">
                    <div className="wf-plugin-card__icon">
                      <Puzzle size={17} />
                      {plugin.icon_path ? (
                        <img src={pluginIconUrl(plugin.icon_path)} alt=""
                          onError={(e) => { e.currentTarget.style.display = "none"; }} />
                      ) : null}
                    </div>
                    <div className="wf-plugin-card__info">
                      <div className="wf-plugin-card__name">
                        {plugin.name}
                        <span className="wf-plugin-card__ver">v{plugin.version}</span>
                        <span className="wf-plugin-card__runtime">
                          {plugin.runtime === "python" ? "Python" : "HTTP"}
                        </span>
                      </div>
                      <div className="wf-plugin-card__desc">{plugin.description || "暂无描述"}</div>
                      <div className="wf-plugin-card__meta">
                        {plugin.author || "本地用户"} · {plugin.tools.length} 个工具
                        {plugin.updated_at ? ` · ${formatTime(plugin.updated_at)}` : ""}
                      </div>
                    </div>
                    <div className="wf-plugin-card__actions">
                      <button className="wf-plugin-card__use" onClick={() => selectPlugin(plugin)}>
                        {plugin.tools.length > 1 && expanded === plugin.id ? "收起" : "使用"}
                      </button>
                      <button
                        className="wf-plugin-card__cfg"
                        title="配置工具默认参数"
                        disabled={!plugin.tools.some((t) => (t.inputs?.length ?? 0) > 0)}
                        onClick={() => setConfigPlugin(plugin)}
                      >
                        配置
                      </button>
                      <button className="wf-plugin-card__del" title="删除插件"
                        onClick={() => void handleDelete(plugin)}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                  {expanded === plugin.id && plugin.tools.length > 1 ? (
                    <div className="wf-plugin-card__tools">
                      {plugin.tools.map((tool) => (
                        <div className="wf-plugin-tool" key={tool.name}>
                          <div className="wf-plugin-tool__info">
                            <div className="wf-plugin-tool__name">{tool.label || tool.name}</div>
                            <div className="wf-plugin-tool__desc">
                              {tool.description || `${tool.inputs?.length ?? 0} 个输入 · ${tool.outputs?.length ?? 0} 个输出`}
                            </div>
                          </div>
                          <button className="wf-plugin-tool__add" onClick={() => onUse(plugin, tool)}>
                            添加
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
            <div className="wf-pluginlib__hint">
              插件仅从本地导入；Python 插件需要本机安装 Python 3，并以当前用户权限运行。
            </div>
          </section>
        </div>
      </div>
      </div>
      {configPlugin ? (
        <PluginDefaultsModal plugin={configPlugin} onClose={() => setConfigPlugin(null)} />
      ) : null}
    </>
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
      const r = await sendCommand("workflow.schedule.run_now", { id: workflowId, inputs });
      toast.ok(`已启动运行（${str(r.run_id).slice(0, 8)}）`);
      onClose();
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
            <p className="wf-schedule__hint">
              使用本机本地时间；同一分钟只触发一次。应用退出后不会执行；到点时若上次运行尚未结束，本次跳过。
              立即运行使用已保存的工作流版本。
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
