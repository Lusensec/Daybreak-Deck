import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import {
  Camera, Clock, Code2, Flag, Globe, Keyboard, LoaderCircle,
  MousePointerClick, Play, ScanText, Send, Terminal, Wrench,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useMenuStore } from "../menu/store";
import type { WorkflowNodeType } from "./store";

/** React Flow 节点数据：__status 由运行引擎（Task 9）写入 */
export interface NodeData extends Record<string, unknown> {
  __status?: string;
}

export type FlowNode = Node<NodeData, string>;

export type NodeCategory = "system" | "tool" | "browser";

export interface NodeMeta {
  type: WorkflowNodeType;
  label: string;
  category: NodeCategory;
  icon: LucideIcon;
  defaultData: Record<string, unknown>;
}

export const CATEGORY_LABEL: Record<NodeCategory, string> = {
  system: "系统节点",
  tool: "工具节点",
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

/** 节点类型元数据：中文名 / 图标 / 分类 / 默认 data（与后端节点 data 结构对齐） */
export const NODE_META: Record<WorkflowNodeType, NodeMeta> = {
  start: { type: "start", label: "开始", category: "system", icon: Play, defaultData: {} },
  end: { type: "end", label: "结束", category: "system", icon: Flag, defaultData: {} },
  tool: { type: "tool", label: "工具", category: "tool", icon: Wrench, defaultData: { menu: "", name: "" } },
  command: {
    type: "command", label: "命令", category: "tool", icon: Terminal,
    defaultData: { command: "", cwd: "", timeout: 30 },
  },
  http: {
    type: "http", label: "HTTP 请求", category: "tool", icon: Send,
    defaultData: { method: "GET", url: "", headers: "", body: "", timeout: 15 },
  },
  delay: { type: "delay", label: "延时", category: "tool", icon: Clock, defaultData: { seconds: 1 } },
  browser_open: {
    type: "browser_open", label: "打开网页", category: "browser", icon: Globe,
    defaultData: { url: "", timeout: 30 },
  },
  browser_wait: {
    type: "browser_wait", label: "等待元素", category: "browser", icon: LoaderCircle,
    defaultData: { selector: "", timeout: 15, visible: true },
  },
  browser_click: {
    type: "browser_click", label: "点击元素", category: "browser", icon: MousePointerClick,
    defaultData: { selector: "", timeout: 15, use_cdp: false },
  },
  browser_input: {
    type: "browser_input", label: "输入文本", category: "browser", icon: Keyboard,
    defaultData: { selector: "", text: "", timeout: 15 },
  },
  browser_extract: {
    type: "browser_extract", label: "提取内容", category: "browser", icon: ScanText,
    defaultData: { selector: "", mode: "text", attr: "", timeout: 15 },
  },
  browser_js: {
    type: "browser_js", label: "执行 JS", category: "browser", icon: Code2,
    defaultData: { script: "", timeout: 15 },
  },
  browser_screenshot: {
    type: "browser_screenshot", label: "截图", category: "browser", icon: Camera,
    defaultData: { full_page: false },
  },
};

/** 节点面板按分类展示的顺序 */
export const NODE_ORDER: WorkflowNodeType[] = [
  "start", "end", "tool", "command", "http", "delay",
  "browser_open", "browser_wait", "browser_click", "browser_input",
  "browser_extract", "browser_js", "browser_screenshot",
];

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 节点卡片上的一行摘要（不参与运行，仅便于识别） */
export function nodeSummary(type: string, data: Record<string, unknown>): string {
  switch (type) {
    case "start": return "流程入口";
    case "end": return "流程出口";
    case "tool": {
      const menu = text(data.menu);
      const name = text(data.name);
      return menu || name ? `${menu || "?"} / ${name || "未选择"}` : "未选择工具";
    }
    case "command": return text(data.command) || "未配置命令";
    case "http": return `${text(data.method) || "GET"} ${text(data.url) || "未配置 URL"}`;
    case "delay": return `${Number(data.seconds ?? 1)} 秒`;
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

/** 自定义节点：按 type 展示中文名与图标，按 data.__status 展示运行状态色 */
export function WorkflowNodeCard({ type, data }: NodeProps<FlowNode>) {
  const meta = NODE_META[type as WorkflowNodeType];
  const label = meta?.label ?? type ?? "节点";
  const category = meta?.category ?? "tool";
  const Icon = meta?.icon ?? Wrench;
  const status = typeof data.__status === "string" ? data.__status : "pending";
  const summary = nodeSummary(type ?? "", data);

  const tools = useMenuStore((s) => s.tools);
  let refMissing = false;
  if (type === "tool") {
    const menu = text(data.menu);
    const name = text(data.name);
    refMissing = !!menu && !!name && !(tools[menu] ?? []).some((t) => t.name === name);
  }

  return (
    <div
      className={`wf-node wf-node--${category} wf-node--status-${status}`}
      title={`${label} · ${STATUS_LABEL[status] ?? status}\n${summary}`}
    >
      {type !== "start" ? <Handle type="target" position={Position.Left} /> : null}
      <div className="wf-node__head">
        <Icon size={13} />
        <span className="wf-node__label">{label}</span>
        {refMissing ? <span className="wf-node__badge">引用失效</span> : null}
      </div>
      <div className="wf-node__summary">{summary}</div>
      {type !== "end" ? <Handle type="source" position={Position.Right} /> : null}
    </div>
  );
}

/** React Flow nodeTypes：所有类型共用同一个展示组件（按 type 分支） */
export const nodeTypes = Object.fromEntries(
  NODE_ORDER.map((t) => [t, WorkflowNodeCard]),
);
