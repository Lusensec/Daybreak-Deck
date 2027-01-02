import {
  useEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Handle, Position, useNodesStore, useViewportStore, type Node, type NodeProps } from "@xyflow/react";
import {
  AudioLines, Bot, Camera, Check, CheckCircle2, ChevronDown, ChevronRight, CircleSlash, Clock, Code2, Combine, Copy, FileText, Flag,
  FolderOpen, GitBranch, GitFork, Globe, Group, Image as ImageIcon, Keyboard, Layers, LoaderCircle, MousePointerClick, Play, Puzzle, Repeat,
  ScanText, Send, Sparkles, StickyNote, Terminal, Video, Workflow as WorkflowIcon, Wrench, XCircle, Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useMenuStore } from "../menu/store";
import { usePluginStore } from "./plugins";
import { useWorkflowStore, patchWorkflowNodeData } from "./store";
import type { WorkflowNodeType } from "./store";
import { referenceNodeId } from "./variables";
import { apiUrl, bridgeToken, sendCommand } from "../../services/ws";
import { alertOpen, confirmOpen } from "../../components/ConfirmDialog";
import { NODE_SCHEMA, NODE_ORDER as SCHEMA_NODE_ORDER } from "./nodeSchema.generated";
import type { NodeCategory } from "./nodeSchema.generated";

export type { NodeCategory };

/** React Flow 节点数据：__status 由运行引擎（Task 9）写入 */
export interface NodeData extends Record<string, unknown> {
  __status?: string;
}

export type FlowNode = Node<NodeData, string>;

export interface NodeMeta {
  type: WorkflowNodeType;
  label: string;
  category: NodeCategory;
  icon: LucideIcon;
  defaultData: Record<string, unknown>;
}

export const CATEGORY_LABEL: Record<NodeCategory, string> = {
  preferred: "首选节点",
  system: "系统节点",
  tool: "工具节点",
  ai: "模型节点",
  browser: "浏览器节点",
};

export const STATUS_LABEL: Record<string, string> = {
  pending: "等待",
  running: "运行中",
  success: "成功",
  failed: "失败",
  skipped: "已跳过",
  cancelled: "已取消",
};

/** 图标保留在前端；类型/中文名/分类/默认参数来自 nodeSchema.generated.ts */
const NODE_ICONS: Record<WorkflowNodeType, LucideIcon> = {
  plugin: Puzzle,
  agent: Sparkles,
  workflow: WorkflowIcon,
  start: Play,
  end: Flag,
  code: Code2,
  if: GitBranch,
  error: XCircle,
  loop: Repeat,
  batch: Layers,
  aggregate: Combine,
  async_task: Zap,
  fanout: GitFork,
  note: StickyNote,
  group: Group,
  tool: Wrench,
  command: Terminal,
  http: Send,
  delay: Clock,
  llm: Bot,
  image_ai: ImageIcon,
  video_ai: Video,
  audio_ai: AudioLines,
  browser_open: Globe,
  browser_wait: LoaderCircle,
  browser_click: MousePointerClick,
  browser_input: Keyboard,
  browser_extract: ScanText,
  browser_js: Code2,
  browser_screenshot: Camera,
};

/** 节点类型元数据：来自 bridge/node_schema.py 单一来源；图标按类型在前端映射。 */
export const NODE_META: Record<WorkflowNodeType, NodeMeta> = Object.fromEntries(
  NODE_SCHEMA.map((item) => [item.type, {
    type: item.type as WorkflowNodeType,
    label: item.label,
    category: item.category,
    icon: NODE_ICONS[item.type as WorkflowNodeType] ?? Wrench,
    defaultData: item.defaultData,
  }]),
) as Record<WorkflowNodeType, NodeMeta>;

/** 节点面板按分类展示的顺序 */
export const NODE_ORDER: WorkflowNodeType[] = SCHEMA_NODE_ORDER as WorkflowNodeType[];

/** 添加节点面板：开始/结束节点也允许新增（支持多入口 / 多出口）；
 *  group 为纯容器节点，不允许从面板直接添加 */
export const PALETTE_ORDER: WorkflowNodeType[] = NODE_ORDER.filter((t) => t !== "group");

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 节点卡片上的一行摘要（不参与运行，仅便于识别） */
export function nodeSummary(type: string, data: Record<string, unknown>): string {
  switch (type) {
    case "plugin": {
      const name = text(data.plugin_name);
      const tool = text(data.tool_label) || text(data.tool);
      if (!name && !tool) return "未选择插件";
      return [name, tool].filter(Boolean).join(" · ");
    }
    case "agent": {
      const model = text(data.model);
      if (model) return model;
      const tools = Array.isArray(data.tools) ? data.tools : [];
      return tools.length ? `${tools.length} 个工具` : "Agent";
    }
    case "workflow": {
      const inputs = Array.isArray(data.inputs) ? data.inputs.length : 0;
      return text(data.workflow_name) ? `${inputs} 个输入` : "未选择目标工作流";
    }
    case "start": return "流程入口";
    case "end": return "流程出口";
    case "code": {
      const code = text(data.code);
      return code ? code.split("\n")[0].slice(0, 36) : "未配置代码";
    }
    case "if": {
      const left = text(data.left);
      const op = text(data.operator) || "==";
      const right = text(data.right);
      return left || right ? `${left || "?"} ${op} ${right || "?"}` : "未配置条件";
    }
    case "error":
      return "上游异常走「异常」，正常走「正常」";
    case "loop": {
      const body = data.body as { nodes?: unknown[] } | undefined;
      const count = Array.isArray(body?.nodes) ? body.nodes.length : 0;
      const mode = text(data.loop_type) || "array";
      const base = mode === "count" ? `循环 ${Number(data.count ?? 1)} 次`
        : mode === "infinite" ? "无限循环"
          : `循环 ${text(data.items) || "未配置数组"}`;
      return `${base} · 子节点 ${count}`;
    }
    case "batch":
    case "async_task": {
      const body = data.body as { nodes?: unknown[] } | undefined;
      const count = Array.isArray(body?.nodes) ? body.nodes.length : 0;
      const base = type === "batch" ? `批处理 ${text(data.items) || "未配置数组"}`
        : "异步分支";
      return `${base} · 子节点 ${count}`;
    }
    case "fanout": {
      const mode = text(data.mode) || "agent";
      const modeLabel = mode === "browser" ? "浏览器" : mode === "subflow" ? "子流程" : "Agent";
      const concurrency = Number(data.concurrency ?? 3) || 3;
      return `扇出 · ${modeLabel} · 并发 ${concurrency} · ${text(data.items) || "未配置数组"}`;
    }
    case "note": {
      const noteContent = text(data.content);
      if (!noteContent) return "空白便利贴";
      return noteContent.slice(0, 30);
    }
    case "group": {
      // 分组容器：显示标签或成员数（成员数无法在此处得知，用固定文本）
      const label = text(data.label);
      return label || "分组容器";
    }
    case "aggregate": {
      const items = Array.isArray(data.items) ? data.items : [];
      const names = items
        .map((v) => (v && typeof v === "object" ? String((v as Record<string, unknown>).name ?? "") : ""))
        .filter(Boolean);
      return names.length ? names.join("、") : "未配置聚合变量";
    }
    case "tool": {
      const menu = text(data.menu);
      const name = text(data.name);
      return menu || name ? `${menu || "?"} / ${name || "未选择"}` : "未选择工具";
    }
    case "command": return text(data.command) || "未配置命令";
    case "http": return `${text(data.method) || "GET"} ${text(data.url) || "未配置 URL"}`;
    case "delay": return `${Number(data.seconds ?? 1)} 秒`;
    case "llm": {
      const prompt = text(data.prompt);
      const model = text(data.model) || "默认模型";
      return `${model} · ${prompt ? prompt.slice(0, 36) : "未配置提示词"}`;
    }
    case "image_ai": {
      const prompt = text(data.prompt);
      return `图片 · ${prompt ? prompt.slice(0, 36) : "未配置提示词"}`;
    }
    case "video_ai": {
      const prompt = text(data.prompt);
      return `视频 · ${prompt ? prompt.slice(0, 36) : "未配置提示词"}`;
    }
    case "audio_ai": {
      const content = text(data.text);
      return `音频 · ${content ? content.slice(0, 36) : "未配置文本"}`;
    }
    case "browser_open": return text(data.url) || "未配置 URL";
    case "browser_wait":
    case "browser_click":
    case "browser_extract": return text(data.selector) || "未配置选择器";
    case "browser_input":
      return text(data.selector)
        ? `${text(data.selector)} → ${text(data.text) || "空文本"}`
        : "未配置选择器";
    case "browser_js": {
      const script = text(data.script);
      return script ? script.slice(0, 40) : "未配置脚本";
    }
    case "browser_screenshot": return data.full_page ? "整页截图" : "可视区域截图";
    default: return type;
  }
}

/** 节点卡片上的运行状态色条：状态 → 文案 / 图标 */
const RUN_ICON: Record<string, LucideIcon> = {
  running: LoaderCircle,
  success: CheckCircle2,
  failed: XCircle,
  cancelled: CircleSlash,
  skipped: CircleSlash,
};

const RUN_LABEL: Record<string, string> = {
  running: "运行中",
  success: "运行成功",
  failed: "运行失败",
  cancelled: "运行取消",
  skipped: "已跳过",
};

function fmtDuration(start?: string, end?: string): string {
  if (!start) return "";
  const s = new Date(start).getTime();
  const e = end ? new Date(end).getTime() : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e) || e < s) return "";
  const ms = e - s;
  if (ms < 950) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  return `${(ms / 60_000).toFixed(1)}min`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 单层值的展示（字符串带引号、布尔/数字高亮） */
function StringValue({ value }: { value: string }) {
  // 只订阅节点 id 集合；拖拽位置变化不触发重渲染
  const nodeIdsKey = useNodesStore((s) => s.nodes.map((n) => n.id).join("\u0001"));
  const nodeIds = useMemo(
    () => new Set(nodeIdsKey ? nodeIdsKey.split("\u0001") : []),
    [nodeIdsKey],
  );
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of value.matchAll(/\$\{([^}]+)\}/g)) {
    const start = match.index ?? 0;
    // $${...} 是转义字面量，按运行时不插值处理
    if (start > 0 && value[start - 1] === "$") continue;
    const ref = match[1]?.trim() ?? "";
    const target = ref ? referenceNodeId(ref) : null;
    // 仅对“节点 id 形态”的引用标红，避免把代码里的普通 ${name} 误判
    const bad = target !== null && /^[0-9a-f]{12}$/.test(target) && !nodeIds.has(target);
    parts.push(value.slice(last, start));
    parts.push(
      <span key={`${start}-${ref}`} className={bad ? "wf-jt__var wf-jt__var--bad" : "wf-jt__var"}>
        {match[0]}
      </span>,
    );
    last = start + match[0].length;
  }
  parts.push(value.slice(last));
  return <span className="wf-jt__str">{`"`}{parts}{`"`}</span>;
}

function ScalarValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="wf-jt__null">null</span>;
  if (typeof value === "string") return <StringValue value={value} />;
  if (typeof value === "boolean") return <span className="wf-jt__bool">{String(value)}</span>;
  if (typeof value === "number") return <span className="wf-jt__num">{String(value)}</span>;
  return <span className="wf-jt__str">{String(value)}</span>;
}

type MediaKind = "image" | "video" | "audio";
/** single 类型用于标量；list-* 用于数组，子元素按对应媒体渲染 */
type MediaHint = MediaKind | "list-image" | "list-video" | "list-audio";

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)(?:[?#].*)?$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|m4v)(?:[?#].*)?$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|m4a|aac|flac)(?:[?#].*)?$/i;

/** 本地媒体经桥接接口读取（页面无法直接加载 file://） */
function localMediaUrl(path: string): string {
  return apiUrl(`/api/local-file?path=${encodeURIComponent(path)}&token=${encodeURIComponent(bridgeToken())}`);
}

function mediaKindByExt(path: string): MediaKind | null {
  if (IMAGE_EXT_RE.test(path)) return "image";
  if (VIDEO_EXT_RE.test(path)) return "video";
  if (AUDIO_EXT_RE.test(path)) return "audio";
  return null;
}

/** 解析媒体地址；declared 表示字段已声明类型（允许无扩展名的 URL / 路径） */
function mediaSrcOf(value: unknown, declared?: MediaKind): { src: string; kind: MediaKind } | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  const dataKind: MediaKind | null =
    raw.startsWith("data:image/") ? "image" :
    raw.startsWith("data:video/") ? "video" :
    raw.startsWith("data:audio/") ? "audio" : null;
  if (dataKind) return { src: raw, kind: declared ?? dataKind };
  if (/^https?:\/\//i.test(raw)) {
    const kind = declared ?? mediaKindByExt(raw);
    return kind ? { src: raw, kind } : null;
  }
  const path = raw.startsWith("file://") ? decodeURIComponent(raw.slice(7)) : raw;
  const local = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/");
  const kind = declared ?? mediaKindByExt(path);
  if (!local && !kind) return null;
  return kind ? { src: localMediaUrl(path), kind } : null;
}

/** 媒体输出：图片/视频缩略预览 + 放大，音频内嵌播放器；加载失败回退为文本 */
function MediaValue({ value, declared }: { value: unknown; declared?: MediaKind }) {
  const media = mediaSrcOf(value, declared);
  const [zoom, setZoom] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!media || failed) return <ScalarValue value={value} />;
  const { src, kind } = media;
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const zoomable = kind !== "audio";
  return (
    <>
      <span className={`wf-jt__mediawrap wf-jt__mediawrap--${kind}`}>
        {kind === "image" ? (
          <img
            className="wf-jt__img nodrag nopan"
            src={src}
            alt="图片输出"
            loading="lazy"
            onMouseDown={stop}
            onClick={(e) => { stop(e); setZoom(true); }}
            onError={() => setFailed(true)}
          />
        ) : kind === "video" ? (
          <video
            className="wf-jt__video nodrag nopan"
            src={src}
            controls
            preload="metadata"
            onMouseDown={stop}
            onClick={stop}
            onError={() => setFailed(true)}
          />
        ) : (
          <audio
            className="wf-jt__audio nodrag nopan"
            src={src}
            controls
            preload="metadata"
            onMouseDown={stop}
            onClick={stop}
            onError={() => setFailed(true)}
          />
        )}
        {zoomable ? (
          <button
            type="button"
            className="wf-jt__zoom nodrag nopan"
            title="放大预览"
            onMouseDown={stop}
            onClick={(e) => { stop(e); setZoom(true); }}
          >
            放大
          </button>
        ) : null}
      </span>
      {zoom && zoomable ? createPortal(
        <div className="wf-img-viewer" onClick={() => setZoom(false)}>
          {kind === "video" ? (
            <video src={src} controls autoPlay={false} onClick={stop} onMouseDown={stop} />
          ) : (
            <img src={src} alt="图片预览" onClick={stop} onMouseDown={stop} />
          )}
          <button type="button" className="wf-img-viewer__close" onClick={() => setZoom(false)}>关闭</button>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

/** 可折叠 JSON 树（对齐 coze 节点输出的 key: value / 数组计数 形式） */
function JsonNode({ name, value, depth = 0, media }: {
  name?: string;
  value: unknown;
  depth?: number;
  /** 字段声明的媒体类型：single 为标量；list-* 表示数组元素都是该媒体 */
  media?: MediaHint;
}) {
  const container = isPlainObject(value) || Array.isArray(value);
  const [open, setOpen] = useState(depth < 1);
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((v, i) => [String(i), v] as [string, unknown])
    : isPlainObject(value) ? Object.entries(value) : [];
  const label = name !== undefined ? <span className="wf-jt__key">{name}</span> : null;

  if (!container) {
    const declared: MediaKind | undefined =
      media === "image" || media === "video" || media === "audio" ? media : undefined;
    return (
      <div className="wf-jt__row">
        {name !== undefined ? <span className="wf-jt__chevspace" /> : null}
        {label}
        {name !== undefined ? <span className="wf-jt__sep">:</span> : null}
        <MediaValue value={value} declared={declared} />
      </div>
    );
  }
  if (entries.length === 0) {
    return (
      <div className="wf-jt__row">
        {name !== undefined ? <span className="wf-jt__chevspace" /> : null}
        {label}
        {name !== undefined ? <span className="wf-jt__sep">:</span> : null}
        <span className="wf-jt__null">{Array.isArray(value) ? "[ ]" : "{ }"}</span>
      </div>
    );
  }
  return (
    <div className="wf-jt__node">
      <button
        type="button"
        className="wf-jt__row wf-jt__row--toggle nodrag nopan"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
      >
        <ChevronRight size={11} className={`wf-jt__chev${open ? " is-open" : ""}`} />
        {label}
        {name !== undefined ? <span className="wf-jt__sep">:</span> : null}
        <span className="wf-jt__count">
          {Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}
        </span>
      </button>
      {open ? (
        <div className="wf-jt__children">
          {entries.map(([k, v]) => (
            <JsonNode
              key={k}
              name={k}
              value={v}
              depth={depth + 1}
              media={media === "list-image" ? "image" : media === "list-video" ? "video" : media === "list-audio" ? "audio" : undefined}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 输入区展示内容：开始节点展示变量值，结束节点展示返回配置，其余展示节点参数 */
function buildInputView(type: string, data: Record<string, unknown>): Record<string, unknown> {
  if (type === "start") {
    const out: Record<string, unknown> = {};
    for (const v of Array.isArray(data.variables) ? data.variables : []) {
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        const name = String(o.name ?? "").trim();
        if (name) out[name] = o.value ?? "";
      }
    }
    return out;
  }
  if (type === "end") {
    if (String(data.return_mode ?? "vars") === "text") {
      return { 返回文本: String(data.return_text ?? "") };
    }
    const out: Record<string, unknown> = {};
    for (const it of Array.isArray(data.return_items) ? data.return_items : []) {
      if (it && typeof it === "object") {
        const o = it as Record<string, unknown>;
        const name = String(o.name ?? "").trim();
        if (name) out[name] = o.value ?? "";
      }
    }
    return out;
  }
  return Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith("__")));
}

function isEmptyContainer(v: unknown): boolean {
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return true;
}

/** 输出字段声明的媒体类型：即使 URL 无扩展名也按对应媒体预览 */
function outputMediaFields(type: string, data: Record<string, unknown>): Map<string, MediaHint> {
  const out = new Map<string, MediaHint>();
  const add = (name: unknown, t: unknown) => {
    const key = String(name ?? "").trim();
    const ty = String(t ?? "");
    if (!key) return;
    if (ty === "file:image") out.set(key, "image");
    else if (ty === "array<file:image>") out.set(key, "list-image");
    else if (ty === "file:video") out.set(key, "video");
    else if (ty === "array<file:video>") out.set(key, "list-video");
    else if (ty === "file:audio") out.set(key, "audio");
    else if (ty === "array<file:audio>") out.set(key, "list-audio");
  };
  const rows = (v: unknown) =>
    (Array.isArray(v) ? v : [])
      .map((x) => x as Record<string, unknown>)
      .filter((x) => !!x && typeof x === "object");
  if (type === "image_ai") {
    out.set("url", "image");
    out.set("path", "image");
    out.set("images", "list-image");
  }
  if (type === "video_ai") out.set("url", "video");
  if (type === "audio_ai") out.set("path", "audio");
  if (type === "end") rows(data.return_items).forEach((r) => add(r.name, r.type));
  if (type === "aggregate") rows(data.items).forEach((r) => add(r.name, r.type));
  if (type === "code") {
    const walk = (list: unknown) => rows(list).forEach((r) => { add(r.name, r.type); walk(r.children); });
    walk(data.output_vars);
  }
  if (isPlainObject(data.output_types)) {
    Object.entries(data.output_types).forEach(([k, v]) => add(k, v));
  }
  return out;
}

/** 小节标题（带复制） */
function RunSectionTitle({ title, data }: { title: string; data: unknown }) {
  const [copied, setCopied] = useState(false);
  function copy(e: ReactMouseEvent) {
    e.stopPropagation();
    const text = typeof data === "string" ? data : JSON.stringify(data ?? null, null, 2);
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => {});
  }
  return (
    <div className="wf-noderun__title">
      <span>{title}</span>
      <button
        type="button"
        className="wf-noderun__copy nodrag nopan"
        title="复制"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={copy}
      >
        {copied ? <Check size={10} /> : <Copy size={10} />}
      </button>
    </div>
  );
}

/** 节点下方可展开的运行状态（输入 / 输出 / 错误） */
function NodeRunPanel({ nodeId, type, input }: {
  nodeId: string;
  type: string;
  input: Record<string, unknown>;
}) {
  const state = useWorkflowStore((s) => s.nodeStates[nodeId]);
  const runId = useWorkflowStore((s) => s.runId);
  const open = useWorkflowStore((s) => !!s.openRunPanels[nodeId]);
  const toggleRunPanel = useWorkflowStore((s) => s.toggleRunPanel);
  const setRunPanelOpen = useWorkflowStore((s) => s.setRunPanelOpen);
  const [debugging, setDebugging] = useState(false);
  const [debugResult, setDebugResult] = useState<{
    status: string;
    output: unknown;
    error: { code?: string; message?: string } | null;
    durationMs: number;
  } | null>(null);
  const [debugError, setDebugError] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [, setClockTick] = useState(0);
  const hasState = state != null;

  /** 运行中的节点每 500ms 触发一次重渲染，让 fmtDuration 重新读取当前时间 */
  useEffect(() => {
    if (state?.status !== "running" || !state.startedAt) return;
    const timer = window.setInterval(() => setClockTick((v) => v + 1), 500);
    return () => window.clearInterval(timer);
  }, [state?.status, state?.startedAt]);

  async function openPath(path: string) {
    try {
      await sendCommand("shell.open_folder", { path });
    } catch (e) {
      await alertOpen({
        title: "打开失败",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function rerunNode() {
    if (!runId) return;
    const ok = await confirmOpen({
      title: "重跑该节点？",
      message: "将使用上次运行时的已解析输入重新执行该节点，可能产生真实请求或副作用。",
      confirmText: "重跑",
    });
    if (!ok) return;
    setDebugging(true);
    setDebugError("");
    setDebugResult(null);
    setRunPanelOpen(nodeId, true);
    try {
      const r = await sendCommand(
        "workflow.node_debug", { run_id: runId, node_id: nodeId }, 600000);
      const rawError = r.error && typeof r.error === "object"
        ? r.error as { code?: string; message?: string }
        : null;
      setDebugResult({
        status: String(r.status ?? ""),
        output: r.output ?? null,
        error: rawError,
        durationMs: Number(r.duration_ms) || 0,
      });
    } catch (e) {
      setDebugError(e instanceof Error ? e.message : String(e));
    } finally {
      setDebugging(false);
    }
  }

  /**
   * 结果框内的滚轮：在输入/输出区域内滚动内容，绝不让事件冒泡去缩放画布。
   * 修复点：此前滚到内容底部后继续滚动会「漏」给画布触发缩放——
   * 现在只要指针位于结果框正文内就始终阻止冒泡；最近的可滚动容器还能滚就滚，
   * 滚到边界后由浏览器钳制，不再传递给 React Flow。
   * 依赖 hasState：面板 div 只在有运行状态时渲染，首次挂载时 rootRef 可能仍为空，
   * 需要在其出现后重新挂载监听器。
   */
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target || !root.contains(target)) return;
      // 标题栏区域不吃滚轮（保留画布缩放），正文（输入/输出框及空白）一律拦截
      if (!target.closest(".wf-noderun__body")) return;
      const dy = e.deltaY;
      if (Math.abs(dy) < 1) return;
      e.preventDefault();
      e.stopPropagation();
      // 从光标处向上找最近一个可纵向滚动的容器（box）
      let el: HTMLElement | null = target as HTMLElement;
      while (el && el !== root) {
        const cs = window.getComputedStyle(el);
        const oy = cs.overflowY;
        if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1) {
          el.scrollTop += dy; // 到达边界时浏览器自动钳制，画布不再响应
          break;
        }
        el = el.parentElement;
      }
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, [hasState]);

  if (!state) return null;

  const status = state.status;
  const Icon = RUN_ICON[status] ?? LoaderCircle;
  const duration = fmtDuration(state.startedAt, state.finishedAt);
  const errObj = state.error as { code?: string; message?: string } | null;
  const errorText = errObj
    ? [errObj.code, errObj.message].filter(Boolean).join(" · ")
    : (state.error ? String(state.error) : "");
  const inputView = buildInputView(type, isPlainObject(state.input) ? state.input : input);
  const hasInput = Object.keys(inputView).length > 0;
  const hasOutput = state.output != null && !isEmptyContainer(state.output);
  const mediaFields = outputMediaFields(type, input);
  const artifacts = state.artifacts ?? [];
  const logPath = state.logPath ?? "";

  return (
    <div ref={rootRef} className={`wf-noderun wf-noderun--${status}`}>
      <button
        type="button"
        className="wf-noderun__head nodrag nopan"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); toggleRunPanel(nodeId); }}
        title={open ? "收起运行详情" : "展开运行详情"}
      >
        <Icon size={14} className={status === "running" ? "spin" : ""} />
        <span className="wf-noderun__label">{RUN_LABEL[status] ?? status}</span>
        {duration ? <span className="wf-noderun__time">{duration}</span> : null}
        <ChevronDown size={14} className={`wf-noderun__chev${open ? " is-open" : ""}`} />
      </button>
      {open ? (
        <div className="wf-noderun__body nodrag nopan" onMouseDown={(e) => e.stopPropagation()}>
          <div className="wf-noderun__actions">
            <button
              type="button"
              className="wf-noderun__act nodrag nopan"
              disabled={!runId || debugging}
              title="使用上次运行时的已解析输入重新执行该节点"
              onClick={() => void rerunNode()}
            >
              {debugging
                ? <LoaderCircle size={11} className="spin" />
                : <Play size={11} />} 重跑节点
            </button>
            {artifacts.length > 0 ? (
              <button
                type="button"
                className="wf-noderun__act nodrag nopan"
                title={artifacts[0].dir}
                onClick={() => void openPath(artifacts[0].dir)}
              >
                <FolderOpen size={11} /> 打开产物（{artifacts.length}）
              </button>
            ) : null}
            {logPath ? (
              <button
                type="button"
                className="wf-noderun__act nodrag nopan"
                title={logPath}
                onClick={() => void openPath(logPath)}
              >
                <FileText size={11} /> 打开日志
              </button>
            ) : null}
          </div>
          <section className="wf-noderun__sec">
            <RunSectionTitle title="输入" data={inputView} />
            {hasInput ? (
              <div className="wf-jt wf-noderun__box">
                {Object.entries(inputView).map(([k, v]) => (
                  <JsonNode key={k} name={k} value={v} />
                ))}
              </div>
            ) : (
              <div className="wf-noderun__box wf-noderun__box--empty">（无输入）</div>
            )}
          </section>
          <section className="wf-noderun__sec">
            <RunSectionTitle title="输出" data={state.output ?? errorText} />
            {/* 已有输出（stdout/stderr 等）时不再重复红色错误框，错误信息已在输出里；
                仅"出错且无输出"时保留红框兜底 */}
            {errorText && !hasOutput ? (
              <div className="wf-noderun__box wf-noderun__box--error wf-noderun__box--output">{errorText}</div>
            ) : null}
            {hasOutput ? (
              <div className="wf-jt wf-noderun__box wf-noderun__box--output">
                {Array.isArray(state.output)
                  ? <JsonNode value={state.output} />
                  : isPlainObject(state.output)
                    ? Object.entries(state.output).map(([k, v]) => (
                      <JsonNode key={k} name={k} value={v} media={mediaFields.get(k)} />
                    ))
                    : <JsonNode value={state.output} />}
              </div>
            ) : !errorText ? (
              <div className="wf-noderun__box wf-noderun__box--empty wf-noderun__box--output">（无输出）</div>
            ) : null}
          </section>
          {debugError ? (
            <section className="wf-noderun__sec">
              <div className="wf-noderun__title">调试结果</div>
              <div className="wf-noderun__box wf-noderun__box--error wf-noderun__box--output">{debugError}</div>
            </section>
          ) : null}
          {debugResult ? (
            <section className="wf-noderun__sec">
              <div className="wf-noderun__title">
                <span>调试结果 · {debugResult.status === "success" ? "成功" : "失败"}</span>
                <span className="wf-noderun__time">{(debugResult.durationMs / 1000).toFixed(2)}s</span>
              </div>
              {debugResult.error ? (
                <div className="wf-noderun__box wf-noderun__box--error wf-noderun__box--output">
                  {[debugResult.error.code, debugResult.error.message].filter(Boolean).join(" · ")}
                </div>
              ) : debugResult.output != null && !isEmptyContainer(debugResult.output) ? (
                <div className="wf-jt wf-noderun__box wf-noderun__box--output">
                  {Array.isArray(debugResult.output)
                    ? <JsonNode value={debugResult.output} />
                    : isPlainObject(debugResult.output)
                      ? Object.entries(debugResult.output).map(([k, v]) => (
                        <JsonNode key={k} name={k} value={v} media={mediaFields.get(k)} />
                      ))
                      : <JsonNode value={debugResult.output} />}
                </div>
              ) : (
                <div className="wf-noderun__box wf-noderun__box--empty wf-noderun__box--output">（无输出）</div>
              )}
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 便利贴颜色选项（5 档，与 data.color 字段对应） */
const NOTE_COLORS = ["yellow", "green", "blue", "purple", "orange"] as const;

/** 便利贴尺寸 clamp 范围：宽 160–640，高 80–480 */
const NOTE_W_MIN = 160, NOTE_W_MAX = 640, NOTE_H_MIN = 80, NOTE_H_MAX = 480;

/** 便利贴卡片：无 Handle、无运行状态；双击就地编辑，右上角色点切换颜色，
 *  右下角手柄拖拽调整宽高（width 默认 240；height=0 自动高度随内容全展开，
 *  显式设值后内容超出时内部滚动），尺寸落盘到节点 data */
function NoteCard({ id, data }: { id: string; data: NodeData }) {
  const content = String(data.content ?? "");
  const color = String(data.color ?? "purple");
  const width = Number(data.width ?? 240) || 240;
  const height = Number(data.height ?? 0) || 0; // 0 = 自动高度
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<{ w: number; h: number } | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const zoom = useViewportStore((s) => s.transform[2]); // transform = [x, y, zoom]

  const dispW = preview ? preview.w : width;
  const dispH = preview ? preview.h : height;
  const fixedH = dispH > 0;

  // 自动高度模式：textarea 高度随内容自适应（无滚轮、不收缩）；固定高度模式交给容器 flex/滚动
  useEffect(() => {
    if (!editing || fixedH || !taRef.current) return;
    const el = taRef.current;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }, [editing, draft, fixedH, dispW]);

  // 进入编辑态时自动聚焦 textarea，光标移到末尾
  useEffect(() => {
    if (editing && taRef.current) {
      taRef.current.focus();
      const len = taRef.current.value.length;
      taRef.current.setSelectionRange(len, len);
    }
  }, [editing]);

  function startEdit() {
    setDraft(content);
    setEditing(true);
  }

  /** 保存编辑：内容无变化则不触发 store 更新 */
  function commit() {
    if (draft !== content) patchWorkflowNodeData(id, { content: draft });
    setEditing(false);
  }

  function cancelEdit() {
    setEditing(false);
  }

  function onTextKeyDown(e: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
    }
  }

  function setColor(c: string) {
    patchWorkflowNodeData(id, { color: c });
  }

  /** 右下角拉伸手柄：屏幕位移 ÷ 画布 zoom = 画布位移，clamped 实时预览，松手落盘 */
  function startResize(e: ReactPointerEvent) {
    e.stopPropagation();
    const zoomNow = Math.max(0.05, zoom);
    const startW = dispW;
    const startH = dispH > 0 ? dispH : (cardRef.current ? cardRef.current.offsetHeight : 200);
    const sx = e.clientX;
    const sy = e.clientY;
    const clampSize = (cx: number, cy: number) => ({
      w: Math.round(Math.min(NOTE_W_MAX, Math.max(NOTE_W_MIN, startW + (cx - sx) / zoomNow))),
      h: Math.round(Math.min(NOTE_H_MAX, Math.max(NOTE_H_MIN, startH + (cy - sy) / zoomNow))),
    });
    const onMove = (ev: PointerEvent) => setPreview(clampSize(ev.clientX, ev.clientY));
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      const size = clampSize(ev.clientX, ev.clientY);
      setPreview(null);
      if (size.w !== width || size.h !== height) patchWorkflowNodeData(id, { width: size.w, height: size.h });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  const lines = content.split("\n");
  const firstLine = lines[0];
  const restLines = lines.slice(1);
  const isEmpty = content.trim() === "";

  /** 阻止画布拖拽/缩放事件冒泡（React Flow 约定） */
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return (
    <div
      ref={cardRef}
      className={`wf-node wf-node--note wf-note--${color}${fixedH ? " is-fixed-h" : ""}`}
      style={{ width: dispW, height: fixedH ? dispH : undefined }}
      onDoubleClick={(e) => { e.stopPropagation(); startEdit(); }}
      onMouseDown={stop}
    >
      {/* 右上角色点：只读态 hover 显示，编辑态常显（wf-note__colors--visible） */}
      <div className={`wf-note__colors${editing ? " wf-note__colors--visible" : ""}`}>
        {NOTE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={`wf-note__dot wf-note__dot--${c}${c === color ? " is-active" : ""}`}
            title={c}
            onMouseDown={stop}
            onClick={(e) => { e.stopPropagation(); setColor(c); }}
          />
        ))}
      </div>

      {editing ? (
        <textarea
          ref={taRef}
          className="wf-note__editor nodrag nopan"
          value={draft}
          rows={1}
          placeholder="输入便利贴内容…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onTextKeyDown}
          onBlur={commit}
          onMouseDown={stop}
        />
      ) : (
        <div className="wf-note__content">
          {/* 只读态正文区不加 nodrag：整卡（含文字）都是拖拽手柄；编辑态 textarea 保留 nodrag */}
          {isEmpty ? (
            <div className="wf-note__line wf-note__line--empty">（空白）</div>
          ) : (
            <>
              <div className="wf-note__line wf-note__line--first">{firstLine}</div>
              {restLines.map((line, i) => (
                <div key={i} className="wf-note__line">{line}</div>
              ))}
            </>
          )}
        </div>
      )}

      {/* 右下角拉伸手柄：拖拽调整宽高（屏幕位移 ÷ zoom = 画布位移） */}
      <div
        className="wf-note__resize nodrag nopan"
        title="拖拽调整大小"
        onPointerDown={startResize}
        onDoubleClick={(e) => e.stopPropagation()}
        onMouseDown={stop}
      />
    </div>
  );
}

/** 自定义节点：按 type 展示中文名与图标，按 data.__status 展示运行状态色 */
export function WorkflowNodeCard({ id, type, data }: NodeProps<FlowNode>) {
  const meta = NODE_META[type as WorkflowNodeType];
  const label = meta?.label ?? type ?? "节点";
  const category = meta?.category ?? "tool";
  const Icon = meta?.icon ?? Wrench;
  const status = typeof data.__status === "string" ? data.__status : "pending";
  const summary = nodeSummary(type ?? "", data);

  const tools = useMenuStore((s) => s.tools);
  const plugins = usePluginStore((s) => s.plugins);
  let refMissing = false;
  if (type === "tool") {
    const menu = text(data.menu);
    const name = text(data.name);
    refMissing = !!menu && !!name && !(tools[menu] ?? []).some((t) => t.name === name);
  }
  const pluginRef = type === "plugin"
    ? plugins.find((p) => p.id === text(data.plugin_id))
    : undefined;
  if (type === "plugin") {
    const pid = text(data.plugin_id);
    refMissing = !pid || (plugins.length > 0 && !pluginRef);
  }
  const pluginLabel = type === "plugin" ? (pluginRef?.name || text(data.plugin_name) || "插件") : label;
  // 工作流节点优先显示目标工作流名称，未选择目标时回退为「工作流」
  const cardLabel = type === "workflow"
    ? (text(data.workflow_name) || "工作流")
    : pluginLabel;
  const iconPath = type === "plugin"
    ? (text(data.icon_path) || pluginRef?.icon_path || "")
    : "";
  const [iconFailed, setIconFailed] = useState(false);

  // 便利贴节点：独立渲染分支，无 Handle、无状态色、无运行面板
  if (type === "note") {
    return (
      <div className="wf-nodewrap wf-nodewrap--note">
        <NoteCard id={id} data={data} />
      </div>
    );
  }

  // 分组容器节点：虚线容器，无 Handle、无运行面板、无状态色；
  // 尺寸由 React Flow style 控制，标签显示在左上角
  if (type === "group") {
    const groupLabel = text(data.label) || "分组";
    return (
      <div className="wf-nodewrap wf-nodewrap--group">
        <div className="wf-group">
          <div className="wf-group__label">{groupLabel}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="wf-nodewrap">
      <div
        className={`wf-node wf-node--${category} wf-node--status-${status}`}
        title={`${cardLabel} · ${STATUS_LABEL[status] ?? status}\n${summary}`}
      >
        {type !== "start" ? <Handle type="target" position={Position.Left} /> : null}
        <div className="wf-node__head">
          <span className="wf-node__icon">
            {iconPath && !iconFailed ? (
              <img
                className="wf-node__pluginicon"
                src={localMediaUrl(iconPath)}
                alt=""
                onError={() => setIconFailed(true)}
              />
            ) : <Icon size={13} />}
          </span>
          <span className="wf-node__label">{cardLabel}</span>
          {refMissing ? (
            <span className="wf-node__badge">{type === "plugin" ? "插件失效" : "引用失效"}</span>
          ) : null}
        </div>
        <div className="wf-node__summary">{summary}</div>
        {type === "if" ? (
          <>
            <Handle id="true" type="source" position={Position.Right} style={{ top: "34%" }} />
            <Handle id="false" type="source" position={Position.Right} style={{ top: "72%" }} />
            <span className="wf-node__branch wf-node__branch--true">是</span>
            <span className="wf-node__branch wf-node__branch--false">否</span>
          </>
        ) : type === "error" ? (
          <>
            <Handle id="ok" type="source" position={Position.Right} style={{ top: "34%" }} />
            <Handle id="error" type="source" position={Position.Right} style={{ top: "72%" }} />
            <span className="wf-node__branch wf-node__branch--ok">正常</span>
            <span className="wf-node__branch wf-node__branch--error">异常</span>
          </>
        ) : type !== "end" ? <Handle type="source" position={Position.Right} /> : null}
      </div>
      <NodeRunPanel nodeId={id} type={String(type ?? "")} input={data} />
    </div>
  );
}

/** React Flow nodeTypes：所有类型共用同一个展示组件（按 type 分支） */
export const nodeTypes = Object.fromEntries(
  NODE_ORDER.map((t) => [t, WorkflowNodeCard]),
);
