import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ClipboardEvent as ReactClipboardEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type UIEvent as ReactUIEvent,
} from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  Activity, ArrowLeft, ArrowUp, Bot, Brain, Check, CheckCircle2, ChevronDown,
  ChevronLeft, ChevronRight, Clock, Copy, ExternalLink, FileText, Folder, FolderOpen,
  Globe, History, Layers, Loader2, PanelRight, Paperclip, Pencil, Plus, RefreshCw, Settings,
  ShieldCheck, Sparkles, Square, Trash2, Wrench, Workflow as WorkflowIcon, X, XCircle, Zap,
} from "lucide-react";
import { BridgeCommandError, sendCommand, subscribeEvent, uploadAgentFile, genId, apiUrl, bridgeToken, type AgentUploadFile } from "../services/ws";
import { useToast } from "../components/toast";
import { confirmOpen } from "../components/ConfirmDialog";
import { promptOpen } from "../components/PromptDialog";
import { PromptOptimizeDialog } from "../components/PromptOptimizeDialog";
import { AgentHistoryPopover } from "../features/agent/AgentHistoryPopover";
import { AgentUsagePopover } from "../features/agent/AgentUsagePopover";
import { AgentSidebar } from "../features/agent/AgentSidebar";
import { RichComposer, type RichComposerHandle } from "../features/agent/RichComposer";
import { AgentTabBar } from "../features/agent/AgentTabBar";
import { useAgentTabs } from "../features/agent/tabs";
import { Markdown } from "../features/chat/Markdown";
import { AgentSkillPicker } from "../features/workflow/agent/pickers/AgentSkillPicker";
import { AgentKnowledgePicker } from "../features/workflow/agent/pickers/AgentKnowledgePicker";
import { useSkillStore } from "../features/workflow/skills";
import { useKnowledgeStore } from "../features/workflow/knowledge";
import { useMcpStore, type McpServer } from "../features/workflow/mcp";
import { useSubagentStore } from "../features/workflow/subagents";
import { usePluginStore, savedDefaultsOf } from "../features/workflow/plugins";
import { useSettingsModal } from "../store/settingsModal";
import { createPortal } from "react-dom";
import {
  AgentMcpPicker, AgentPluginToolPicker, AgentSubagentPicker,
  KnowledgeManagerModal, SkillLibraryModal,
} from "../features/workflow/managers";
import { useBrowserStore, normalizeUrl } from "../features/browser/store";
import { ProfileManager, type BrowserProfile } from "../features/browser/ProfileManager";
import { useLiveAgentRun } from "../features/agent/liveAgentRun";
import {
  useLiveRun, type LiveRunSnapshot, type ToolStatus, type ToolRow, type TimelineItem,
} from "../features/agent/liveRun";
import "./WorkflowPage.css";
import "./AgentsPage.css";

/** ============================ 类型 ============================ */
interface AgentSummary {
  id: string;
  name: string;
  description: string;
  revision: number;
  tool_count: number;
  skill_count: number;
  knowledge_count: number;
  usage_count: number;
  updated_at: string;
}

interface AgentDoc {
  id: string;
  revision: number;
  name: string;
  description: string;
  system_prompt: string;
  temperature: number;
  max_tokens: number;
  max_input_tokens: number;
  reasoning_effort: string;
  model_override: string;
  mode: ChatMode;
  max_steps: number;
  /** 记忆自动沉淀开关（缺省 true）：轮末自动把值得记住的信息并入专属记忆 */
  auto_memory: boolean;
  timeout: number;
  tools: string[];
  tool_params: Record<string, Record<string, unknown>>;
  knowledge: string[];
  knowledge_bases: string[];
  skills: string[];
  workspace: string;
  /** 浏览器 Profile 隔离：空 = shared（共享 profile），非空为私有 profile id */
  browser_profile_id: string;
  created_at?: string;
  updated_at?: string;
}

interface AgentReference {
  workflow_id: string;
  workflow_name: string;
  node_id: string;
}

/** 时间线/工具行类型统一由应用级快照模块提供（AppShell 常驻聚合事件时也用它） */

/** 落盘的轻量工作记录（历史消息回看用，不含思考全文） */
interface WorkMeta {
  tools?: string[];
  duration_ms?: number;
  usage?: Record<string, unknown>;
  /** 历史消息回看：运行过程明细（思考 / 工具 / 中间文本），后端落盘字段名固定 */
  detail?: Array<{
    kind: "thinking" | "tool" | "text";
    round?: number;
    text?: string;
    name?: string;
    status?: string;
    args?: unknown;
    result_preview?: string;
    result_chars?: number;
    duration_ms?: number;
    error?: string;
    content?: string;
  }>;
}

interface ChatMessage {
  id?: string;
  role: "user" | "assistant";
  content: string;
  attachmentNames?: string[];
  /** 附件文件路径（图片类渲染缩略图，经 /api/local-file 读取） */
  attachPaths?: string[];
  /** 本条助手消息是否仍在流式生成 */
  streaming?: boolean;
  /** 流式阶段的工具/轮次状态 */
  status?: string;
  /** 流式时间线：思考块 / 工具行 / 正文块 */
  timeline?: TimelineItem[];
  /** 各折叠项展开状态（key 为 thinking/tool 行 key） */
  expanded?: Record<string, boolean>;
  /** 历史压缩摘要：渲染为可折叠块，不是普通对话气泡 */
  isHistorySummary?: boolean;
  /** 落盘的工作记录摘要 */
  workMeta?: WorkMeta;
  /** 发送/完成时间戳（ISO 8601，UTC） */
  sentAt?: string;
}

type ChatMode = "manual" | "auto";

interface ApprovalRequest {
  pending_id: string;
  request_id: string;
  tool: string;
  args: Record<string, unknown>;
  status: "pending" | "approved" | "rejected";
}

const CHAT_MODES: Array<{
  value: ChatMode;
  label: string;
  short: string;
  desc: string;
  icon: typeof ShieldCheck;
  warn?: boolean;
}> = [
  { value: "manual", label: "手动审批", short: "审批", desc: "危险操作逐次确认，读取与查询直接执行", icon: ShieldCheck },
  { value: "auto", label: "自动执行", short: "自动", desc: "校验通过后直接运行所有已启用工具", icon: Zap, warn: true },
];

/** localStorage 键：首次切换到自动执行的确认标记（确认后不再提示） */
const AUTO_MODE_CONFIRM_KEY = "daybreak.deck.agents.autoModeConfirmed";

/** 思考等级下拉选项：默认 = none */
const REASONING_EFFORTS: Array<{ value: string; label: string; desc: string }> = [
  { value: "none", label: "默认", desc: "关闭思考" },
  { value: "minimal", label: "minimal", desc: "最简思考" },
  { value: "low", label: "low", desc: "低思考" },
  { value: "medium", label: "medium", desc: "中等思考" },
  { value: "high", label: "high", desc: "深度思考" },
  { value: "xhigh", label: "xhigh", desc: "更高深度" },
  { value: "max", label: "max", desc: "最大思考" },
];

/** 模型下拉条目（llm.list 的 models 元素） */
interface ChatModelEntry {
  id: string;
  name: string;
  model?: string;
  display_name?: string;
  enabled?: boolean;
  /** 该模型支持图片输入（视觉理解）；未勾选时禁止附加图片 */
  vision?: boolean;
  /** 该模型可选的思考档位；空/未配置表示不限制 */
  reasoning_efforts?: string[];
}

/** JSON / 数组结果美化：可解析时按缩进展示，其余原样返回 */
function prettyJson(text: string): string {
  const t = text.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return text;
  try {
    const parsed = JSON.parse(t);
    if (parsed === null || typeof parsed !== "object") return text;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return text;
  }
}

function toolLabel(tool: string): string {
  const key = tool.includes(":") ? tool.split(":").pop() || tool : tool;
  const labels: Record<string, string> = {
    run_command: "执行命令",
    read_file: "读取文件",
    write_file: "写入文件",
    pick_file: "选择文件",
    save_memory: "保存记忆",
    browser_click: "点击网页元素",
    browser_input: "向网页输入内容",
    browser_js: "执行网页 JavaScript",
  };
  return labels[key] || key;
}

function approvalSummary(tool: string, args: Record<string, unknown>): string {
  const key = tool.includes(":") ? tool.split(":").pop() || tool : tool;
  const value = (v: unknown) => String(v ?? "").trim();
  if (key === "run_command") return value(args.command) || value(args.cmd) || "准备执行 Shell 命令";
  if (key === "write_file") return value(args.path) || value(args.file) || "准备写入工作区文件";
  if (key === "pick_file") return value(args.title) || "准备打开文件选择对话框";
  if (key === "save_memory") {
    const scope = value(args.scope) === "global" ? "全局共享记忆" : "本 Agent 专属记忆";
    return `准备覆盖保存${scope}`;
  }
  if (key === "browser_click") return value(args.selector) || "准备点击页面元素";
  if (key === "browser_input") return value(args.selector) || value(args.text) || "准备向页面输入内容";
  if (key === "browser_js") return value(args.script) || value(args.code) || "准备执行 JavaScript";
  return JSON.stringify(args);
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "";
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`;
}

function toolStatusText(tool: ToolRow): string {
  switch (tool.status) {
    case "running": return "执行中…";
    case "waiting": return "等待确认";
    case "denied": return "已拒绝";
    case "error": return "执行失败";
    default: return formatDuration(tool.durationMs) || "完成";
  }
}

/** 工具行状态图标 */
function ToolStatusIcon({ tool }: { tool: ToolRow }) {
  switch (tool.status) {
    case "running": return <Loader2 size={12} className="spin" />;
    case "waiting": return <Clock size={12} />;
    case "done": return <Check size={12} />;
    case "denied": return <X size={12} />;
    case "error": return <XCircle size={12} />;
  }
}

/** 思考块：流式追加思考文本，完成后自动折叠，可手动展开回看 */
function ThinkingBlock({ item, open, onToggle }: {
  item: Extract<TimelineItem, { kind: "thinking" }>;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={"agents-thinking" + (open ? " is-open" : "")}>
      <button type="button" className="agents-thinking__head" onClick={onToggle}>
        <Brain size={13} />
        <span>{item.finished ? "思考完成" : "思考中…"}</span>
        {!item.finished ? <Loader2 size={11} className="spin" /> : null}
        <ChevronRight size={12} className={"agents-collapse" + (open ? " is-open" : "")} />
      </button>
      {open && item.text ? <div className="agents-thinking__body">{item.text}</div> : null}
    </div>
  );
}

/** 历史压缩摘要：历史过长时后端把早期对话压成摘要，此处作为可折叠块展示在历史顶部 */
function HistorySummaryBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={"agents-thinking" + (open ? " is-open" : "")}>
      <button type="button" className="agents-thinking__head" onClick={() => setOpen((v) => !v)}>
        <Brain size={13} />
        <span>早期对话已压缩为摘要</span>
        <ChevronRight size={12} className={"agents-collapse" + (open ? " is-open" : "")} />
      </button>
      {open ? <div className="agents-thinking__body">{text}</div> : null}
    </div>
  );
}

/** 工具行：每行工作明细，展开可见参数与结果预览 */
function ToolBlock({ item, open, onToggle }: {
  item: Extract<TimelineItem, { kind: "tool" }>;
  open: boolean;
  onToggle: () => void;
}) {
  const tool = item.tool;
  // JSON / 数组结果美化展示：可解析时按缩进渲染，其余原样文本
  const prettyResult = tool.resultPreview ? prettyJson(tool.resultPreview) : "";
  return (
    <div className={
      "agents-tool"
      + (open ? " is-open" : "")
      + (tool.status === "error" ? " is-error" : "")
      + (tool.status === "denied" ? " is-denied" : "")
      + (tool.status === "waiting" ? " is-waiting" : "")
    }>
      <button type="button" className="agents-tool__head" onClick={onToggle}>
        <ToolStatusIcon tool={tool} />
        <Wrench size={11} className="agents-tool__wrench" />
        <span className="agents-tool__name">{toolLabel(tool.name)}</span>
        <span className="agents-tool__sub">{toolStatusText(tool)}</span>
        {tool.args ? <span className="agents-tool__hint">详情</span> : null}
        <ChevronRight size={12} className={"agents-collapse" + (open ? " is-open" : "")} />
      </button>
      {open ? (
        <div className="agents-tool__body">
          {tool.args && Object.keys(tool.args).length > 0 ? (
            <div className="agents-tool__field">
              <span className="agents-tool__field-label">参数</span>
              <pre className="agents-tool__pre">
                {JSON.stringify(tool.args, null, 2).slice(0, 2000)}
              </pre>
            </div>
          ) : null}
          {tool.resultPreview ? (
            <div className="agents-tool__field">
              <span className="agents-tool__field-label">
                结果{tool.resultChars && tool.resultChars > tool.resultPreview.length
                  ? `（共 ${tool.resultChars} 字符，已截断）` : ""}
              </span>
              <pre className="agents-tool__pre">{prettyResult}</pre>
            </div>
          ) : null}
          {tool.error ? (
            <div className="agents-tool__field">
              <span className="agents-tool__field-label">错误</span>
              <pre className="agents-tool__pre is-error">{tool.error}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 「运行过程」容器：正文置顶后折叠收纳 思考块 / 工具行 / 中间文本块。
 * 替代完成后独立的 WorkMetaBlock 摘要行；历史消息与流式收尾共用。
 */
function ProcessBlock({ msg, onToggle }: {
  msg: ChatMessage;
  onToggle: (msgId: string | undefined, key: string) => void;
}) {
  const timeline = msg.timeline ?? [];
  const meta = msg.workMeta;
  // 复用 WorkMetaBlock 摘要拼接逻辑：工具调用次数 / 耗时 / tokens
  const tools = meta?.tools?.filter(Boolean) ?? [];
  const usage = meta?.usage ?? {};
  const tokens = Number(usage.total_tokens ?? usage.tokens ?? 0);
  const summary = [
    tools.length ? `${tools.length} 次工具调用` : null,
    formatDuration(meta?.duration_ms) || null,
    tokens > 0 ? `${tokens} tokens` : null,
  ].filter(Boolean).join(" · ");
  // 无任何内容时整个组件不渲染
  if (timeline.length === 0 && !summary) return null;

  const open = msg.expanded?.["process"] ?? false;
  // 收尾后与 msg.content 相同的最后一个 text 块已被正文统一渲染，去重跳过
  const lastNonEmptyText = timeline.length > 0
    ? [...timeline].reverse().find(
      (t) => t.kind === "text" && t.content.trim() !== "")
    : undefined;

  return (
    <div className={"agents-process" + (open ? " is-open" : "")}>
      <button
        type="button"
        className="agents-process__head"
        onClick={() => onToggle(msg.id, "process")}
      >
        <CheckCircle2 size={13} />
        <span>运行过程{summary ? ` · ${summary}` : ""}</span>
        <ChevronRight size={12} className={"agents-collapse" + (open ? " is-open" : "")} />
      </button>
      {open ? (
        <div className="agents-process__body">
          {timeline.map((item) => {
            if (item.kind === "thinking") {
              return (
                <ThinkingBlock
                  key={item.key}
                  item={item}
                  open={Boolean(msg.expanded?.[item.key])}
                  onToggle={() => onToggle(msg.id, item.key)}
                />
              );
            }
            if (item.kind === "tool") {
              return (
                <ToolBlock
                  key={item.key}
                  item={item}
                  open={Boolean(msg.expanded?.[item.key])}
                  onToggle={() => onToggle(msg.id, item.key)}
                />
              );
            }
            // 与 msg.content 完全相同的最后一个 text 块跳过，避免重复
            if (lastNonEmptyText === item) return null;
            if (!item.content) return null;
            return <Markdown skillChips key={item.key} className="chat-md">{item.content}</Markdown>;
          })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 消息 meta 行：时间（紧凑）+（仅助手）token 用量 +（仅助手）耗时 + 复制按钮。
 * 复制后图标短暂切为 Check + 「已复制」文字，1.5s 还原。
 */
function MessageMeta({ role, sentAt, tokens, tokenTitle, durationMs, copyText }: {
  role: "user" | "assistant";
  sentAt?: string;
  tokens?: number;
  tokenTitle?: string;
  durationMs?: number;
  copyText: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch { /* 静默忽略 */ }
  };

  const timeText = useMemo(() => {
    if (!sentAt) return undefined;
    const d = new Date(sentAt);
    if (Number.isNaN(d.getTime())) return undefined;
    return d.toLocaleString("zh-CN", {
      month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
  }, [sentAt]);

  const durText = role === "assistant" ? formatDuration(durationMs) : "";
  const tokenText = role === "assistant" && tokens && tokens > 0 ? `${tokens} tokens` : "";

  return (
    <div className={role === "user" ? "agents-chat__meta agents-chat__meta--user" : "agents-chat__meta"}>
      {timeText ? <span>{timeText}</span> : null}
      {tokenText ? <span title={tokenTitle || undefined}>{tokenText}</span> : null}
      {durText ? <span>{durText}</span> : null}
      <button
        type="button"
        className={"agents-chat__meta-copy" + (copied ? " is-copied" : "")}
        onClick={handleCopy}
        title={copied ? "已复制" : "复制"}
      >
        {copied ? <Check size={11} /> : <Copy size={11} />}
        {copied ? <span className="agents-chat__meta-copied-text">已复制</span> : null}
      </button>
    </div>
  );
}

/**
 * 助手消息渲染：
 * - 流式中 → 思考块（可折叠）+ 工具行（逐行明细）+ 正文块，按发生顺序展示
 * - 完成后 → 「运行过程」容器（折叠收纳思考/工具/中间文本）在上，最终回答正文在其下
 * 收尾后最后一块正文与 msg.content 相同，避免重复渲染。
 */
function AssistantMessageContent({ msg, onToggle }: {
  msg: ChatMessage;
  onToggle: (msgId: string | undefined, key: string) => void;
}) {
  const timeline = msg.timeline ?? [];
  const idle = msg.streaming && !msg.content && timeline.length === 0;
  // 流式中：维持原渲染路径；完成后：正文置顶 + ProcessBlock
  if (msg.streaming) {
    return (
      <div className={"agents-chat__bubble" + (idle ? " agents-chat__bubble--thinking" : "")}>
        {timeline.length > 0 ? (
          <div className="agents-chat__timeline">
            {timeline.map((item) => {
              if (item.kind === "thinking") {
                return (
                  <ThinkingBlock
                    key={item.key}
                    item={item}
                    open={Boolean(msg.expanded?.[item.key])}
                    onToggle={() => onToggle(msg.id, item.key)}
                  />
                );
              }
              if (item.kind === "tool") {
                return (
                  <ToolBlock
                    key={item.key}
                    item={item}
                    open={Boolean(msg.expanded?.[item.key])}
                    onToggle={() => onToggle(msg.id, item.key)}
                  />
                );
              }
              // 流式中的正文块全部正常渲染（末尾块与 msg.content 同步由 bubble 内容统一渲染）
              if (!item.content) return null;
              return <Markdown skillChips key={item.key} className="chat-md">{item.content}</Markdown>;
            })}
          </div>
        ) : null}
        {msg.content ? <Markdown skillChips className="chat-md">{msg.content}</Markdown> : null}
        <span className="agents-chat__streaming">
          {msg.content ? <span className="agents-chat__cursor" /> : (
            <><Loader2 size={13} className="spin" /> {msg.status || "正在思考…"}</>
          )}
        </span>
      </div>
    );
  }
  // 完成后：「运行过程」容器在上（可折叠），其下为最终回答正文
  const meta = msg.workMeta;
  const usage = (meta?.usage ?? {}) as Record<string, unknown>;
  const tokens = Number(usage.total_tokens ?? usage.tokens ?? 0);
  // 悬停 token 数可见本轮回路的明细（提示词/生成）
  const tokenTitle = (() => {
    const parts: string[] = [];
    const p = Number(usage.prompt_tokens ?? 0);
    const c = Number(usage.completion_tokens ?? 0);
    if (p > 0) parts.push(`提示词 ${p}`);
    if (c > 0) parts.push(`生成 ${c}`);
    return parts.length ? `本轮 ${parts.join(" · ")}，共 ${tokens}` : undefined;
  })();
  return (
    <div className={"agents-chat__bubble"}>
      <ProcessBlock msg={msg} onToggle={onToggle} />
      {msg.content ? <Markdown skillChips className="chat-md">{msg.content}</Markdown> : null}
      <MessageMeta
        role="assistant"
        sentAt={msg.sentAt}
        tokens={tokens}
        tokenTitle={tokenTitle}
        durationMs={meta?.duration_ms}
        copyText={msg.content}
      />
    </div>
  );
}

const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "bmp",
  "pdf", "txt", "md", "json", "csv", "yaml", "yml",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx",
]);

const BUILTIN_TOOLS = [
  { name: "run_command", label: "执行命令", desc: "在工作区执行 shell 命令（手动模式需确认）" },
  { name: "read_file", label: "读取文件", desc: "读取工作区内的文本文件" },
  { name: "write_file", label: "写入文件", desc: "写入工作区内的文本文件（手动模式需确认）" },
  { name: "list_files", label: "列出文件", desc: "列出工作区目录内容" },
  { name: "pick_file", label: "选择文件", desc: "弹原生对话框由你选择本地文件：文本回内容，图片在视觉模型下可直接查看" },
  { name: "http_request", label: "HTTP 请求", desc: "发起 HTTP/HTTPS 请求" },
];

const BROWSER_TOOLS = [
  { name: "browser_open", label: "打开网页", desc: "browser_open" },
  { name: "browser_wait", label: "等待元素", desc: "browser_wait" },
  { name: "browser_click", label: "点击元素", desc: "browser_click（手动模式需确认）" },
  { name: "browser_input", label: "输入文本", desc: "browser_input（手动模式需确认）" },
  { name: "browser_extract", label: "提取内容", desc: "browser_extract" },
  { name: "browser_js", label: "执行 JS", desc: "browser_js（手动模式需确认）" },
  { name: "browser_screenshot", label: "页面截图", desc: "browser_screenshot" },
  { name: "browser_pick", label: "选取元素", desc: "browser_pick 枚举视口内可点击元素（编号+坐标），选择器写不出时用它定位" },
];

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function formatTime(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentAllowed(file: File): boolean {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return ALLOWED_EXTENSIONS.has(ext);
}

/** 本地媒体经桥接接口读取（页面无法直接加载 file://），用于图片附件缩略图 */
function localAgentFileUrl(path: string): string {
  return apiUrl(`/api/local-file?path=${encodeURIComponent(path)}&token=${encodeURIComponent(bridgeToken())}`);
}

/**
 * 落盘的历史正文尾部带有后端追加的 "[附件：a.png, b.txt]" 标记。
 * 附件已由缩略图 / 文件名单独呈现，展示前剥掉这段标记并解析出文件名兜底。
 */
function splitAttachmentMark(content: string): { text: string; names: string[] } {
  const m = content.match(/(?:\r?\n)*\[附件：([^\]\n]*)\]\s*$/);
  if (!m) return { text: content, names: [] };
  const names = m[1].split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  return { text: content.slice(0, m.index ?? 0).replace(/\s+$/, ""), names };
}

/** 触发菜单状态：`/` 选技能、`@` 选工作区文件/文件夹 */
interface MentionState {
  trigger: "/" | "@";
  /** 触发字符在输入中的起始下标（含） */
  start: number;
  /** 触发字符之后、光标之前的过滤词 */
  query: string;
  /** 整个触发词的结束下标（含光标之后的剩余字符，替换时一并删除） */
  end: number;
}

/** 工作区文件/文件夹条目（与 AgentSidebar 的 workspace.list 结果一致） */
interface WorkspaceEntry {
  path: string;
  type: "dir" | "file";
  size: number;
}

/**
 * 从光标向前找最近的 `/` 或 `@` 触发字符：
 * 合法条件是位于行首或空白之后（排除 10/20、a@b 之类），
 * 且触发字符到光标之间不含空白（`/ ` 即失效）。
 */
function detectMention(value: string, cursor: number): MentionState | null {
  const before = value.slice(0, cursor);
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === " " || ch === "\t" || ch === "\n") return null;
    if (ch === "/" || ch === "@") {
      const prev = i > 0 ? before[i - 1] : "";
      if (prev !== "" && !/\s/.test(prev)) return null;
      let end = cursor;
      while (end < value.length && !/\s/.test(value[end])) end++;
      return { trigger: ch, start: i, query: before.slice(i + 1), end };
    }
  }
  return null;
}

function normalizeDoc(raw: unknown): AgentDoc {
  const data = (raw && typeof raw === "object" ? raw : {}) as Partial<AgentDoc>;
  const list = (value: unknown) => (Array.isArray(value)
    ? value.filter((x): x is string => typeof x === "string")
    : []);
  return {
    id: String(data.id ?? ""),
    revision: Number(data.revision) || 1,
    name: String(data.name ?? ""),
    description: String(data.description ?? ""),
    system_prompt: String(data.system_prompt ?? ""),
    temperature: Number(data.temperature ?? 0.7),
    max_tokens: Number(data.max_tokens ?? 65536),
    max_input_tokens: Number(data.max_input_tokens ?? 456704),
    reasoning_effort: String(data.reasoning_effort ?? ""),
    model_override: String(data.model_override ?? ""),
    mode: String(data.mode ?? "manual") === "auto" ? "auto" : "manual",
    max_steps: Number(data.max_steps ?? 50),
    // 缺省开：旧档案无该字段时按 true 处理（与后端 _normalize 缺省一致）
    auto_memory: data.auto_memory === undefined ? true : data.auto_memory === true,
    timeout: Number(data.timeout ?? 600),
    tools: list(data.tools),
    tool_params: (data.tool_params && typeof data.tool_params === "object"
      ? data.tool_params as Record<string, Record<string, unknown>>
      : {}),
    knowledge: list(data.knowledge),
    knowledge_bases: list(data.knowledge_bases),
    skills: list(data.skills),
    workspace: String(data.workspace ?? ""),
    // 浏览器 profile 隔离：空 = shared（共享 profile）
    browser_profile_id: String(data.browser_profile_id ?? ""),
    created_at: String(data.created_at ?? ""),
    updated_at: String(data.updated_at ?? ""),
  };
}

/** 系统提示词 AI 优化时传给后端的上下文：让优化器只基于已有能力改写，不虚构工具 */
function agentPromptContext(doc: AgentDoc, fallbackModel: string): Record<string, unknown> {
  return {
    name: doc.name || "Agent",
    model: doc.model_override || fallbackModel,
    tools: doc.tools,
    workspace: doc.workspace,
    knowledge: doc.knowledge_bases,
    skills: doc.skills,
  };
}

/** ============================ 全部 Agent 首页 ============================ */
export function AgentListPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  // 原生子窗口（?float=1，FloatShell 嵌套路由复用本页）：不渲染 Agent 标签栏（主窗口布局件），
  // 改挂「只读 + 主窗口打开」横幅
  const inFloat = new URLSearchParams(window.location.search).has("float");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const r = await sendCommand("agent.list", {});
      const list = Array.isArray(r.agents) ? r.agents : [];
      setAgents(list.map((raw) => {
        const item = (raw && typeof raw === "object" ? raw : {}) as Partial<AgentSummary>;
        return {
          id: String(item.id ?? ""),
          name: String(item.name ?? ""),
          description: String(item.description ?? ""),
          revision: Number(item.revision) || 1,
          tool_count: Number(item.tool_count) || 0,
          skill_count: Number(item.skill_count) || 0,
          knowledge_count: Number(item.knowledge_count) || 0,
          usage_count: Number(item.usage_count) || 0,
          updated_at: String(item.updated_at ?? ""),
        };
      }).filter((item) => item.id));
    } catch (e) {
      setError(`加载 Agent 列表失败：${errText(e)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // 列表页挂载时重置激活标签，让顶部菜单「Agent」按钮指回列表页
  useEffect(() => {
    useAgentTabs.getState().setActive("");
  }, []);

  async function submitCreate() {
    if (busy) return;
    setBusy(true);
    try {
      const name = newName.trim() || "未命名 Agent";
      const r = await sendCommand("agent.create", { name });
      const agent = normalizeDoc(r.agent);
      useAgentTabs.getState().ensure(agent.id, agent.name);
      toast.ok(`已创建 Agent「${agent.name}」`);
      setCreating(false);
      navigate(`/agents/${encodeURIComponent(agent.id)}`);
    } catch (e) {
      toast.err(`创建 Agent 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function renameAgent(item: AgentSummary) {
    const name = await promptOpen(`重命名 Agent「${item.name || "未命名 Agent"}」`, item.name);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) {
      toast.err("Agent 名称不能为空");
      return;
    }
    try {
      const r = await sendCommand("agent.get", { id: item.id });
      const doc = normalizeDoc(r.agent);
      await sendCommand("agent.save", {
        agent: { ...doc, name: trimmed },
        expected_revision: doc.revision,
      });
      toast.ok(`已重命名为「${trimmed}」`);
      useAgentTabs.getState().rename(item.id, trimmed);
      void load();
    } catch (e) {
      toast.err(`重命名失败：${errText(e)}`);
    }
  }

  async function duplicateAgent(item: AgentSummary) {
    try {
      const r = await sendCommand("agent.duplicate", { id: item.id });
      const copy = normalizeDoc(r.agent);
      toast.ok(`已复制为「${copy.name}」`);
      void load();
    } catch (e) {
      toast.err(`复制失败：${errText(e)}`);
    }
  }

  async function deleteAgent(item: AgentSummary) {
    const ok = await confirmOpen({
      title: "删除 Agent",
      message: item.usage_count > 0
        ? `「${item.name}」正被 ${item.usage_count} 个 Agent 节点引用，删除后这些节点运行时会报错。确定删除？`
        : `确定删除 Agent「${item.name}」？该操作不可恢复。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("agent.delete", { id: item.id });
      useAgentTabs.getState().close(item.id);
      toast.ok(`已删除「${item.name}」`);
      void load();
    } catch (e) {
      toast.err(`删除失败：${errText(e)}`);
    }
  }

  /** 打开详情前先登记标签，保证顶部标签栏立即出现 */
  function openAgent(item: AgentSummary) {
    useAgentTabs.getState().ensure(item.id, item.name);
    navigate(`/agents/${encodeURIComponent(item.id)}`);
  }

  return (
    <div className="wf-page">
      {inFloat ? (
        <div className="agents-float-banner">
          <span>只读子窗口 · 管理操作请回主窗口</span>
          <button
            type="button"
            className="wf-btn"
            title="关闭当前子窗口并定位主窗口的 Agent 页"
            onClick={() => void sendCommand("window.navigate", { path: "/agents" }).catch(() => {})}
          >
            <ExternalLink size={13} /> 主窗口打开
          </button>
        </div>
      ) : (
        <AgentTabBar />
      )}
      <div className="wf-topbar">
        <span className="wf-topbar__title"><Bot size={15} /> Agent</span>
        <div className="wf-topbar__spacer" />
        <button className="wf-btn" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} className={loading ? "spin" : ""} /> 刷新
        </button>
        <button className="wf-btn primary" onClick={() => { setNewName(""); setCreating(true); }}>
          <Plus size={14} /> 新建 Agent
        </button>
      </div>

      <div className="wf-list">
        {loading && agents.length === 0 ? (
          <div className="wf-empty"><Loader2 size={16} className="spin" /> 加载 Agent 列表中…</div>
        ) : error ? (
          <div className="wf-empty">
            <div>{error}</div>
            <div className="wf-empty__hint">请确认桥接服务已启动</div>
          </div>
        ) : agents.length === 0 ? (
          <div className="wf-empty">
            <div>还没有 Agent</div>
            <div className="wf-empty__hint">
              点击右上角「新建 Agent」，定义系统提示词、工具、技能与知识库；工作流 Agent 节点可直接绑定复用
            </div>
          </div>
        ) : agents.map((item) => (
          <div className="wf-card" key={item.id}>
            <button
              className="wf-card__main"
              title="打开 Agent 详情"
              onClick={() => openAgent(item)}
            >
              <span className="wf-card__name">{item.name || "未命名 Agent"}</span>
              <span className="wf-card__meta">
                {item.description || "暂无描述"}
              </span>
              <span className="wf-card__meta">
                {item.tool_count} 个工具 · {item.skill_count} 个技能 · {item.knowledge_count} 个知识库
                {" · "}被 {item.usage_count} 个节点引用 · 更新于 {formatTime(item.updated_at)}
              </span>
            </button>
            <div className="wf-card__actions">
              <button className="wf-btn" onClick={() => openAgent(item)}>
                <Bot size={13} /> 打开
              </button>
              <button className="wf-btn" onClick={() => void renameAgent(item)}>
                <Pencil size={13} /> 重命名
              </button>
              <button className="wf-btn" onClick={() => void duplicateAgent(item)}>
                <Copy size={13} /> 复制
              </button>
              <button className="wf-btn danger" onClick={() => void deleteAgent(item)}>
                <Trash2 size={13} /> 删除
              </button>
            </div>
          </div>
        ))}
      </div>

      {creating ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setCreating(false); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              新建 Agent
              <button className="prompt-dialog__close" title="取消" onClick={() => setCreating(false)}><X size={14} /></button>
            </div>
            <input
              className="prompt-dialog__input"
              autoFocus
              value={newName}
              spellCheck={false}
              placeholder="Agent 名称"
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submitCreate(); }}
            />
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">创建后进入配置页；数据保存在 data/agents/</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setCreating(false)}>取消</button>
                <button className="prompt-dialog__btn primary" disabled={busy} onClick={() => void submitCreate()}>创建</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** ============================ Agent 详情页 ============================ */
/** 输入草稿按 Agent 隔离：切换 Agent 会重建详情页，草稿存这里避免互相覆盖或丢失 */
const agentDrafts = new Map<string, string>();

export function AgentDetailPage() {
  const { id = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const query = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const debugWorkflow = query.get("workflow") ?? "";
  const debugNode = query.get("node") ?? "";
  const debugMode = Boolean(debugWorkflow && debugNode);
  // 原生子窗口（?float=1）里的 Agent 页为「活跃实例」：主窗口该 Agent 处于
  // 已脱离占位（AgentDetailGate），档案编辑与对话在本窗正常生效，无双写冲突
  const isFloatWindow = query.get("float") === "1";

  // 会话 ID 由 URL 调试参数决定默认值，切换历史会话时直接覆盖
  const [sessionId, setSessionId] = useState(
    () => (debugWorkflow && debugNode ? `debug-${debugWorkflow}-${debugNode}` : "main"),
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  // 对话区左上角标题跟随当前会话名（历史列表同源）；空则回落「对话 / 节点调试对话」
  const [sessionTitle, setSessionTitle] = useState("");
  // ---- 聊天区链接右键菜单 / 左键内打开 ----
  // 主窗（pywebview）生产模式禁用了 WebView2 原生右键菜单，正文没有原生「选择/复制」入口，
  // 链接左键又会把整个应用导航走（主 WebView 直接访问外部页）；这里统一补上应用内交互：
  //   右键链接 → 复制链接 / 在工作区打开 / 系统浏览器打开
  //   右键有选区 → 复制所选内容；左键点链接 → 内置浏览器（工作区）新标签打开
  type ChatLinkMenu = { x: number; y: number; url?: string; copyText?: string };
  const [linkMenu, setLinkMenu] = useState<ChatLinkMenu | null>(null);

  useEffect(() => {
    if (!linkMenu) return;
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") setLinkMenu(null); };
    const onResize = () => setLinkMenu(null);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [linkMenu]);

  /** 左键点聊天区链接：拦截并在工作区内置浏览器打开（不劫持应用本体导航） */
  function handleChatBodyClick(e: ReactMouseEvent<HTMLDivElement>) {
    const a = (e.target as HTMLElement).closest("a[href]");
    if (!a) return;
    const url = a.getAttribute("href") ?? "";
    if (!/^https?:\/\//i.test(url)) return; // 应用内路由链接等保持原行为
    e.preventDefault();
    void openLinkInWorkspace(url);
  }

  /** 右键聊天区：链接出链接菜单；有文本选区出「复制所选内容」 */
  function handleChatBodyContext(e: ReactMouseEvent<HTMLDivElement>) {
    const a = (e.target as HTMLElement).closest("a[href]");
    const url = a ? (a.getAttribute("href") ?? "") : "";
    if (a && /^https?:\/\//i.test(url)) {
      e.preventDefault();
      setLinkMenu({ x: e.clientX, y: e.clientY, url });
      return;
    }
    const text = window.getSelection()?.toString().trim() ?? "";
    if (text) {
      e.preventDefault();
      setLinkMenu({ x: e.clientX, y: e.clientY, copyText: text });
    }
  }

  async function openLinkInWorkspace(url: string) {
    setLinkMenu(null);
    try {
      const tab = useBrowserStore.getState().openUrlTab(url);
      navigate(`/browser/${encodeURIComponent(tab.menu)}/${encodeURIComponent(tab.name)}`);
      toast.ok(`已在工作区浏览器打开：${url}`);
    } catch (err) {
      toast.err(`打开失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function openLinkInSystem(url: string) {
    setLinkMenu(null);
    try {
      await sendCommand("shell.open_url", { url });
      toast.ok(`已在系统浏览器打开：${url}`);
    } catch (err) {
      toast.err(`系统浏览器打开失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function copyChatText(text: string, okMsg: string) {
    setLinkMenu(null);
    try {
      await navigator.clipboard.writeText(text);
      toast.ok(okMsg);
    } catch {
      toast.err("复制失败");
    }
  }
  // 系统提示词 AI 优化弹窗（复用 PromptOptimizeDialog，kind=agent_system）
  const [promptOptimizeOpen, setPromptOptimizeOpen] = useState(false);
  // 描述 AI 优化弹窗（kind=agent_description，改写职责说明）
  const [descOptimizeOpen, setDescOptimizeOpen] = useState(false);
  // 全局资源管理器（与工作流节点面板同源，复用 features/workflow/managers）
  const [skillMgrOpen, setSkillMgrOpen] = useState(false);
  const [kbMgrOpen, setKbMgrOpen] = useState(false);
  const [profileMgrOpen, setProfileMgrOpen] = useState(false);
  // 聊天输入框提示词 AI 优化弹窗（kind=agent_task，优化"这条要发送的消息"）
  const [taskOptimizeOpen, setTaskOptimizeOpen] = useState(false);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const closeUsage = useCallback(() => setUsageOpen(false), []);

  useEffect(() => {
    setSessionId(debugWorkflow && debugNode ? `debug-${debugWorkflow}-${debugNode}` : "main");
  }, [debugWorkflow, debugNode]);

  // 切换会话时清除旧会话残留的错误条，避免跨会话误显
  useEffect(() => {
    setChatError("");
  }, [sessionId]);

  const [doc, setDoc] = useState<AgentDoc | null>(null);
  const [debugWorkflowName, setDebugWorkflowName] = useState("");
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [references, setReferences] = useState<AgentReference[]>([]);
  const [model, setModel] = useState("");
  const [modelDisplay, setModelDisplay] = useState("");

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // 输入框初值取该 Agent 自己的草稿（切换 Agent 时不串、也不覆盖别人的输入）
  const [input, setInput] = useState(() => (id ? agentDrafts.get(id) ?? "" : ""));
  const [sending, setSending] = useState(false);
  // 已发出停止请求、等后端收尾：按钮立刻转圈，避免"点了没反应"的错觉
  const [stopping, setStopping] = useState(false);
  const [chatError, setChatError] = useState("");
  // 图片放大预览：与工作流节点结果一致，点击缩略图/气泡图片后全屏查看
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  // 左侧对话目录：每条用户提问一个刻度，悬停展开摘要浮层，点击跳转
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [activeMsgId, setActiveMsgId] = useState<string | null>(null);
  const outlineCloseTimerRef = useRef<number | null>(null);
  const outlineRafRef = useRef<number | null>(null);
  // 目录条目只取用户提问：技能胶囊与 Markdown 记号从摘要里去掉，纯附件消息回落到文件名
  const outlineItems = useMemo(() => messages.reduce<Array<{
    id: string; index: number; text: string;
  }>>((acc, m) => {
    if (m.role !== "user" || m.isHistorySummary || !m.id) return acc;
    const text = m.content
      .replace(/【技能：[^】]*】/g, "")
      .replace(/[`*_>#~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const fileName = m.attachmentNames?.[0]
      ?? m.attachPaths?.[0]?.split(/[\\/]/).pop();
    acc.push({
      id: m.id,
      index: acc.length + 1,
      text: text || fileName || "（空消息）",
    });
    return acc;
  }, []), [messages]);
  const [chatMode, setChatMode] = useState<ChatMode>("manual");
  // 首次切到自动执行时的轻确认气泡（确认标记存 localStorage，之后直接生效）
  const [modeConfirmOpen, setModeConfirmOpen] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [resolvingApproval, setResolvingApproval] = useState("");
  const modeWrapRef = useRef<HTMLDivElement | null>(null);
  // ---- 模型 + 思考等级合并下拉（持久化到 Agent 档案 JSON，重启可恢复）----
  const [chatModels, setChatModels] = useState<ChatModelEntry[]>([]);
  // 全局默认（激活）模型 ID：请求未指定模型时按它判断是否支持图片
  const [chatModelActiveId, setChatModelActiveId] = useState("");
  const [chatModel, setChatModel] = useState("");
  const [chatEffort, setChatEffort] = useState("");
  const [modelOpen, setModelOpen] = useState(false);
  const modelWrapRef = useRef<HTMLDivElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  // 左下角 + 菜单（附件 / 技能 / 模型 / 权限 / 优化 / 历史 / 用量）
  const [plusOpen, setPlusOpen] = useState(false);
  const plusWrapRef = useRef<HTMLDivElement | null>(null);
  // 胶囊下拉的当前页：根页（模型 / 推理等级 两行）→ 模型列表 / 推理等级列表
  const [menuView, setMenuView] = useState<"root" | "model" | "effort">("root");
  // Agent 标签切换时路由按 id 重新挂载（见 App.tsx 的 AgentDetailRoute），此处的同步逻辑
  // 用于同一实例内的数据刷新（如会话切换后重新载入档案）
  const approvalTimersRef = useRef<number[]>([]);
  const [attachments, setAttachments] = useState<AgentUploadFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachError, setAttachError] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<RichComposerHandle | null>(null);
  // ---- / 选技能、@ 选工作区文件/文件夹（本条消息上下文，发送后清除） ----
  const [mention, setMention] = useState<MentionState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  // 输入框里已嵌入的技能胶囊（发送时走请求级 skills 通道）
  const [pickedSkillIds, setPickedSkillIds] = useState<Set<string>>(new Set());
  const [pickedFiles, setPickedFiles] = useState<string[]>([]);
  const [wsEntries, setWsEntries] = useState<WorkspaceEntry[]>([]);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsLoaded, setWsLoaded] = useState(false);
  const [wsError, setWsError] = useState("");
  // ---- 浏览器 Profile（表单区下拉，选中值写入 doc.browser_profile_id）----
  // 当前选中 profile id（"" = 共享 profile，默认）
  const [browserProfile, setBrowserProfile] = useState<string>("");
  // 可选 profile 列表（shared 条目固定展示，is_shared 的在选项里过滤掉只保留 name 展示）
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  // ---- 流式回复：request_id 过滤 + ref 累积 + rAF 节流刷新 ----
  // 是否仍挂载：离开页面时不要把应用级快照删掉（任务仍在跑，回来还要靠它还原）
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  // 草稿按 Agent 落盘到内存：发送清空后同步删除，切回该 Agent 时还原各自内容
  useEffect(() => {
    if (!id) return;
    if (input) agentDrafts.set(id, input);
    else agentDrafts.delete(id);
  }, [id, input]);
  const streamBufferRef = useRef("");
  const streamMsgIdRef = useRef("");
  // 当前进行中页面发送的 request_id；「停止」按钮据此调 agent.chat.cancel
  const stopRidRef = useRef("");
  // 同步互斥锁：防止同一渲染周期内 send() 被重复调用（React state 更新是异步的）
  const sendingLockRef = useRef(false);
  const streamRafRef = useRef<number | null>(null);
  const streamStatusRef = useRef("");
  // 流式时间线：思考块 / 工具行 / 正文块（每次 send 重置）
  const timelineRef = useRef<TimelineItem[]>([]);
  const timelineExpandedRef = useRef<Record<string, boolean>>({});
  // 工作流驱动本 Agent 的运行快照：由 AppShell 常驻聚合到 liveRun，
  // 页面只做投影（跨路由/卸载后重新挂载仍可还原，不依赖进入时机）
  const [wfRun, setWfRun] = useState<LiveRunSnapshot | null>(null);
  // 用户手动关闭驱动卡片的运行 id（新运行开始时自动重新展示）
  const [wfDismissed, setWfDismissed] = useState("");
  // 左右分栏宽度：拖拽中不落盘，松手/变更后写入 localStorage 记住上次宽度
  const [configWidth, setConfigWidth] = useState(() => {
    const saved = Number(window.localStorage.getItem("agents.configWidth"));
    return Number.isFinite(saved) && saved >= 320 ? saved : 430;
  });
  // 左侧配置栏折叠状态：记住上次选择，展开时沿用 configWidth
  const [configCollapsed, setConfigCollapsed] = useState(
    () => window.localStorage.getItem("agents.configCollapsed") === "1",
  );
  // 右侧 「文件 / 浏览器」 侧边栏开关：刷新后保持
  const [sidebarOpen, setSidebarOpen] = useState(
    () => window.localStorage.getItem("agents.sidebarOpen") === "1",
  );
  // 右侧侧边栏宽度：可拖拽调整并记忆；拖拽中暂停原生浏览器 attach，避免原生控件吞掉指针事件
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(window.localStorage.getItem("agents.sidebarWidth"));
    return Number.isFinite(saved) && saved >= 300 ? saved : 380;
  });
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const sidebarDragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem("agents.sidebarOpen", sidebarOpen ? "1" : "0");
    } catch {
      /* 隐私模式下 localStorage 不可用，忽略 */
    }
  }, [sidebarOpen]);

  useEffect(() => {
    try {
      window.localStorage.setItem("agents.configCollapsed", configCollapsed ? "1" : "0");
    } catch {
      /* 隐私模式下 localStorage 不可用，忽略 */
    }
  }, [configCollapsed]);

  useEffect(() => {
    try {
      window.localStorage.setItem("agents.configWidth", String(Math.round(configWidth)));
    } catch {
      /* 隐私模式下 localStorage 不可用，忽略 */
    }
  }, [configWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem("agents.sidebarWidth", String(Math.round(sidebarWidth)));
    } catch {
      /* 隐私模式下 localStorage 不可用，忽略 */
    }
  }, [sidebarWidth]);

  useEffect(() => () => {
    document.body.classList.remove("agents-resizing");
  }, []);

  function onDividerDown(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startWidth: configWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add("agents-resizing");
  }

  function onDividerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const max = Math.max(360, Math.min(760, window.innerWidth * 0.68));
    const next = drag.startWidth + (e.clientX - drag.startX);
    setConfigWidth(Math.max(320, Math.min(max, next)));
  }

  function onDividerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    document.body.classList.remove("agents-resizing");
  }

  // 对话区 ↔ 右侧侧边栏：向左拖变宽、向右拖变窄
  function onSidebarDividerDown(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    sidebarDragRef.current = { startX: e.clientX, startWidth: sidebarWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add("agents-resizing");
    setSidebarResizing(true);
  }

  function onSidebarDividerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = sidebarDragRef.current;
    if (!drag) return;
    const max = Math.max(320, Math.min(760, window.innerWidth * 0.62));
    const next = drag.startWidth - (e.clientX - drag.startX);
    setSidebarWidth(Math.max(300, Math.min(max, next)));
  }

  function onSidebarDividerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (!sidebarDragRef.current) return;
    sidebarDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    document.body.classList.remove("agents-resizing");
    setSidebarResizing(false);
  }

  // 浮动模式：设置+对话合成悬浮面板，工作区铺满（agents.floatMode / floatRect 持久化）
  const [floatMode, setFloatMode] = useState(() => localStorage.getItem("agents.floatMode") === "1");
  // 面板几何：{x, y} = 相对默认右上停靠的偏移，w = 宽，h = 高（null 表示贴底撑满）
  // 面板 CSS：absolute，top: 10+y、right: 10+x、width: w、h 为 null 时 bottom: 10
  const [floatRect, setFloatRect] = useState<{ x: number; y: number; w: number; h: number | null }>(() => {
    try {
      const s = JSON.parse(localStorage.getItem("agents.floatRect") ?? "null");
      if (s && typeof s.x === "number" && typeof s.y === "number" && typeof s.w === "number") {
        return {
          x: s.x,
          y: s.y,
          w: s.w,
          h: typeof s.h === "number" ? s.h : null,
        };
      }
    } catch { /* 隐私模式下 localStorage 不可用或解析失败，回退默认值 */ }
    return { x: 0, y: 0, w: 640, h: null };
  });
  const [floatResizing, setFloatResizing] = useState(false); // 拖拽/调宽中，挂起原生 WebView2
  const floatRootRef = useRef<HTMLDivElement>(null); // agents-detail__body（clamp 参照容器）
  const floatRectRef = useRef(floatRect);             // 拖拽中跟踪最新值

  // 落盘 helper：松手/双击时更新上述 localStorage 键（与 agents.configWidth 的现有写法同源）
  const persistFloatMode = (v: boolean) => {
    try { localStorage.setItem("agents.floatMode", v ? "1" : "0"); } catch { /* ignore */ }
  };
  const persistFloatRect = (r: { x: number; y: number; w: number; h: number | null }) => {
    try { localStorage.setItem("agents.floatRect", JSON.stringify(r)); } catch { /* ignore */ }
  };

  // 计算面板几何 clamp 边界：maxW/maxH（容器 - 20 默认边距），x/y 合法区间（4px 安全边距）
  const floatClamp = () => {
    const root = floatRootRef.current;
    if (!root) return null;
    const r = root.getBoundingClientRect();
    const cur = floatRectRef.current;
    const minW = configCollapsed ? 320 : configWidth + 320; // 展开态对话列保底 320，面板最小宽 = 设置列宽 + 320；折叠后允许收窄到 320
    const maxW = Math.max(minW, r.width - 20);
    const maxH = Math.max(320, r.height - 20);
    const w = Math.min(maxW, Math.max(minW, cur.w));
    const h = cur.h == null ? maxH : Math.min(maxH, Math.max(320, cur.h));
    // 设置列最大宽：面板宽 - 对话列保底 320（下限 200，区间退化时不可拖）
    const maxCfgW = Math.max(200, w - 320);
    // 面板不越出容器（4px 安全边距）：right 锚定下 右缘 = 容器右 - (10+x)、下缘 = 10+y+h
    const xMin = -6;                       // 面板右缘距容器右缘 ≥ 4px
    const xMax = r.width - 10 - w - 4;     // 面板左缘距容器左缘 ≥ 4px
    const yMin = -6;                       // 面板上缘距容器上缘 ≥ 4px
    const yMax = r.height - 10 - h - 4;    // 面板下缘距容器下缘 ≥ 4px
    return { maxW, maxH, w, h, minW, maxCfgW, xMin, xMax, yMin, yMax };
  };

  // 面板头部拖动（offset）：照搬 AgentChatPanel.startMove，参照容器换成 floatRootRef.current
  // 注意 right 锚定模型：右移 = 右缘距容器右缘变近 = x 减小（旧 transform 模型是 x 增大）
  function startFloatMove(e: ReactPointerEvent<HTMLElement>) {
    if ((e.target as HTMLElement).closest("button, input, textarea, a")) return; // 头部内有按钮不触发
    e.preventDefault();
    const panel = (e.currentTarget as HTMLElement).closest(".agents-float__panel") as HTMLElement | null;
    if (!panel || !floatRootRef.current) return;
    const c = floatClamp();
    if (!c) return;
    const startX = e.clientX, startY = e.clientY;
    const base = floatRectRef.current;
    document.body.classList.add("agents-moving");
    setFloatResizing(true); // 挂起原生 WebView2
    const onMove = (ev: PointerEvent) => {
      const next = {
        ...base,
        x: Math.min(c.xMax, Math.max(c.xMin, base.x - (ev.clientX - startX))),
        y: Math.min(c.yMax, Math.max(c.yMin, base.y + (ev.clientY - startY))),
      };
      floatRectRef.current = next;
      setFloatRect(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("agents-moving");
      setFloatResizing(false);
      persistFloatRect(floatRectRef.current);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  // 八向拉伸：dir ∈ left/right/top/bottom/topleft/topright/bottomleft/bottomright
  // 面板为 right 锚定（right: 10+x）：调 w 时同步平移 x/y 保持被拖的屏幕边/角不动
  function startFloatResize(e: ReactPointerEvent<HTMLDivElement>, dir: "left" | "right" | "top" | "bottom" | "topleft" | "topright" | "bottomleft" | "bottomright") {
    e.preventDefault();
    const c = floatClamp();
    const cur = floatRectRef.current;
    if (!c || !floatRootRef.current) return;
    const startX = e.clientX, startY = e.clientY;
    const startW = c.w;
    const startH = c.h; // h 为 null 时已由 floatClamp 物化为撑满值
    const { maxW, maxH, minW, xMin, xMax, yMin, yMax } = c;
    const hasLeft = dir === "left" || dir === "topleft" || dir === "bottomleft";
    const hasRight = dir === "right" || dir === "topright" || dir === "bottomright";
    const hasTop = dir === "top" || dir === "topleft" || dir === "topright";
    const hasBottom = dir === "bottom" || dir === "bottomleft" || dir === "bottomright";
    document.body.classList.add("agents-resizing");
    setFloatResizing(true); // 挂起原生 WebView2
    // 拖拽中指针可能离开把手，body 光标跟随方向
    document.body.style.cursor =
      dir === "top" || dir === "bottom" ? "row-resize"
      : dir === "topleft" || dir === "bottomright" ? "nwse-resize"
      : dir === "topright" || dir === "bottomleft" ? "nesw-resize"
      : "col-resize";
    const onMove = (ev: PointerEvent) => {
      const dX = ev.clientX - startX;
      const dY = ev.clientY - startY;
      let w = startW;
      let h = startH;
      let x = cur.x;
      let y = cur.y;
      if (hasLeft) w = Math.min(maxW, Math.max(minW, startW - dX));      // 向左拖变宽
      if (hasRight) w = Math.min(maxW, Math.max(minW, startW + dX));    // 向右拖变宽
      if (hasTop) h = Math.min(maxH, Math.max(320, startH - dY));      // 上缘下拖变矮（下缘不动）
      if (hasBottom) h = Math.min(maxH, Math.max(320, startH + dY));   // 下缘下拖变高（上缘不动）
      // 保持被拖的屏幕右缘/上缘位置：右缘随 w 联动平移 x，上缘随 h 联动平移 y
      if (hasRight) x -= w - startW;
      if (hasTop) y += startH - h;
      x = Math.min(xMax, Math.max(xMin, x)); // 夹回合法区间
      y = Math.min(yMax, Math.max(yMin, y));
      const next = { x, y, w, h };
      floatRectRef.current = next;
      setFloatRect(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("agents-resizing");
      document.body.style.cursor = "";
      setFloatResizing(false);
      persistFloatRect(floatRectRef.current);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  // 面板头部与设置/对话列之间的分隔条拖拽：实时改 configWidth（设置列宽），对话列自动填满剩余
  // 钳制区间 [200, 面板w - 320]（对话列保底 320；面板过窄时区间退化不可拖）；
  // 松手后由既有 agents.configWidth effect 落盘，无需自写
  function startFloatDividerDrag(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const c = floatClamp();
    const maxCfg = c ? Math.max(200, c.w - 320) : Infinity;
    const startW = configWidth;
    document.body.classList.add("agents-resizing");
    setFloatResizing(true); // 挂起原生 WebView2
    document.body.style.cursor = "col-resize";
    const onMove = (ev: PointerEvent) => {
      const dX = ev.clientX - e.clientX;
      setConfigWidth(Math.max(200, Math.min(maxCfg, startW + dX)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("agents-resizing");
      document.body.style.cursor = "";
      setFloatResizing(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  // 双击面板标题行：复位默认位置（右上停靠）、宽度 640、贴底撑满，覆盖记忆值；设置列宽同步复位默认
  function resetFloatPanel() {
    const base = { x: 0, y: 0, w: 640, h: null as number | null };
    floatRectRef.current = base;
    setFloatRect(base);
    persistFloatRect(base);
    setConfigWidth(430);
  }

  // 展开/折叠设置区时联动面板几何（仅浮动模式）：
  // right 锚定下右缘屏幕位置 = 容器宽 - (10 + x)，与 w 无关——x 不动右缘即不动
  // 折叠按当前设置列宽（configWidth）收窄、展开对称扩展，保证展开/折叠不改对话列宽度
  function adjustFloatForSettings(nextCollapsed: boolean) {
    if (!floatMode) return;
    const c = floatClamp();
    if (!c) return;
    const cur = floatRectRef.current;
    const w = nextCollapsed ? Math.max(320, cur.w - configWidth) : Math.min(c.maxW, cur.w + configWidth);
    const next = { ...cur, w };
    floatRectRef.current = next;
    setFloatRect(next);
    persistFloatRect(next);
  }

  // 切换浮动模式：开启/关闭 + 落盘
  function toggleFloatMode() {
    const next = !floatMode;
    setFloatMode(next);
    persistFloatMode(next);
  }

  // 窗口 resize / ResizeObserver 越界夹回（照搬 AgentChatPanel L564-L590 结构）
  useEffect(() => {
    if (!floatMode) return;
    let raf = 0;
    const apply = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        const root = floatRootRef.current;
        if (!root) return;
        const c = floatClamp();
        if (!c) return;
        const cur = floatRectRef.current;
        const next = {
          x: Math.min(c.xMax, Math.max(c.xMin, cur.x)),
          y: Math.min(c.yMax, Math.max(c.yMin, cur.y)),
          w: c.w,
          h: c.h,
        };
        if (next.x === cur.x && next.y === cur.y && next.w === cur.w && next.h === cur.h) return;
        floatRectRef.current = next;
        setFloatRect(next);
        // 面板收窄后同步夹设置列宽：configWidth ≤ 面板w - 320（下限 200，区间退化时取 200）
        setConfigWidth((v) => (v > next.w - 320 ? Math.max(200, next.w - 320) : v));
        persistFloatRect(next);
      });
    };
    apply();
    window.addEventListener("resize", apply);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(apply) : null;
    if (ro && floatRootRef.current) ro.observe(floatRootRef.current);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", apply);
      ro?.disconnect();
    };
  }, [floatMode, configCollapsed]);

  // 卸载时清理 body class
  useEffect(() => () => {
    document.body.classList.remove("agents-moving");
    document.body.classList.remove("agents-resizing");
  }, []);

  const skills = useSkillStore((s) => s.skills);
  const skillsLoading = useSkillStore((s) => s.loading);
  const loadSkills = useSkillStore((s) => s.load);
  const kbBases = useKnowledgeStore((s) => s.bases);
  const kbLoading = useKnowledgeStore((s) => s.loading);
  const loadKb = useKnowledgeStore((s) => s.load);
  // 工具白名单扩展：插件工具 / MCP 服务 / 子 Agent（数据源与工作台设置各库共享同一 store）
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
  const subagents = useSubagentStore((s) => s.subagents);
  const subagentsLoading = useSubagentStore((s) => s.loading);
  const subagentsLoaded = useSubagentStore((s) => s.loaded);
  const loadSubagents = useSubagentStore((s) => s.load);
  // 「管理」按钮统一进工作台设置对应标签页
  const openSettingsModal = useSettingsModal((s) => s.openModal);
  // 插件工具参数覆盖的展开状态（token -> open）
  const [paramOpen, setParamOpen] = useState<Record<string, boolean>>({});
  // MCP 服务工具列表展开状态（服务 id -> open），默认收起
  const [mcpOpen, setMcpOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    void loadSkills();
    void loadKb();
    void loadPlugins();
    void loadMcp();
    void loadSubagents();
  }, [loadSkills, loadKb, loadPlugins, loadMcp, loadSubagents]);

  // ---- / 选技能、@ 选工作区文件/文件夹：菜单过滤 + 惰性拉取 + 选中/移除 ----
  // 技能菜单只展示本 Agent 已挂载的 Skill（与上方 Skill 区勾选保持一致）；
  // 未挂载的库内技能不出现，避免"看似可用"的请求级临时引用
  const filteredSkills = useMemo(() => {
    if (mention?.trigger !== "/") return [];
    const q = mention.query.toLowerCase();
    const mounted = new Set(doc?.skills ?? []);
    return skills
      .filter((s) => {
        if (!mounted.has(s.id)) return false;
        if (pickedSkillIds.has(s.id)) return false;
        const hay = `${s.name} ${s.id} ${s.description} ${s.category} ${s.author}`.toLowerCase();
        return q ? hay.includes(q) : true;
      })
      .slice(0, 12);
  }, [mention, skills, pickedSkillIds, doc]);

  const filteredFiles = useMemo(() => {
    if (mention?.trigger !== "@") return [];
    const q = mention.query.toLowerCase();
    return wsEntries
      .filter((e) => (q ? e.path.toLowerCase().includes(q) : true))
      .slice(0, 20);
  }, [mention, wsEntries]);

  // 首次键入 @ 时惰性拉取工作区条目（同 AgentSidebar 的 workspace.list）
  const mentionOpenForFile = mention?.trigger === "@";
  useEffect(() => {
    if (!mentionOpenForFile || wsLoaded) return;
    let alive = true;
    setWsLoading(true);
    setWsError("");
    const root = doc?.workspace?.trim() || `data/workspaces/agents/${id}`;
    void sendCommand("workspace.list", { path: root })
      .then((r) => {
        if (!alive) return;
        const list = Array.isArray(r.entries) ? r.entries : [];
        setWsEntries(
          list
            .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
            .map((item) => ({
              path: String(item.path ?? ""),
              type: item.type === "dir" ? "dir" as const : "file" as const,
              size: Number(item.size) || 0,
            }))
            .filter((e) => e.path),
        );
        setWsLoaded(true);
      })
      .catch((e) => { if (alive) setWsError(errText(e)); })
      .finally(() => { if (alive) setWsLoading(false); });
    return () => { alive = false; };
  }, [mentionOpenForFile, wsLoaded, doc?.workspace, id]);

  /** 选中一个 / 或 @ 项：
   *  - 技能：用胶囊替换输入框里的 /query 触发词，随文本自然嵌入
   *  - 文件：删除触发词 + 记入选中集（仍以输入框上方引用条展示） */
  function pickMentionItem(kind: "skill" | "file", payload: { skillId?: string; skillName?: string; filePath?: string }) {
    if (kind === "skill" && payload.skillId && mention) {
      inputRef.current?.insertSkill(
        { id: payload.skillId, name: payload.skillName || payload.skillId },
        mention.start,
        mention.end,
      );
    } else if (mention) {
      inputRef.current?.deleteRange(mention.start, mention.end);
    }
    setMention(null);
    setMentionIndex(0);
    if (kind === "file" && payload.filePath) {
      const p = payload.filePath;
      setPickedFiles((cur) => (cur.includes(p) ? cur : [...cur, p]));
    }
  }

  function closeMention() {
    setMention(null);
    setMentionIndex(0);
  }

  // 点击菜单/输入框以外区域时关闭
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!mention) return;
    function onDown(e: MouseEvent) {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      if (inputRef.current?.contains(e.target as Node)) return;
      closeMention();
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [mention]);

  // 就近跟随滚动：只有「用户本就在底部附近」或「强制跟随」（发送/载入历史/重置）
  // 时才滚到底；展开/收起思考块、工具行、工作记录不触发滚动
  const nearBottomRef = useRef(true);
  const forceScrollRef = useRef(false);
  // 区分「用户主动上滚」和「内容增长/收缩导致的 scrollTop 变化」：
  // 仅当 scrollTop 真正减小且非内容收缩（scrollHeight 减小导致浏览器 clamp）时才取消跟随
  const prevScrollTopRef = useRef(0);
  const prevScrollHeightRef = useRef(0);
  // 「不在底部」状态：驱动对话区悬浮的「跳到底部」按钮显隐
  const [atBottom, setAtBottom] = useState(true);

  // 滚动时更新「是否处于底部附近」（距底 < 80px 视为在底部）
  function onListScroll(e: ReactUIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    const curHeight = el.scrollHeight;
    const near = curHeight - el.scrollTop - el.clientHeight < 80;
    // 内容收缩（思考块折叠等）时浏览器会 clamp scrollTop 向下，这不是用户意图
    const contentShrank = curHeight < prevScrollHeightRef.current;
    const userScrolledUp = el.scrollTop < prevScrollTopRef.current && !contentShrank;

    if (near) {
      nearBottomRef.current = true;
    } else if (userScrolledUp) {
      nearBottomRef.current = false;
    }
    // 内容增长（scrollTop 不变但 scrollHeight 变大）：保持 nearBottomRef 不变（仍为 true）

    prevScrollTopRef.current = el.scrollTop;
    prevScrollHeightRef.current = curHeight;
    setAtBottom(nearBottomRef.current);
    scheduleOutlineActive();
  }

  // 目录激活项：取「最后一个越过滚动区顶部基准线」的用户消息（与 Trae 的当前刻度一致）
  function updateOutlineActive() {
    const box = listRef.current;
    if (!box) return;
    const line = box.getBoundingClientRect().top + 24;
    let current: string | null = null;
    box.querySelectorAll<HTMLElement>('[data-role="user"][data-mid]').forEach((node) => {
      if (node.getBoundingClientRect().top <= line) current = node.dataset.mid ?? null;
    });
    setActiveMsgId((prev) => (prev === current ? prev : current));
  }

  function scheduleOutlineActive() {
    if (outlineRafRef.current !== null) return;
    outlineRafRef.current = requestAnimationFrame(() => {
      outlineRafRef.current = null;
      updateOutlineActive();
    });
  }

  // 目录跳转：先解除「贴底跟随」，否则流式增量会把视图重新拉回底部
  function jumpToMessage(mid: string) {
    const box = listRef.current;
    const target = box?.querySelector<HTMLElement>(`[data-mid="${mid}"]`);
    if (!box || !target) return;
    nearBottomRef.current = false;
    setAtBottom(false);
    const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    box.scrollTo({ top: Math.max(0, top - 12), behavior: "smooth" });
  }

  // 悬停展开/收起：留 120ms 关闭延迟，鼠标从刻度移入浮层不会闪断
  function openOutline() {
    if (outlineCloseTimerRef.current !== null) {
      window.clearTimeout(outlineCloseTimerRef.current);
      outlineCloseTimerRef.current = null;
    }
    setOutlineOpen(true);
  }

  function scheduleCloseOutline() {
    if (outlineCloseTimerRef.current !== null) window.clearTimeout(outlineCloseTimerRef.current);
    outlineCloseTimerRef.current = window.setTimeout(() => {
      outlineCloseTimerRef.current = null;
      setOutlineOpen(false);
    }, 120);
  }

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (forceScrollRef.current || nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    }
    forceScrollRef.current = false;
  }, [messages, sending, chatError]);

  // 消息增删后同步目录激活项：程序化贴底不一定触发 scroll 事件
  useEffect(() => {
    scheduleOutlineActive();
  }, [messages]);

  // 「跳到底部」：平滑滚到最下层，并恢复跟随（后续流式帧继续贴底）
  function jumpToBottom() {
    const el = listRef.current;
    if (!el) return;
    forceScrollRef.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  // 离开页面时取消未绘制的流式帧，避免卸载后 setState
  useEffect(() => () => {
    if (streamRafRef.current !== null) cancelAnimationFrame(streamRafRef.current);
    if (outlineRafRef.current !== null) cancelAnimationFrame(outlineRafRef.current);
    if (outlineCloseTimerRef.current !== null) window.clearTimeout(outlineCloseTimerRef.current);
    approvalTimersRef.current.forEach((timer) => window.clearTimeout(timer));
  }, []);

  // 首次切自动执行的确认气泡：点击外部 / Esc 关闭
  useEffect(() => {
    if (!modeConfirmOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!modeWrapRef.current?.contains(e.target as Node)) setModeConfirmOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModeConfirmOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [modeConfirmOpen]);

  // 模型下拉：点击外部 / Esc 关闭
  useEffect(() => {
    if (!modelOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!modelWrapRef.current?.contains(target) && !modelMenuRef.current?.contains(target)) {
        setModelOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModelOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [modelOpen]);

  // + 菜单：点击外部 / Esc 关闭
  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!plusWrapRef.current?.contains(e.target as Node)) setPlusOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPlusOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [plusOpen]);

  /** + 菜单：插入 / 唤起技能选择 */
  function startSkillMention() {
    setPlusOpen(false);
    inputRef.current?.focus();
    inputRef.current?.insertText("/");
  }

  function changeChatMode(next: ChatMode) {
    setChatMode(next);
    setModelOpen(false);
    // 同步到档案 JSON（mode），按 Agent 分别持久化，重启/切换后可恢复
    patch({ mode: next });
  }

  /** localStorage 不可用时跳过确认，避免挡住切换 */
  function autoModeConfirmed(): boolean {
    try {
      return window.localStorage.getItem(AUTO_MODE_CONFIRM_KEY) === "1";
    } catch {
      return true;
    }
  }

  /** 胶囊点击：首次切自动执行先弹轻确认；切手动直接生效 */
  function selectChatMode(next: ChatMode) {
    if (next === chatMode) return;
    if (next === "auto" && !autoModeConfirmed()) {
      setModeConfirmOpen(true);
      return;
    }
    changeChatMode(next);
  }

  function confirmAutoMode() {
    setModeConfirmOpen(false);
    try {
      window.localStorage.setItem(AUTO_MODE_CONFIRM_KEY, "1");
    } catch {
      // 标记持久化失败不影响本次切换
    }
    changeChatMode("auto");
  }

  /** 展开/收起时间线中的思考块或工具行 */
  function toggleTimelineItem(msgId: string | undefined, key: string) {
    if (!msgId) return;
    setMessages((cur) => cur.map((m) => (
      m.id === msgId
        ? { ...m, expanded: { ...(m.expanded ?? {}), [key]: !m.expanded?.[key] } }
        : m
    )));
  }

  function markApprovalResolved(pendingId: string, approved: boolean) {
    setApprovals((cur) => cur.map((a) => (
      a.pending_id === pendingId
        ? { ...a, status: approved ? "approved" : "rejected" }
        : a
    )));
    const timer = window.setTimeout(() => {
      setApprovals((cur) => cur.filter((a) => a.pending_id !== pendingId));
    }, 2600);
    approvalTimersRef.current.push(timer);
  }

  async function resolveApproval(item: ApprovalRequest, approved: boolean) {
    if (resolvingApproval || item.status !== "pending") return;
    setResolvingApproval(item.pending_id);
    try {
      await sendCommand("agent.chat.approve", {
        pending_id: item.pending_id,
        request_id: item.request_id,
        approved,
      }, 10000);
      markApprovalResolved(item.pending_id, approved);
    } catch (e) {
      setChatError(errText(e));
    } finally {
      setResolvingApproval("");
    }
  }

  const currentChatMode = CHAT_MODES.find((m) => m.value === chatMode) ?? CHAT_MODES[0];
  const selectedChatModel = chatModels.find((m) => m.id === chatModel);
  const chatModelLabel = chatModel
    ? (selectedChatModel ? modelMenuLabel(selectedChatModel) : chatModel)
    : (modelDisplay || model || "全局默认");
  const chatEffortOption = REASONING_EFFORTS.find((o) => o.value === chatEffort) ?? REASONING_EFFORTS[0];
  const chatEffortLabel = chatEffortOption.value === "none" ? "默认" : chatEffortOption.label;
  const CurrentModeIcon = currentChatMode.icon;

  // 当前生效模型的图片（视觉）能力：请求级模型 > 档案 model_override > 全局默认；
  // 未勾选「支持图片输入」时禁止附加图片（后端 agent.chat 也会再校验一次）
  const visionModelEntry = chatModel
    ? selectedChatModel
    : chatModels.find((m) => m.id === (doc?.model_override || chatModelActiveId));
  const chatVisionOk = visionModelEntry?.vision === true;

  // 当前生效模型配置的思考档位：配置了档位时对话选择器只展示这些档位
  const supportedEfforts = visionModelEntry?.reasoning_efforts;
  const chatEffortOptions = Array.isArray(supportedEfforts) && supportedEfforts.length > 0
    ? REASONING_EFFORTS.filter((o) => supportedEfforts.includes(o.value))
    : REASONING_EFFORTS;
  const IMAGE_EXT_SET = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);

  const loadAgent = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const r = await sendCommand("agent.get", { id });
      const agentDoc = normalizeDoc(r.agent);
      setDoc(agentDoc);
      // 档案驱动的模型/思考等级/执行策略：直接读档案 JSON（重启后自动恢复）
      setChatModel(agentDoc.model_override);
      // reasoning_effort 未保存时（空串）默认 none，显示「默认」
      setChatEffort(agentDoc.reasoning_effort || "none");
      setChatMode(agentDoc.mode);
      // 浏览器 profile 绑定（"" = shared 共享 profile）
      setBrowserProfile(agentDoc.browser_profile_id ?? "");
      // 直接访问 /agents/:id 时也把该 Agent 登记为顶部标签
      useAgentTabs.getState().ensure(agentDoc.id, agentDoc.name);
      setDirty(false);
      const u = await sendCommand("agent.usage", { id });
      setReferences(Array.isArray(u.references)
        ? (u.references as AgentReference[]).filter((x) => x && x.workflow_id)
        : []);
      const s = await sendCommand("agent.session", { id, session_id: sessionId });
      // 面板左上角标题与会话列表同源：命名/首条消息标题，空则回落固定文案
      setSessionTitle(typeof s.title === "string" ? s.title : "");
      // 载入历史会话时强制跟随到底
      forceScrollRef.current = true;
      const historyMsgs = Array.isArray(s.messages)
        ? (s.messages as Array<Record<string, unknown>>)
          .filter((m) => m && (m.role === "user" || m.role === "assistant"))
          .map((m, mi) => {
            const role = m.role as "user" | "assistant";
            // 用户气泡的附件由缩略图 / 文件名呈现，正文里的 "[附件：...]" 标记不展示
            const raw = String(m.content ?? "");
            const { text: content, names: markNames } = role === "user"
              ? splitAttachmentMark(raw)
              : { text: raw, names: [] };
            const base: ChatMessage = {
              id: `history-${mi}`,
              role,
              content,
            };
            const ts = m.ts ? String(m.ts) : undefined;
            if (ts) base.sentAt = ts;
            // 附件路径（图片类渲染缩略图；旧数据无该字段时走 attachmentNames 纯文本）
            const paths = Array.isArray(m.attach_paths)
              ? (m.attach_paths as unknown[]).map((p) => String(p)).filter(Boolean)
              : [];
            if (paths.length) base.attachPaths = paths;
            else if (markNames.length) base.attachmentNames = markNames;
            if (m.role === "assistant" && m.work && typeof m.work === "object") {
              const work = m.work as Record<string, unknown>;
              const tools = Array.isArray(work.tools)
                ? work.tools.filter((x): x is string => typeof x === "string" && Boolean(x))
                : undefined;
              const usage = work.usage && typeof work.usage === "object"
                ? work.usage as Record<string, unknown>
                : undefined;
              const duration = typeof work.duration_ms === "number"
                ? work.duration_ms
                : undefined;
              if (tools?.length || duration || (usage && Object.keys(usage).length)) {
                base.workMeta = { tools, duration_ms: duration, usage };
              }
              // 历史回看：work.detail 非空数组时映射为时间线，容器默认折叠
              const rawDetail = work.detail;
              const detail = Array.isArray(rawDetail)
                ? (rawDetail as Array<Record<string, unknown>>).filter(
                    (d): d is NonNullable<WorkMeta["detail"]>[number] =>
                      d !== null
                      && typeof d === "object"
                      && ["thinking", "tool", "text"].includes(String(d.kind)),
                  )
                : undefined;
              if (detail && detail.length > 0) {
                const timeline: TimelineItem[] = [];
                for (let i = 0; i < detail.length; i++) {
                  const d = detail[i]!;
                  const key = `h-${mi}-${i}`;
                  const round = typeof d.round === "number" ? d.round : 0;
                  if (d.kind === "thinking") {
                    timeline.push({
                      kind: "thinking", key, round,
                      text: d.text ?? "", finished: true,
                    });
                  } else if (d.kind === "tool") {
                    let parsedArgs: Record<string, unknown> | undefined;
                    if (typeof d.args === "string") {
                      try { parsedArgs = JSON.parse(d.args) as Record<string, unknown>; }
                      catch { /* 忽略 */ }
                    } else if (d.args && typeof d.args === "object") {
                      parsedArgs = d.args as Record<string, unknown>;
                    }
                    const status: ToolStatus = (
                      d.status === "denied" || d.status === "error" || d.status === "waiting"
                        ? d.status
                        : "done"
                    );
                    timeline.push({
                      kind: "tool", key,
                      tool: {
                        key, round,
                        name: d.name ?? "",
                        status,
                        args: parsedArgs,
                        resultPreview: d.result_preview || undefined,
                        resultChars: d.result_chars,
                        durationMs: d.duration_ms,
                        error: d.error || undefined,
                      },
                    });
                  } else {
                    timeline.push({ kind: "text", key, round, content: d.content ?? "" });
                  }
                }
                base.timeline = timeline;
                base.expanded = { process: false };
              }
            }
            return base;
          })
        : [];
      // 压缩摘要：历史过长时后端会把早期对话压成摘要，置顶渲染为可折叠块
      const sSummary = String((s as Record<string, unknown>).summary ?? "").trim();
      if (sSummary) {
        historyMsgs.unshift({
          id: "history-summary", role: "assistant",
          content: sSummary, isHistorySummary: true,
        });
      }
      // 该 Agent 有进行中的对话时：历史 + 应用级快照里的实时消息一起渲染，
      // 既保留之前轮次，又接回离开期间流过的那一轮（结束后重载会得到含本轮的完整历史）
      const live = useLiveRun.getState().byAgent(id);
      // 工作流驱动的运行：历史 + 快照里的实时正文/思考/工具时间线（结束后不再拼接，
      // 改由落盘历史渲染，避免与已保存的同一轮重复）
      const wf = useLiveRun.getState().wfByAgent(id);
      const wfLive = wf && !wf.ended
        && (wf.session_id ? wf.session_id === sessionId : sessionId === "main")
        ? wf : null;
      if (!live || !live.streaming) {
        setMessages(wfLive ? [...historyMsgs, {
          id: `stream-${wfLive.request_id}`,
          role: "assistant" as const,
          content: wfLive.content,
          streaming: true,
          status: wfLive.status || undefined,
          timeline: wfLive.timeline,
          expanded: wfLive.expanded,
        }] : historyMsgs);
      } else {
        const uid = `user-${live.request_id}`;
        const aid = `stream-${live.request_id}`;
        setMessages([...historyMsgs, {
          id: uid, role: "user" as const, content: live.user_message,
          sentAt: live.sent_at, attachmentNames: live.attachment_names,
          attachPaths: live.attachment_paths,
        }, {
          id: aid, role: "assistant" as const, content: live.content,
          streaming: live.streaming, status: live.status || undefined,
          timeline: live.timeline, expanded: live.expanded,
        }]);
      }
    } catch (e) {
      setError(`读取 Agent 失败：${errText(e)}`);
    } finally {
      setLoading(false);
    }
  }, [id, sessionId]);

  useEffect(() => { void loadAgent(); }, [loadAgent]);
  // 供常驻事件处理器调用最新版 loadAgent（避免把不稳定的回调塞进 effect 依赖）
  const loadAgentRef = useRef(loadAgent);
  loadAgentRef.current = loadAgent;

  // 从别的菜单返回时接回"进行中的对话"：AppShell 已把切走期间的事件持续聚合进应用级快照
  // （features/agent/liveRun），这里直接读快照还原完整正文/思考/工具时间线，并订阅后续变化；
  // 结束时后端已落盘，重载正式会话后移除快照。页面内发送与工作流驱动两种来源统一处理。
  useEffect(() => {
    if (!id) return;
    let finishedRid = "";

    const applyRun = () => {
      const pageRun = useLiveRun.getState().byAgent(id);
      const wf = useLiveRun.getState().wfByAgent(id);
      const wfOk = wf && (wf.session_id ? wf.session_id === sessionId : sessionId === "main")
        ? wf : undefined;
      const r = pageRun ?? wfOk;
      if (!r) {
        // 当前 Agent 没有运行时快照：清掉可能残留的发送/停止/审批状态，
        // 否则另一个 Agent 的运行会让本页误显示「正在调用工具并生成回复…」
        setSending(false);
        setStopping(false);
        setApprovals([]);
        return;
      }
      const isWf = r.source === "workflow";
      const rid = r.request_id;
      if (r.ended) {
        // 已结束：后端已落盘（历史含本轮），重载正式会话，随后移除快照
        if (finishedRid === rid) return;
        finishedRid = rid;
        if (!isWf) setSending(false);
        setStopping(false);
        setChatError("");
        void Promise.resolve(loadAgentRef.current())
          .finally(() => useLiveRun.getState().remove(rid));
        return;
      }
      if (!isWf) {
        setSending(true);
        setChatError(r.error ?? "");
        setApprovals(r.approvals.map((a) => ({
          pending_id: a.pending_id,
          request_id: rid,
          tool: a.tool,
          args: a.args,
          status: a.status,
        })));
      }
      const uid = `user-${rid}`;
      const aid = `stream-${rid}`;
      setMessages((cur) => {
        const rest = cur.filter((m) => m.id !== uid && m.id !== aid);
        const live: ChatMessage[] = [];
        // 工作流驱动没有本地用户输入（用户消息在结束后随历史落盘）
        if (r.user_message) {
          live.push({
            id: uid, role: "user" as const, content: r.user_message,
            sentAt: r.sent_at, attachmentNames: r.attachment_names,
            attachPaths: r.attachment_paths,
          });
        }
        live.push({
          id: aid, role: "assistant" as const, content: r.content,
          streaming: r.streaming, status: r.status || undefined,
          timeline: r.timeline, expanded: r.expanded,
        });
        return [...rest, ...live];
      });
    };

    applyRun();
    const unsub = useLiveRun.subscribe(applyRun);
    return () => { unsub(); };
  }, [id, sessionId]);

  // 工作流驱动本 Agent 的运行卡片：只从应用级快照投影（AppShell 常驻聚合，
  // 页面重新挂载后仍能还原运行状态，不再依赖"挂载期间恰好收到事件"）
  useEffect(() => {
    if (!id) return;
    const pick = () => {
      const next = useLiveRun.getState().wfByAgent(id) ?? null;
      // 快照对象在 store 内被原地更新：引用相同也要换一个新对象触发重渲染
      setWfRun((cur) => (cur === next ? (next ? { ...next } : null) : next));
    };
    pick();
    return useLiveRun.subscribe(pick);
  }, [id]);

  // Agent 浏览器跟随：让工作区「浏览器」面板始终显示该 Agent 的原生会话（而非停留在 bing 首页）
  // 挂载时若会话已有 URL 则激活其标签；浏览器工具活动时重新激活；标签激活期间轮询 browser.state
  // 同步页内跳转/重定向的真实 URL（syncTabUrl 只改地址，不写应用内历史）
  useEffect(() => {
    if (!id) return;
    const agentTabName = `Agent-${id.slice(0, 8)}`;
    const agentTabId = `浏览器::${agentTabName}`;
    let stopped = false;
    let timer: number | null = null;

    const ensureTab = (url?: string) => {
      const st = useBrowserStore.getState();
      if (url && url !== "about:blank" && !/chrome-error|error/i.test(url)) {
        // 后台创建/同步 Agent 专属标签，不抢全局 activeId：
        // 顶栏「浏览器」入口跟随 activeId，不能被 Agent 页改写，否则用户回来会落到 Agent 标签
        st.ensureTab("浏览器", agentTabName, url);
        st.syncTabUrl(agentTabId, url);
      }
    };

    const readState = async () => {
      try {
        const r = await sendCommand("browser.state", { tab_id: agentTabId }, 5000);
        if (stopped) return;
        ensureTab(String((r as { url?: string })?.url ?? "") || undefined);
      } catch { /* 会话尚未建立或不可用，忽略 */ }
    };

    const startPoll = () => {
      if (timer != null) return;
      timer = window.setInterval(async () => {
        if (stopped) return;
        try {
          const r = await sendCommand("browser.state", { tab_id: agentTabId }, 5000);
          if (stopped) return;
          const url = String((r as { url?: string })?.url ?? "");
          const cur = useBrowserStore.getState().tabs.find((t) => t.id === agentTabId)?.url;
          if (url && url !== "about:blank" && !/chrome-error|error/i.test(url) && cur !== url) {
            useBrowserStore.getState().syncTabUrl(agentTabId, url);
          }
        } catch { /* 忽略瞬时轮询失败 */ }
      }, 1500);
    };

    // 挂载时：覆盖"工作流驱动的运行已结束、用户才切到本页"的场景——若会话有 URL 就后台补给标签
    void readState();

    const onStep = (p: Record<string, unknown>) => {
      if (String(p.agent_id ?? "") !== id) return;
      if (String(p.event ?? "") !== "tool_start") return;
      const name = String(p.name ?? "");
      const base = name.includes(":") ? name.split(":").pop()! : name;
      if (!base.startsWith("browser_")) return;
      void readState();
      startPoll();
    };
    const u1 = subscribeEvent("agent.chat.step", onStep);

    return () => {
      stopped = true;
      if (timer != null) window.clearInterval(timer);
      u1();
    };
  }, [id]);

  // 调试模式下取工作流名称，提示条避免直接暴露长 ID
  useEffect(() => {
    if (!debugMode) {
      setDebugWorkflowName("");
      return;
    }
    let canceled = false;
    void (async () => {
      try {
        const r = await sendCommand("workflow.get", { id: debugWorkflow });
        const wf = (r.workflow && typeof r.workflow === "object"
          ? r.workflow
          : {}) as Record<string, unknown>;
        if (!canceled) setDebugWorkflowName(String(wf.name ?? "").trim());
      } catch {
        if (!canceled) setDebugWorkflowName("");
      }
    })();
    return () => { canceled = true; };
  }, [debugMode, debugWorkflow]);

  useEffect(() => {
    let canceled = false;
    void (async () => {
      try {
        const r = await sendCommand("workflow.agent.config", {});
        if (canceled) return;
        const realModel = String(r.model ?? "").trim();
        setModel(realModel);
        setModelDisplay(String(r.model_display ?? realModel).trim() || realModel);
      } catch {
        if (!canceled) {
          setModel("");
          setModelDisplay("");
        }
      }
    })();
    return () => { canceled = true; };
  }, []);

  // 「运行结束后折叠 Agent 思考与运行过程」：agent_collapse_process（缺省 true）
  const [collapseProcess, setCollapseProcess] = useState(true);
  const collapseProcessRef = useRef(collapseProcess);
  collapseProcessRef.current = collapseProcess;

  useEffect(() => {
    let canceled = false;
    void (async () => {
      try {
        const r = await sendCommand("settings.get", {});
        if (canceled) return;
        setCollapseProcess((r.agent_collapse_process as boolean | undefined) ?? true);
      } catch {
        if (!canceled) setCollapseProcess(true);
      }
    })();
    return () => { canceled = true; };
  }, []);

  // 模型下拉列表：llm.list 全量条目（空列表时下拉只显示「全局默认」）；
  // 模型设置变更（如勾选「支持图片输入」、切换激活模型）广播 llm.changed，
  // 收到后重新拉取，保证本页的视觉（vision）门禁始终基于最新配置
  useEffect(() => {
    let canceled = false;
    const load = async () => {
      try {
        const r = await sendCommand("llm.list");
        if (canceled) return;
        const list: ChatModelEntry[] = Array.isArray(r.models)
          ? (r.models as Array<Record<string, unknown>>).map((m) => ({
            id: String(m.id ?? ""),
            name: String(m.name ?? ""),
            model: m.model ? String(m.model) : "",
            display_name: m.display_name ? String(m.display_name) : "",
            enabled: m.enabled !== false,
            vision: m.vision === true,
          })).filter((m) => m.id)
          : [];
        setChatModels(list);
        // 全局默认模型 ID：未选请求级模型时按它判断图片能力
        setChatModelActiveId(String(r.active_id ?? ""));
        // 记住的模型条目已被删除时回退到全局默认
        setChatModel((cur) => (cur && !list.some((m) => m.id === cur) ? "" : cur));
      } catch {
        if (!canceled) setChatModels([]);
      }
    };
    void load();
    const unsub = subscribeEvent("llm.changed", () => {
      if (!canceled) void load();
    });
    return () => { canceled = true; unsub(); };
  }, []);

  // 浏览器 Profile 列表：挂载时加载一次；后端增删改会广播 browser.profile.changed，
  // 订阅后刷新，保证选项与本地 config/browser_profiles.json 一致
  useEffect(() => {
    let canceled = false;
    const load = async () => {
      try {
        const r = await sendCommand("browser.profile.list", {});
        if (canceled) return;
        setProfiles((r.profiles as BrowserProfile[]) ?? []);
      } catch {
        // 桥接未就绪 / 无权限时保持空列表
        if (!canceled) setProfiles([]);
      }
    };
    void load();
    const unsub = subscribeEvent("browser.profile.changed", () => {
      if (!canceled) void load();
    });
    return () => { canceled = true; unsub(); };
  }, []);

  function modelMenuLabel(entry: ChatModelEntry): string {
    return entry.display_name || entry.name || entry.model || entry.id;
  }

  function pickChatModel(next: string) {
    setChatModel(next);
    chatModelRef.current = next;
    setModelOpen(false);
    // 同步到档案 JSON（model_override），重启后可恢复
    patch({ model_override: next });
  }

  function pickChatEffort(next: string) {
    setChatEffort(next);
    chatEffortRef.current = next;
    setModelOpen(false);
    setMenuView("root");
    // 同步到档案 JSON（reasoning_effort），重启后可恢复
    patch({ reasoning_effort: next });
  }

  function patch(patchData: Partial<AgentDoc>) {
    setDoc((cur) => (cur ? { ...cur, ...patchData } : cur));
    setDirty(true);
    scheduleAutoSave();
  }

  function toggleTool(token: string, checked: boolean) {
    if (!doc) return;
    const next = new Set(doc.tools);
    if (checked) next.add(token); else next.delete(token);
    patch({ tools: [...next] });
  }

  function toggleSkill(skillId: string, checked: boolean) {
    if (!doc) return;
    const next = new Set(doc.skills);
    if (checked) next.add(skillId); else next.delete(skillId);
    patch({ skills: [...next] });
  }

  function toggleKnowledge(baseId: string, checked: boolean) {
    if (!doc) return;
    const next = new Set(doc.knowledge_bases);
    if (checked) next.add(baseId); else next.delete(baseId);
    patch({ knowledge_bases: [...next] });
  }

  /** 插件工具参数覆盖（档案 tool_params）：空值 = 不覆盖，回退插件库默认参数 */
  function setToolParam(token: string, field: string, value: string | boolean) {
    if (!doc) return;
    const cur = { ...(doc.tool_params ?? {}) };
    const row = { ...(cur[token] ?? {}) };
    if (value === "") delete row[field]; else row[field] = value;
    if (Object.keys(row).length === 0) delete cur[token]; else cur[token] = row;
    patch({ tool_params: cur });
  }

  function resetToolParams(token: string) {
    if (!doc) return;
    const cur = { ...(doc.tool_params ?? {}) };
    delete cur[token];
    patch({ tool_params: cur });
  }

  /** MCP 服务级勾选：勾选 = 启用该服务全部工具；取消 = 移除该服务全部工具 token */
  async function toggleMcpServer(server: McpServer, checked: boolean) {
    if (!doc) return;
    let list = mcpTools[server.id];
    if (checked && (!list || list.length === 0)) {
      try { list = await loadMcpTools(server.id, true); } catch { list = []; }
    }
    const next = new Set(doc.tools);
    for (const t of [...next]) {
      const p = t.split(":");
      if (p[0] === "mcp" && p[1] === server.id) next.delete(t);
    }
    if (checked) for (const t of list ?? []) next.add(`mcp:${server.id}:${t.name}`);
    patch({ tools: [...next] });
  }

  /** 移除某 MCP 服务已启用的全部工具 token（服务已删除时也可清理残留） */
  function removeMcpServerTokens(sid: string) {
    if (!doc) return;
    patch({ tools: doc.tools.filter((t) => !(t.startsWith("mcp:") && t.split(":")[1] === sid)) });
  }

  async function pickWorkspace() {
    try {
      const r = await sendCommand("dialog.pick_folder", { title: "选择 Agent 工作区" }, 600000);
      const path = String(r.path ?? "").trim();
      if (path) patch({ workspace: path });
    } catch (e) {
      toast.err(`选择工作区失败：${errText(e)}`);
    }
  }

  // ---- 自动保存：配置变更后 1 秒防抖触发，无需手动点击 ----
  const docRef = useRef<AgentDoc | null>(null);
  docRef.current = doc;
  // 对话面板模型/思考等级的最新值（patch 同步写入 doc，doSave 时强制以这两项为准）
  const chatModelRef = useRef("");
  const chatEffortRef = useRef("");
  chatModelRef.current = chatModel;
  chatEffortRef.current = chatEffort;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function doSave() {
    const current = docRef.current;
    if (!current) return;
    try {
      // 对话面板模型/思考等级通过 patch 已写入 doc；
      // 强制用 ref 中的最新值兜底，防止 patch 写入的 doc 还未生效
      const agent: AgentDoc = {
        ...current,
        model_override: chatModelRef.current,
        reasoning_effort: chatEffortRef.current,
      };
      const r = await sendCommand("agent.save", {
        agent,
        expected_revision: current.revision,
      });
      const saved = normalizeDoc(r.agent);
      setDoc(saved);
      useAgentTabs.getState().rename(saved.id, saved.name);
      setDirty(false);
      dirtyRef.current = false;
    } catch (e) {
      toast.err(`保存失败：${errText(e)}`);
    }
  }

  function scheduleAutoSave() {
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = setTimeout(() => {
      autoSaveTimer.current = null;
      void doSave();
    }, 1000);
  }

  // 组件卸载时如果有待保存内容，立即执行
  useEffect(() => () => {
    if (autoSaveTimer.current) {
      clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = null;
      const current = docRef.current;
      if (current && dirtyRef.current) {
        const agent: AgentDoc = {
          ...current,
          model_override: chatModelRef.current,
          reasoning_effort: chatEffortRef.current,
        };
        sendCommand("agent.save", {
          agent,
          expected_revision: current.revision,
        }).catch(() => {});
      }
    }
  }, []);

  // 粘贴图片：剪贴板里的图片文件走与「附件」按钮相同的校验/上传链路；
  // 普通文本粘贴不受影响（只有剪贴板含文件项时才拦截默认行为）
  function onPasteFiles(e: ReactClipboardEvent<HTMLDivElement>) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    // 剪贴板图片常无名字或叫 image.png：补上可读文件名，方便附件列表识别
    const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
    const named = files.map((f, i) => {
      const generic = !f.name || f.name === "image" || /^image(\d+)?\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(f.name);
      if (!generic) return f;
      const name = `粘贴图片-${stamp}${i > 0 ? `-${i + 1}` : ""}.png`;
      return new File([f], name, { type: f.type || "image/png" });
    });
    void addFiles(named);
  }

  async function addFiles(files: File[]) {
    if (!files.length || uploading) return;
    setAttachError("");
    const room = MAX_ATTACHMENTS - attachments.length;
    if (room <= 0) {
      setAttachError(`最多上传 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }
    const problems: string[] = [];
    if (files.length > room) problems.push(`最多 ${MAX_ATTACHMENTS} 个附件，已忽略多余文件`);
    const accepted: File[] = [];
    for (const file of files.slice(0, room)) {
      if (!attachmentAllowed(file)) {
        problems.push(`${file.name}：不支持的文件类型`);
        continue;
      }
      // 当前生效模型未勾选「支持图片输入」时拒收图片，避免发出去被模型忽略/报错
      if (IMAGE_EXT_SET.has(file.name.split(".").pop()?.toLowerCase() ?? "") && !chatVisionOk) {
        problems.push(`${file.name}：当前模型不支持图片理解（设置→AI 模型 勾选「支持图片输入」后可用）`);
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        problems.push(`${file.name}：超过 20MB`);
        continue;
      }
      accepted.push(file);
    }
    if (problems.length) setAttachError(problems.join("；"));
    if (!accepted.length) return;
    setUploading(true);
    const uploaded: AgentUploadFile[] = [];
    try {
      for (const file of accepted) {
        try {
          uploaded.push(await uploadAgentFile(file));
        } catch (e) {
          setAttachError(`${file.name}：${errText(e)}`);
        }
      }
    } finally {
      setUploading(false);
    }
    if (uploaded.length) setAttachments((cur) => [...cur, ...uploaded]);
  }

  async function send() {
    const content = input.trim();
    // 允许纯附件（如只发图片）：有文本或有附件即可发送
    if ((!content && attachments.length === 0) || sending || uploading || !doc) return;
    // 同步互斥：防止同一渲染周期内二次调用（Enter 双击 / IME 确认等）
    if (sendingLockRef.current) return;
    sendingLockRef.current = true;
    setApprovals([]);
    const sentAttachments = attachments;
    // 技能胶囊已在输入框里，发送时把其 id 走请求级 skills 通道（后端仅本轮并入挂载集）；
    // 正文里的「【技能：名称】」由 RichComposer 序列化而来，随消息进入对话
    const sentSkills = [...pickedSkillIds];
    const sentFiles = pickedFiles;
    const requestId = genId();
    stopRidRef.current = requestId;
    // 登记到应用级 in-flight：切走再回来时可据此接回（features/agent/liveAgentRun）
    useLiveAgentRun.getState().mark(id, requestId);
    // 同时在应用级快照里开一条运行：AppShell 常驻把 agent.chat.* 聚合进去，
    // 即使本页卸载，切走期间的内容也不会丢（features/agent/liveRun）
    useLiveRun.getState().start({
      agent_id: id,
      request_id: requestId,
      user_message: content,
      attachment_names: sentAttachments.length
        ? sentAttachments.map((a) => a.name)
        : undefined,
      attachment_paths: sentAttachments.length
        ? sentAttachments.map((a) => a.path)
        : undefined,
      sent_at: new Date().toISOString(),
    });
    const assistantId = `stream-${requestId}`;
    // 前端等待上限必须覆盖后端最坏耗时：Agent 总超时 + 审批等待（600s）+ 收尾余量。
    // 否则客户端会先于后端放弃，误报「cmd agent.chat timeout」并留下仍在跑的后台任务。
    const rpcTimeoutMs = Math.max(
      600_000,
      (Math.max(1, Number(doc.timeout) || 600) + 660) * 1000,
    );
    streamBufferRef.current = "";
    streamStatusRef.current = "";
    timelineRef.current = [];
    timelineExpandedRef.current = {};
    streamMsgIdRef.current = assistantId;
    setInput("");
    // 附件/选文件的转移点是「发送」而非「任务完成」：sentAttachments/sentFiles
    // 已先行捕获进用户气泡，此处立即清空输入区，避免执行期内残留 chip 诱导重复发送
    setAttachments([]);
    setPickedFiles([]);
    setPickedSkillIds(new Set());
    setMention(null);
    setMentionIndex(0);
    setChatError("");
    setAttachError("");
    setMessages((cur) => {
      // useLiveRun.start() 会同步通知订阅者（本页 applyRun），后者已按同一 id 插入了
      // 用户气泡与占位助手消息；这里必须按 id 去重后再追加，否则会出现两条相同气泡
      const rest = cur.filter((m) => m.id !== `user-${requestId}` && m.id !== assistantId);
      return [...rest, {
        id: `user-${requestId}`,
        role: "user",
        content: content,
        sentAt: new Date().toISOString(),
        attachmentNames: sentAttachments.length
          ? sentAttachments.map((a) => a.name)
          : undefined,
        attachPaths: sentAttachments.length
          ? sentAttachments.map((a) => a.path)
          : undefined,
      }, {
        id: assistantId,
        role: "assistant",
        content: "",
        streaming: true,
        status: "正在思考…",
      }];
    });
    // 发送新消息时强制跟随到底（用户在输入框发信即视为回到最新）
    forceScrollRef.current = true;
    setSending(true);

    const patchStream = (patch: Partial<ChatMessage>) => {
      const mid = streamMsgIdRef.current;
      if (!mid) return;
      setMessages((cur) => cur.map((m) => (
        m.id === mid ? { ...m, ...patch } : m
      )));
    };
    const flushStream = () => {
      if (streamRafRef.current !== null) {
        cancelAnimationFrame(streamRafRef.current);
        streamRafRef.current = null;
      }
      patchStream({
        content: streamBufferRef.current,
        status: streamStatusRef.current || undefined,
        timeline: timelineRef.current,
        expanded: timelineExpandedRef.current,
      });
    };
    const scheduleFlush = () => {
      if (streamRafRef.current !== null) return;
      streamRafRef.current = requestAnimationFrame(() => {
        streamRafRef.current = null;
        patchStream({
          content: streamBufferRef.current,
          status: streamStatusRef.current || undefined,
          timeline: timelineRef.current,
          expanded: timelineExpandedRef.current,
        });
      });
    };
    // agent_end 汇总（agent.chat.done 兜底），用于收尾时挂 workMeta
    const agentEndInfo: { duration_ms?: number; usage?: Record<string, unknown> } = {};
    // ---- 时间线操作（思考块 / 工具行 / 正文块）----
    let blockSeq = 0;
    const newTextBlock = (round: number): Extract<TimelineItem, { kind: "text" }> => ({
      kind: "text", key: `tx-${requestId}-${++blockSeq}`, round, content: "",
    });
    const ensureThinking = (round: number) => {
      const found = timelineRef.current.find((t): t is Extract<TimelineItem, { kind: "thinking" }> => (
        t.kind === "thinking" && t.round === round
      ));
      if (found) return found;
      const created = {
        kind: "thinking", key: `th-${requestId}-${round}`, round,
        text: "", finished: false,
      } as Extract<TimelineItem, { kind: "thinking" }>;
      timelineRef.current.push(created);
      return created;
    };
    const findRunningTool = (toolName: string) => {
      for (let i = timelineRef.current.length - 1; i >= 0; i--) {
        const item = timelineRef.current[i];
        if (item.kind !== "tool") continue;
        const base = toolName.includes(":") ? toolName.split(":").pop() : toolName;
        if (item.tool.name !== toolName && item.tool.name !== base) continue;
        if (item.tool.status === "running" || item.tool.status === "waiting") return item;
      }
      return null;
    };
    // 只接收本次发送的事件；工作流驱动的运行由应用级快照单独渲染，避免混入本轮时间线
    const isLiveStep = (p: Record<string, unknown>) => String(p.request_id ?? "") === requestId;
    const unsubs = [
      subscribeEvent("agent.chat.delta", (p) => {
        if (!isLiveStep(p)) return;
        const roundNo = Number(p.round ?? 1);
        streamBufferRef.current += String(p.text ?? "");
        // 正文增量同步进时间线当前轮正文块
        const lastText = [...timelineRef.current].reverse().find(
          (t) => t.kind === "text" && t.round === roundNo,
        ) as Extract<TimelineItem, { kind: "text" }> | undefined;
        if (lastText) {
          lastText.content += String(p.text ?? "");
        } else {
          timelineRef.current.push(newTextBlock(roundNo));
        }
        streamStatusRef.current = "";
        scheduleFlush();
      }),
      subscribeEvent("agent.chat.reasoning", (p) => {
        if (!isLiveStep(p)) return;
        const roundNo = Number(p.round ?? 1);
        const item = ensureThinking(roundNo);
        item.text += String(p.text ?? "");
        timelineExpandedRef.current[item.key] = true;
        streamStatusRef.current = "";
        scheduleFlush();
      }),
      subscribeEvent("agent.chat.step", (p) => {
        if (!isLiveStep(p)) return;
        const event = String(p.event ?? "");
        const roundNo = Number(p.round ?? 1);
        if (event === "round_start") {
          // 工具调用后的新一轮：清空上一轮临时正文，最终回复以最后一轮为准
          if (roundNo > 1 && streamBufferRef.current) {
            streamBufferRef.current = "";
          }
          if (roundNo > 1) timelineRef.current.push(newTextBlock(roundNo));
          streamStatusRef.current = `第 ${roundNo} 轮思考…`;
        } else if (event === "model_end") {
          // 本轮结束：思考块收尾并自动折叠；无正文则显示整理状态
          const th = timelineRef.current.find(
            (t) => t.kind === "thinking" && t.round === roundNo,
          ) as Extract<TimelineItem, { kind: "thinking" }> | undefined;
          if (th && !th.finished) {
            th.finished = true;
            timelineExpandedRef.current[th.key] = false;
          }
          if (!streamBufferRef.current) {
            streamStatusRef.current = "正在整理回复…";
          }
        } else if (event === "tool_start") {
          streamStatusRef.current = `正在调用工具 ${String(p.name ?? "")}…`;
          const key = `tl-${requestId}-${++blockSeq}`;
          const args = (p.args && typeof p.args === "object"
            ? p.args : undefined) as Record<string, unknown> | undefined;
          timelineRef.current.push({
            kind: "tool",
            key,
            tool: {
              key, round: roundNo, name: String(p.name ?? ""),
              status: "running", args,
            },
          });
          // Agent 驱动全局「浏览器::Agent」标签：browser_open 时确保标签存在并激活，
          // 同步地址栏，让工作区「浏览器」面板实时显示 Agent 打开的页面
          const toolBase = String(p.name ?? "").includes(":")
            ? String(p.name).split(":").pop()!
            : String(p.name ?? "");
          if (toolBase === "browser_open" && typeof args?.url === "string" && args.url.trim()) {
            const st = useBrowserStore.getState();
            const url = normalizeUrl(args.url);
            // 与该 Agent 的 native 会话键保持一致（浏览器::Agent-<aid 前 8 位>），按 Agent 隔离
            const agentTabName = `Agent-${id.slice(0, 8)}`;
            st.ensureTab("浏览器", agentTabName, url);
            st.syncTabUrl(`浏览器::${agentTabName}`, url);
          }
        } else if (event === "tool_end") {
          const toolName = String(p.name ?? "");
          const target = findRunningTool(toolName);
          if (target) {
            target.tool.status = p.denied ? "denied" : (p.error ? "error" : "done");
            target.tool.durationMs = p.duration_ms !== undefined ? Number(p.duration_ms) : undefined;
            target.tool.resultPreview = p.result_preview ? String(p.result_preview) : undefined;
            target.tool.resultChars = p.result_chars !== undefined ? Number(p.result_chars) : undefined;
            target.tool.error = p.error ? String(p.error) : undefined;
            // 完成/失败后自动展开，把执行结果、参数内联渲染出来（可手动收起）
            if (target.tool.resultPreview || target.tool.error) {
              timelineExpandedRef.current[target.key] = true;
            }
          }
        } else if (event === "agent_end") {
          if (p.duration_ms !== undefined) agentEndInfo.duration_ms = Number(p.duration_ms);
          if (p.usage && typeof p.usage === "object") agentEndInfo.usage = p.usage;
        }
        scheduleFlush();
      }),
      subscribeEvent("agent.chat.approval_request", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        const pendingId = String(p.pending_id ?? "");
        if (!pendingId) return;
        setApprovals((cur) => [...cur.filter((a) => a.pending_id !== pendingId), {
          pending_id: pendingId,
          request_id: requestId,
          tool: String(p.tool ?? ""),
          args: (p.args && typeof p.args === "object" ? p.args : {}) as Record<string, unknown>,
          status: "pending",
        }]);
        // 同步把对应工具行标记为等待审批
        const waiting = findRunningTool(String(p.tool ?? ""));
        if (waiting && waiting.tool.status === "running") {
          waiting.tool.status = "waiting";
        }
        streamStatusRef.current = "等待你确认危险操作…";
        scheduleFlush();
      }),
      subscribeEvent("agent.chat.approval_resolved", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        const pendingId = String(p.pending_id ?? "");
        const approved = Boolean(p.approved);
        markApprovalResolved(pendingId, approved);
        const decided = findRunningTool(String(p.tool ?? ""));
        if (decided && decided.tool.status === "waiting") {
          decided.tool.status = approved ? "running" : "denied";
          if (!approved) decided.tool.error = "用户拒绝执行该操作";
        }
        streamStatusRef.current = approved ? "已允许，正在执行工具…" : "已拒绝，正在继续处理…";
        scheduleFlush();
      }),
      subscribeEvent("agent.chat.error", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        streamStatusRef.current = String(p.message ?? p.code ?? "生成失败");
        // 中断时把未完成的工具行标记为失败，避免一直转圈
        timelineRef.current.forEach((item) => {
          if (item.kind === "tool" && (item.tool.status === "running" || item.tool.status === "waiting")) {
            item.tool.status = "error";
            item.tool.error = "已中止";
          }
          if (item.kind === "thinking" && !item.finished) {
            item.finished = true;
          }
        });
        flushStream();
      }),
      subscribeEvent("agent.chat.cancelled", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        streamStatusRef.current = "已停止";
        // 停止时把未完成的工具行标记为已停止，避免一直转圈
        timelineRef.current.forEach((item) => {
          if (item.kind === "tool" && (item.tool.status === "running" || item.tool.status === "waiting")) {
            item.tool.status = "error";
            item.tool.error = "已停止";
          }
          if (item.kind === "thinking" && !item.finished) {
            item.finished = true;
          }
        });
        flushStream();
      }),
    ];

    try {
      const r = await sendCommand("agent.chat", {
        id,
        request_id: requestId,
        session_id: sessionId,
        message: content,
        options: {
          mode: chatMode,
          model: chatModel,
          reasoning_effort: chatEffort,
        },
        skills: sentSkills,
        context_files: sentFiles,
        attachments: sentAttachments.map((a) => ({
          name: a.name,
          type: "file",
          value: a.path,
        })),
        context: debugMode
          ? { workflow_id: debugWorkflow, node_id: debugNode }
          : undefined,
      }, rpcTimeoutMs);
      const reply = String(r.reply ?? "").trim() || "（模型没有返回内容，请重试）";
      const wasCancelled = Boolean((r as { cancelled?: unknown }).cancelled);
      const work = (r.work && typeof r.work === "object" ? r.work : {}) as WorkMeta;
      const workMeta: WorkMeta = {
        tools: work.tools && work.tools.length ? work.tools : undefined,
        duration_ms: work.duration_ms ?? agentEndInfo.duration_ms,
        usage: (work.usage && Object.keys(work.usage).length ? work.usage : undefined)
          ?? agentEndInfo.usage,
      };
      if (collapseProcessRef.current) {
        // 开启「结束后折叠过程」时，收尾统一折叠思考块与工具明细（不影响流式期间自动展开）
        timelineRef.current.forEach((item) => {
          if (item.kind === "thinking" || item.kind === "tool") {
            timelineExpandedRef.current[item.key] = false;
          }
        });
      }
      // 「运行过程」容器默认态跟随开关：开=折叠，关=展开；历史消息加载默认 process:false
      timelineExpandedRef.current["process"] = collapseProcessRef.current ? false : true;
      const doneSentAt = new Date().toISOString();
      if (!workMeta.tools && !workMeta.duration_ms && !workMeta.usage) {
        patchStream({
          content: reply,
          streaming: false,
          status: wasCancelled ? "已停止" : undefined,
          workMeta: undefined,
          sentAt: doneSentAt,
          expanded: timelineExpandedRef.current,
        });
      } else {
        patchStream({
          content: reply,
          streaming: false,
          status: wasCancelled ? "已停止" : undefined,
          workMeta,
          sentAt: doneSentAt,
          expanded: timelineExpandedRef.current,
        });
      }
    } catch (e) {
      timelineRef.current.forEach((item) => {
        if (item.kind === "tool" && (item.tool.status === "running" || item.tool.status === "waiting")) {
          item.tool.status = "error";
          item.tool.error = "已中止";
        }
        if (item.kind === "thinking" && !item.finished) item.finished = true;
      });
      flushStream();
      patchStream({ streaming: false });
      const msg = errText(e);
      const errCode = e instanceof BridgeCommandError ? e.code : "";
      // 任何异常（前端超时 / 桥接兜底超时 / 其他中断）都补发一次取消，
      // 避免"界面已结束、后台仍在跑"的僵尸任务
      void sendCommand("agent.chat.cancel", { id, request_id: requestId }, 8000).catch(() => {});
      if (msg === "cmd agent.chat timeout" || errCode === "COMMAND_TIMEOUT") {
        setChatError(
          `等待 Agent 响应超时（已等待约 ${Math.round(rpcTimeoutMs / 1000)} 秒），已请求中止本轮任务。`,
        );
      } else {
        setChatError(msg);
      }
    } finally {
      unsubs.forEach((fn) => fn());
      // 请求异常/取消时后端会清理等待中的审批，前端同步移除失效卡片
      setApprovals((cur) => cur.filter((a) => (
        a.request_id !== requestId || a.status !== "pending"
      )));
      streamMsgIdRef.current = "";
      streamBufferRef.current = "";
      streamStatusRef.current = "";
      timelineRef.current = [];
      timelineExpandedRef.current = {};
      if (streamRafRef.current !== null) {
        cancelAnimationFrame(streamRafRef.current);
        streamRafRef.current = null;
      }
      setSending(false);
      setStopping(false);
      sendingLockRef.current = false;
      stopRidRef.current = "";
      // 任务结束（成功/异常）即清除应用级 in-flight 标记；离开期间结束的会由 AppShell 兜底清除
      useLiveAgentRun.getState().clear(id, requestId);
      // 仍在页面时结束：本地已收尾，移除应用级快照；若已离开（卸载）则保留，
      // 供下次回到页面时读取完整快照并重载正式会话
      if (mountedRef.current) useLiveRun.getState().remove(requestId);
    }
  }

  // 「停止」进行中的对话：让后端置位取消；模型收尾后以（已停止）落盘
  // agent.chat.cancel 只是置位取消标记，真正停下要等当前工具/模型调用返回，
  // 所以点击后立刻切到「正在停止…」态，否则按钮看起来毫无反应。
  async function stopRun() {
    if (stopping) return;
    const rid = stopRidRef.current || useLiveRun.getState().byAgent(id)?.request_id;
    if (!rid) return;
    setStopping(true);
    try {
      await sendCommand("agent.chat.cancel", { id, request_id: rid }, 8000);
    } catch {
      // 请求可能刚好已结束（如点击瞬间后端刚收尾）：静默忽略
      setStopping(false);
    }
  }

  async function resetChat() {
    const ok = await confirmOpen({
      title: debugMode ? "清空调试对话" : "开始新对话",
      message: debugMode
        ? "将清空当前节点的调试会话，不影响主会话。"
        : "将清空该 Agent 的主会话，历史消息不可恢复。",
      danger: true,
      confirmText: "清空",
    });
    if (!ok) return;
    try {
      await sendCommand("agent.session.reset", { id, session_id: sessionId });
      setMessages([]);
      setChatError("");
      setSessionTitle(""); // 会话文件已删，回落「对话 / 节点调试对话」，新消息落盘后随 loadAgent 更新
      toast.ok("已开始新对话");
    } catch (e) {
      toast.err(`重置会话失败：${errText(e)}`);
    }
  }

  if (loading && !doc) {
    return <div className="wf-empty"><Loader2 size={16} className="spin" /> 加载 Agent 中…</div>;
  }
  if (error || !doc) {
    return (
      <div className="wf-empty">
        <div>{error || "Agent 不存在"}</div>
        <button className="wf-btn" onClick={() => navigate("/agents")}>
          <ArrowLeft size={13} /> 返回全部 Agent
        </button>
      </div>
    );
  }

  const selectedTools = new Set(doc.tools);
  const selectedSkills = new Set(doc.skills);
  const selectedKnowledge = new Set(doc.knowledge_bases);
  // 工具白名单里的三类扩展 token（后端 agent_service 解析，白名单原样生效）
  const pluginTokens = doc.tools.filter((t) => t.startsWith("plugin:"));
  const pluginRows = pluginTokens.map((token) => {
    const [, pluginId, toolName] = token.split(":");
    const plugin = plugins.find((p) => p.id === pluginId);
    const tool = plugin?.tools.find((t) => t.name === toolName);
    return { token, pluginId, toolName, plugin, tool };
  });
  const mcpTokens = doc.tools.filter((t) => t.startsWith("mcp:"));
  const selectedMcpServerIds = new Set(
    mcpTokens.map((t) => t.split(":")[1]).filter(Boolean),
  );
  const subagentTokens = doc.tools.filter((t) => t.startsWith("subagent:"));
  const selectedSubagentIds = new Set(
    subagentTokens.map((t) => t.slice("subagent:".length)).filter(Boolean),
  );
  // 工作流驱动卡片：从应用级快照派生（关闭后按 request_id 隐藏，新运行重新展示）
  const wfCard = wfRun
    && wfRun.request_id !== wfDismissed
    && (wfRun.session_id ? wfRun.session_id === sessionId : sessionId === "main")
    ? {
        requestId: wfRun.request_id,
        done: wfRun.ended,
        status: wfRun.status,
        error: wfRun.error ?? "",
        tools: wfRun.timeline
          .filter((t): t is Extract<TimelineItem, { kind: "tool" }> => t.kind === "tool")
          .map((t) => ({ name: t.tool.name, status: t.tool.status })),
      }
    : null;

  return (
    <div className="wf-page agents-detail">
      {isFloatWindow ? (
        // 子窗口为活跃实例：主窗口该 Agent 处于「已脱离」占位，编辑与对话在本窗正常生效
        <div className="agents-float-banner">
          <span>活跃子窗口 · 主窗口该 Agent 处于「已脱离」占位，编辑与对话正常生效</span>
          <button
            type="button"
            className="wf-btn"
            title="定位主窗口并打开该 Agent 页"
            onClick={() => void sendCommand("window.navigate", { path: `/agents/${encodeURIComponent(id)}` }).catch(() => {})}
          >
            <ExternalLink size={13} /> 主窗口打开
          </button>
        </div>
      ) : (
        <AgentTabBar />
      )}
      {linkMenu ? createPortal(
        <>
          <div className="agents-chat__link-mask" onPointerDown={() => setLinkMenu(null)} />
          <div
            className="agents-chat__link-menu"
            role="menu"
            style={{
              left: Math.max(8, Math.min(linkMenu.x, window.innerWidth - 208)),
              top: Math.max(8, Math.min(linkMenu.y, window.innerHeight - (linkMenu.url ? 116 : 52))),
            }}
          >
            {linkMenu.url ? (
              <>
                <button type="button" role="menuitem" onClick={() => void copyChatText(linkMenu.url!, "已复制链接")}>
                  <Copy size={13} /> 复制链接
                </button>
                <button type="button" role="menuitem" onClick={() => void openLinkInWorkspace(linkMenu.url!)}>
                  <ExternalLink size={13} /> 在工作区打开
                </button>
                <button type="button" role="menuitem" onClick={() => void openLinkInSystem(linkMenu.url!)}>
                  <Globe size={13} /> 系统浏览器打开
                </button>
              </>
            ) : null}
            {linkMenu.copyText ? (
              <button type="button" role="menuitem" onClick={() => void copyChatText(linkMenu.copyText!, "已复制所选内容")}>
                <Copy size={13} /> 复制所选内容
              </button>
            ) : null}
          </div>
        </>,
        document.body,
      ) : null}
      {previewImg ? createPortal(
        // 图片放大预览：复用工作流结果区的全屏查看器样式（点击遮罩或「关闭」退出）
        <div className="wf-img-viewer" onClick={() => setPreviewImg(null)}>
          <img
            src={previewImg}
            alt="图片预览"
            onClick={(e) => e.stopPropagation()}
          />
          <button type="button" className="wf-img-viewer__close" onClick={() => setPreviewImg(null)}>
            关闭
          </button>
        </div>,
        document.body,
      ) : null}
      {promptOptimizeOpen ? (
        <PromptOptimizeDialog
          kind="agent_system"
          title="系统提示词"
          original={doc.system_prompt}
          context={agentPromptContext(doc, model)}
          onClose={() => setPromptOptimizeOpen(false)}
          onApply={(text) => patch({ system_prompt: text })}
        />
      ) : null}
      {taskOptimizeOpen ? (
        <PromptOptimizeDialog
          kind="agent_task"
          title="提示词"
          original={input}
          context={{ ...agentPromptContext(doc, model), paired_system_prompt: doc.system_prompt }}
          onClose={() => setTaskOptimizeOpen(false)}
          onApply={(text) => {
            // 外部回填会重写整个输入框：把优化结果里保留的「【技能：名称】」标记
            // 重新映射回技能 id，RichComposer 会再还原成胶囊（WYSIWYG）
            const mounted = new Set(doc?.skills ?? []);
            const ids = [...text.matchAll(/【技能：([^】]+)】/g)]
              .map((m) => skills.find((s) => s.name === m[1] && mounted.has(s.id))?.id)
              .filter((x): x is string => !!x);
            setInput(text);
            setPickedSkillIds(new Set(ids));
          }}
        />
      ) : null}
      {descOptimizeOpen ? (
        <PromptOptimizeDialog
          kind="agent_description"
          title="描述"
          original={doc.description}
          context={{ ...agentPromptContext(doc, model), paired_system_prompt: doc.system_prompt }}
          onClose={() => setDescOptimizeOpen(false)}
          onApply={(text) => patch({ description: text })}
        />
      ) : null}
      {skillMgrOpen ? createPortal(
        <SkillLibraryModal onClose={() => setSkillMgrOpen(false)} />,
        document.body,
      ) : null}
      {kbMgrOpen ? createPortal(
        <KnowledgeManagerModal onClose={() => setKbMgrOpen(false)} />,
        document.body,
      ) : null}
      {profileMgrOpen ? <ProfileManager onClose={() => setProfileMgrOpen(false)} /> : null}
      <div className={"agents-detail__body" + (floatMode ? " agents-detail__body--float" : "")} ref={floatRootRef}>
        {floatMode ? (
          <>
            {/* 底层：工作区铺满（浮动模式下工作区强制存在） */}
            <div className="agents-float__workspace">
              <AgentSidebar
                width={99999}
                agentId={id}
                workspace={doc.workspace}
                suspended={historyOpen || usageOpen || sidebarResizing || floatResizing}
                onClose={() => {}}
              />
            </div>
            {/* 顶层：设置+对话悬浮面板（几何由 floatRect 驱动：top/right/width/height 或 bottom） */}
            <div
              className="agents-float__panel"
              style={{
                top: 10 + floatRect.y,
                right: 10 + floatRect.x,
                width: floatRect.w,
                height: floatRect.h ?? undefined,
                bottom: floatRect.h == null ? 10 : undefined,
              }}
            >
              {/* 八向拉伸把手：边 7px 命中区 + 角 12x12（左缘既有 + 新增 7 个） */}
              <div
                className="agents-float__resizer agents-float__rs--left"
                title="拖动调整宽度"
                onPointerDown={(e) => startFloatResize(e, "left")}
              >
                <span className="agents-float__grip" />
              </div>
              <div
                className="agents-float__resizer agents-float__rs--top"
                title="拖动调整高度"
                onPointerDown={(e) => startFloatResize(e, "top")}
              />
              <div
                className="agents-float__resizer agents-float__rs--right"
                title="拖动调整宽度"
                onPointerDown={(e) => startFloatResize(e, "right")}
              />
              <div
                className="agents-float__resizer agents-float__rs--bottom"
                title="拖动调整高度"
                onPointerDown={(e) => startFloatResize(e, "bottom")}
              />
              <div
                className="agents-float__resizer agents-float__rs--topleft"
                title="拖动调整大小"
                onPointerDown={(e) => startFloatResize(e, "topleft")}
              />
              <div
                className="agents-float__resizer agents-float__rs--topright"
                title="拖动调整大小"
                onPointerDown={(e) => startFloatResize(e, "topright")}
              />
              <div
                className="agents-float__resizer agents-float__rs--bottomleft"
                title="拖动调整大小"
                onPointerDown={(e) => startFloatResize(e, "bottomleft")}
              />
              <div
                className="agents-float__resizer agents-float__rs--bottomright"
                title="拖动调整大小"
                onPointerDown={(e) => startFloatResize(e, "bottomright")}
              />
              <div
                className="agents-float__settings"
                style={configCollapsed ? { display: "none" } : { width: configWidth, flex: "0 0 auto" }}
              >
                {configCollapsed ? null : (
        <div className="agents-detail__config">
          {debugMode ? (
            <div className="agents-debug-banner">
              正在调试工作流「{debugWorkflowName || "未命名工作流"}」的 Agent 节点，使用独立调试会话；消息不会写入主会话。
              <Link className="agents-debug-banner__link" to={`/workflows/${encodeURIComponent(debugWorkflow)}`}>
                <WorkflowIcon size={12} /> 返回工作流
              </Link>
            </div>
          ) : null}

          <section className="wf-ai-section">
            <div className="agents-config-head">
              <div className="wf-ai-section__head">基本信息</div>
              <button
                type="button"
                className="agents-config-collapse"
                title="收起配置栏"
                onClick={() => {
                  setConfigCollapsed(true);
                  adjustFloatForSettings(true); // 浮动模式：面板向右收窄 280（左缘右移）
                }}
              >
                <ChevronLeft size={13} />
              </button>
            </div>
            <div className="wf-ai-rows">
              <label className="wf-field">
                <span className="wf-field__label">名称</span>
                <input
                  className="wf-input"
                  value={doc.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  placeholder="Agent 名称"
                />
              </label>
              <label className="wf-field">
                <span className="wf-field__label">描述</span>
                <div className="agents-prompt-field">
                  <textarea
                    className="wf-input agents-textarea"
                    rows={2}
                    value={doc.description}
                    onChange={(e) => patch({ description: e.target.value })}
                    placeholder="一句话说明这个 Agent 的职责"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="agents-prompt-optimize"
                    title={doc.description.trim()
                      ? "用 AI 优化描述"
                      : "用 AI 生成描述"}
                    onClick={() => setDescOptimizeOpen(true)}
                  >
                    <Sparkles size={11} />
                    <span>{doc.description.trim() ? "AI 优化" : "AI 生成"}</span>
                  </button>
                </div>
              </label>
              <label className="wf-field">
                <span className="wf-field__label">系统提示词</span>
                <div className="agents-prompt-field">
                  <textarea
                    className="wf-input agents-textarea"
                    rows={5}
                    value={doc.system_prompt}
                    onChange={(e) => patch({ system_prompt: e.target.value })}
                    placeholder="定义 Agent 的角色、能力与输出要求"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="agents-prompt-optimize"
                    title={doc.system_prompt.trim()
                      ? "用 AI 优化系统提示词"
                      : "用 AI 生成系统提示词"}
                    onClick={() => setPromptOptimizeOpen(true)}
                  >
                    <Sparkles size={11} />
                    <span>{doc.system_prompt.trim() ? "AI 优化" : "AI 生成"}</span>
                  </button>
                </div>
              </label>
              <div className="agents-params">
                <label className="wf-field">
                  <span className="wf-field__label">温度</span>
                  <input
                    className="wf-input"
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    value={doc.temperature}
                    onChange={(e) => patch({ temperature: Number(e.target.value) })}
                  />
                </label>
                <label className="wf-field">
                  <span className="wf-field__label">最大步数</span>
                  <input
                    className="wf-input"
                    type="number"
                    min={1}
                    value={doc.max_steps}
                    onChange={(e) => patch({ max_steps: Math.max(1, Number(e.target.value) || 1) })}
                  />
                </label>
                <label className="wf-field">
                  <span className="wf-field__label">超时（秒）</span>
                  <input
                    className="wf-input"
                    type="number"
                    min={1}
                    value={doc.timeout}
                    onChange={(e) => patch({ timeout: Math.max(1, Number(e.target.value) || 1) })}
                  />
                </label>
              </div>
              <label className="wf-field">
                <span className="wf-field__label">记忆自动沉淀</span>
                <label className="agents-automem" title="每轮对话结束后，用模型自动把值得记住的信息（偏好、背景、决定、待办）并入该 Agent 专属记忆；无需 Agent 主动调用工具">
                  <input
                    type="checkbox"
                    checked={doc.auto_memory}
                    onChange={(e) => patch({ auto_memory: e.target.checked })}
                  />
                  <span>对话结束后自动沉淀重要信息到专属记忆</span>
                </label>
              </label>
              <label className="wf-field">
                <span className="wf-field__label">工作区</span>
                <div className="agents-workspace">
                  <input
                    className="wf-input"
                    value={doc.workspace}
                    onChange={(e) => patch({ workspace: e.target.value })}
                    placeholder="留空则使用 data/workspaces/agents/<AgentID>"
                  />
                  <button type="button" className="wf-btn" onClick={() => void pickWorkspace()}>
                    <FolderOpen size={13} /> 选择
                  </button>
                </div>
              </label>
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-ai-section__head">工具白名单 · 已选 {doc.tools.length}</div>
            <div className="wf-field__hint">
              默认「手动审批」：命令、写文件与浏览器写操作需确认，读取/查询直接执行；切换为「自动执行」后全部直接运行。
            </div>
            <div className="wf-agent-tools">
              <div className="wf-agent-tools__group">
                <div className="wf-agent-tools__title">内置工具</div>
                {BUILTIN_TOOLS.map((tool) => {
                  const token = `builtin:${tool.name}`;
                  return (
                    <label className="wf-agent-tool" key={token} title={tool.desc}>
                      <input
                        type="checkbox"
                        checked={selectedTools.has(token)}
                        onChange={(e) => toggleTool(token, e.target.checked)}
                      />
                      <span className="wf-agent-tool__name">{tool.label}</span>
                      <span className="wf-agent-tool__desc">{tool.desc}</span>
                    </label>
                  );
                })}
              </div>
              <div className="wf-agent-tools__group">
                <div className="wf-agent-tools__title">浏览器工具</div>
                {BROWSER_TOOLS.map((tool) => {
                  const token = `browser:${tool.name}`;
                  return (
                    <label className="wf-agent-tool" key={token} title={tool.desc}>
                      <input
                        type="checkbox"
                        checked={selectedTools.has(token)}
                        onChange={(e) => toggleTool(token, e.target.checked)}
                      />
                      <span className="wf-agent-tool__name">{tool.label}</span>
                      <span className="wf-agent-tool__desc">{tool.desc}</span>
                    </label>
                  );
                })}
              </div>
              {/* 插件工具：选择已安装插件的工具，可覆盖参数（档案 tool_params，优先于插件库默认参数） */}
              <div className="wf-agent-tools__group">
                <div className="wf-agent-tools__head">
                  <div className="wf-agent-tools__title">插件工具</div>
                  <div className="wf-agent-tools__headactions">
                    <AgentPluginToolPicker
                      plugins={plugins}
                      selected={selectedTools}
                      loading={pluginsLoading}
                      onToggle={toggleTool}
                    />
                    <button
                      type="button"
                      className="wf-btn wf-btn--sm"
                      title="管理插件库（导入 / 删除 / 配置默认参数）"
                      onClick={() => openSettingsModal({ tab: "plugins" })}
                    >
                      <Settings size={13} /> 管理
                    </button>
                  </div>
                </div>
                {pluginRows.length === 0 ? (
                  <div className="wf-agent-tools__empty">
                    {pluginsLoading ? "正在读取插件…"
                      : plugins.length === 0 ? "暂无插件，点击「管理」导入插件"
                        : "尚未添加插件工具"}
                  </div>
                ) : pluginRows.map(({ token, pluginId, toolName, plugin, tool }) => {
                  const missing = pluginsLoaded && (!plugin || !tool);
                  const fields = tool?.inputs ?? [];
                  const hasParams = !missing && fields.length > 0;
                  const defaults = savedDefaultsOf(plugin, tool);
                  const overrides = (doc.tool_params ?? {})[token] ?? {};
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
                                  <select className="wf-input wf-input--sm" value={String(raw ?? "")}
                                    onChange={(e) => setToolParam(token, field.name, e.target.value)}>
                                    <option value="">未设置</option>
                                    {(field.options as unknown[]).map((o) => (
                                      <option key={String(o)} value={String(o)}>{String(o)}</option>
                                    ))}
                                  </select>
                                );
                              } else {
                                control = (
                                  <input
                                    className="wf-input wf-input--sm"
                                    value={raw == null ? "" : String(raw)}
                                    placeholder={field.description || `请输入 ${field.label || field.name}`}
                                    onChange={(e) => setToolParam(token, field.name, e.target.value)}
                                  />
                                );
                              }
                              return (
                                <div className="wf-varrow" key={field.name}>
                                  <div className="wf-plugin-fieldname"
                                    title={[field.name, field.description].filter(Boolean).join(" · ")}>
                                    <span>{field.label || field.name}</span>
                                    {field.required ? <span className="wf-req">必填</span> : null}
                                  </div>
                                  <span className="wf-plugin-type" title={field.type || "string"}>
                                    {field.type || "string"}
                                  </span>
                                  {control}
                                </div>
                              );
                            })}
                          </div>
                          <div className="wf-agent-tool__paramactions">
                            <span>仅当前 Agent 生效（优先于插件库默认参数）</span>
                            <button
                              type="button"
                              className="wf-btn wf-btn--sm"
                              onClick={() => resetToolParams(token)}
                            >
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

          {/* MCP 服务：勾选服务 = 启用其全部工具，再按需取消单个工具 */}
          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">MCP 服务 · 已选 {mcpTokens.length} 个工具</div>
              <div className="wf-agent-tools__headactions">
                <AgentMcpPicker
                  servers={mcpServers}
                  selected={selectedMcpServerIds}
                  loading={mcpServersLoading}
                  toolsLoading={mcpToolsLoading}
                  onToggle={(server, checked) => void toggleMcpServer(server, checked)}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理 MCP 服务（新增 / 编辑 / 删除）"
                  onClick={() => openSettingsModal({ tab: "mcps" })}
                >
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
              ) : mcpTokens.length === 0 ? (
                <div className="wf-agent-tools__empty">尚未添加 MCP 服务</div>
              ) : [...selectedMcpServerIds].map((sid) => {
                  const server = mcpServers.find((s) => s.id === sid);
                  const list = mcpTools[sid];
                  const err = mcpToolErrors[sid];
                  const toolsOfServer = mcpTokens.filter((t) => t.split(":")[1] === sid);
                  const open = Boolean(mcpOpen[sid]);
                  return (
                    <div className="wf-agent-tools__plugin" key={sid}>
                      <div className="wf-agent-tools__plugin-name" title={server?.description || server?.name || sid}>
                        <button
                          type="button"
                          className="wf-agent-tools__toggle"
                          aria-expanded={open}
                          title={open ? "收起工具列表" : "展开工具列表"}
                          onClick={() => setMcpOpen((cur) => ({ ...cur, [sid]: !open }))}
                        >
                          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </button>
                        <span className="wf-agent-tools__plugin-title">
                          {server ? server.name : `服务已失效（${sid}）`}
                        </span>
                        {server ? <span className="wf-agent-tools__transport">{server.transport}</span> : null}
                        <button
                          type="button"
                          className="wf-agent-tools__load"
                          disabled={!server}
                          onClick={() => void loadMcpTools(sid, Boolean(list))}
                        >
                          {!server ? "服务已删除" : mcpToolsLoading[sid] ? "连接中…" : list ? "刷新工具" : "加载工具"}
                        </button>
                        <button
                          type="button"
                          className="wf-agent-tool__del"
                          title="移除该服务的全部工具"
                          onClick={() => removeMcpServerTokens(sid)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                      {open ? (
                        <>
                          {err ? <div className="wf-agent-tools__empty">{err}</div> : null}
                          {list && list.length === 0 && !err ? (
                            <div className="wf-agent-tools__empty">该服务没有可用工具</div>
                          ) : null}
                          {(list ?? []).map((t) => {
                            const value = `mcp:${sid}:${t.name}`;
                            return (
                              <label className="wf-agent-tool" key={value} title={t.description || t.name}>
                                <input
                                  type="checkbox"
                                  checked={selectedTools.has(value)}
                                  onChange={(e) => toggleTool(value, e.target.checked)}
                                />
                                <span className="wf-agent-tool__name">{t.name}</span>
                                <span className="wf-agent-tool__desc">{t.description || ""}</span>
                              </label>
                            );
                          })}
                          {/* 工具列表未加载时的已选 token 也可见（按名称展示） */}
                          {(!list || list.length === 0) && toolsOfServer.length > 0 ? toolsOfServer.map((value) => (
                            <label className="wf-agent-tool" key={value} title={value}>
                              <input
                                type="checkbox"
                                checked
                                onChange={() => {}}
                              />
                              <span className="wf-agent-tool__name">{value.split(":")[2]}</span>
                              <span className="wf-agent-tool__desc">工具列表未加载，可点击上方「加载工具」</span>
                            </label>
                          )) : null}
                        </>
                      ) : null}
                    </div>
                  );
                })}
            </div>
          </section>

          {/* 子 Agent：主 Agent 通过工具委派任务，结果只回传摘要 */}
          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">子 Agent · 已选 {selectedSubagentIds.size}</div>
              <div className="wf-agent-tools__headactions">
                <AgentSubagentPicker
                  subagents={subagents}
                  selected={selectedSubagentIds}
                  loading={subagentsLoading}
                  onToggle={(id, checked) => toggleTool(`subagent:${id}`, checked)}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理子 Agent（新增 / 编辑 / 删除）"
                  onClick={() => openSettingsModal({ tab: "subagents" })}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              在「管理」中维护子 Agent 后选择启用；Agent 通过工具把任务委派给子 Agent，结果只回传摘要。子 Agent 默认继承主 Agent 的工具（不包含其他子 Agent）。
            </div>
            <div className="wf-agent-tools">
              {selectedSubagentIds.size === 0 ? (
                <div className="wf-agent-tools__empty">尚未添加子 Agent</div>
              ) : [...selectedSubagentIds].map((id) => {
                  const config = subagents.find((s) => s.id === id);
                  const missing = subagentsLoaded && !config;
                  return (
                    <div
                      key={id}
                      className={"wf-agent-tool wf-agent-tool--selected wf-agent-tool--entry" + (missing ? " is-missing" : "")}
                      title={id}
                    >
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
                        onClick={() => toggleTool(`subagent:${id}`, false)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">Skill · 已挂载 {doc.skills.length}</div>
              <div className="wf-agent-tools__headactions">
                <AgentSkillPicker
                  skills={skills}
                  selected={selectedSkills}
                  loading={skillsLoading}
                  onToggle={toggleSkill}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理 Skill 库（新增/编辑/删除）"
                  onClick={() => setSkillMgrOpen(true)}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              选中的技能会注入系统提示词概要，Agent 通过 skill_load 按需读取正文。
            </div>
            <div className="wf-agent-tools">
              {doc.skills.length === 0 ? (
                <div className="wf-agent-tools__empty">尚未挂载 Skill</div>
              ) : doc.skills.map((sid) => {
                  const meta = skills.find((s) => s.id === sid);
                  const missing = !meta;
                  return (
                    <div
                      key={sid}
                      className={"wf-agent-tool wf-agent-tool--selected wf-agent-tool--entry" + (missing ? " is-missing" : "")}
                      title={sid}
                    >
                      <span className="wf-agent-tool__name">
                        {meta ? meta.name : `Skill 已失效（${sid}）`}
                      </span>
                      <span className="wf-agent-tool__desc">
                        {missing ? "请从 Skill 库重新挂载" : (meta.description || meta.category || sid)}
                      </span>
                      <button
                        type="button"
                        className="wf-agent-tool__del"
                        title="移除"
                        onClick={() => toggleSkill(sid, false)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">
                知识库 · 已挂载 {doc.knowledge_bases.length}
              </div>
              <div className="wf-agent-tools__headactions">
                <AgentKnowledgePicker
                  bases={kbBases}
                  selected={selectedKnowledge}
                  loading={kbLoading}
                  onToggle={toggleKnowledge}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理知识库（新增/编辑/删除）"
                  onClick={() => setKbMgrOpen(true)}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              选中的知识库会自动暴露 knowledge_search 工具，只检索已勾选的资料。
              {doc.knowledge.length > 0 ? `另有 ${doc.knowledge.length} 个旧版本地知识源路径（不参与检索，可在后端档案中清理）。` : ""}
            </div>
            <div className="wf-agent-tools">
              {doc.knowledge_bases.length === 0 ? (
                <div className="wf-agent-tools__empty">尚未挂载知识库</div>
              ) : doc.knowledge_bases.map((bid) => {
                  const base = kbBases.find((k) => k.id === bid);
                  const missing = !base;
                  return (
                    <div
                      key={bid}
                      className={"wf-agent-tool wf-agent-tool--selected wf-agent-tool--entry" + (missing ? " is-missing" : "")}
                      title={bid}
                    >
                      <span className="wf-agent-tool__name">
                        {base ? base.name : `知识库已失效（${bid}）`}
                      </span>
                      <span className="wf-agent-tool__desc">
                        {missing ? "请到「管理」中重新创建或移除" : base.path}
                      </span>
                      <button
                        type="button"
                        className="wf-agent-tool__del"
                        title="移除"
                        onClick={() => toggleKnowledge(bid, false)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
            </div>
          </section>

          {/* 浏览器 Profile：单选（默认 shared），管理走 ProfileManager 弹窗 */}
          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">浏览器 Profile · 已选 1</div>
              <div className="wf-agent-tools__headactions">
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理浏览器 Profile（新增 / 改名 / 删除）"
                  onClick={() => setProfileMgrOpen(true)}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              每个 Profile 有独立的 cookie / 登录态，用于多账号场景；留空（共享）时所有 Agent 使用同一登录态。管理 Profile 请点「管理」。
            </div>
            <div className="wf-agent-tools">
              {/* 共享 profile（默认）选项：id = "" */}
              <label className="wf-agent-tool" key="__shared__">
                <input
                  type="radio"
                  name="browser-profile"
                  checked={browserProfile === ""}
                  onChange={() => { setBrowserProfile(""); patch({ browser_profile_id: "" }); }}
                />
                <span className="wf-agent-tool__name">共享 profile（默认）</span>
                <span className="wf-agent-tool__desc">所有 Agent 共用登录态</span>
              </label>
              {profiles.filter((p) => !p.is_shared).map((p) => (
                <label className="wf-agent-tool" key={p.id}>
                  <input
                    type="radio"
                    name="browser-profile"
                    checked={browserProfile === p.id}
                    onChange={() => { setBrowserProfile(p.id); patch({ browser_profile_id: p.id }); }}
                  />
                  <span className="wf-agent-tool__name">{p.name}</span>
                  <span className="wf-agent-tool__desc">
                    {p.user_agent.trim() !== "" ? "UA 已自定义" : ""}
                  </span>
                </label>
              ))}
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-ai-section__head">关联工作流 · {references.length} 个节点</div>
            {references.length === 0 ? (
              <div className="wf-agent-tools__empty">尚未被工作流 Agent 节点引用</div>
            ) : (
              <div className="agents-refs">
                {references.map((ref) => (
                  <Link
                    className="agents-ref"
                    key={`${ref.workflow_id}-${ref.node_id}`}
                    to={`/workflows/${encodeURIComponent(ref.workflow_id)}`}
                    title="打开工作流"
                  >
                    <WorkflowIcon size={12} />
                    <span className="agents-ref__name">{ref.workflow_name}</span>
                    <span className="agents-ref__node">{ref.node_id}</span>
                  </Link>
                ))}
              </div>
            )}
          </section>
        </div>
                )}
              </div>
              {!configCollapsed ? (
                <div
                  className="agents-float__divider"
                  title="拖动调整设置列宽度"
                  onPointerDown={startFloatDividerDrag}
                >
                  <span className="agents-float__divider-grip" />
                </div>
              ) : null}
              <div
                className="agents-float__chat"
                style={{ flex: 1, minWidth: 0 }}
              >
        <div className="agents-detail__chat">
          {/* 浮动模式：头部行是面板拖拽把手（内部按钮经 startFloatMove 的 target 检查跳过）；
              双击标题复位位置/宽度。不挂在对话列整体上，避免点消息/选词误触发 */}
          <div
            className="agents-chat__head"
            onPointerDown={startFloatMove}
            onDoubleClick={resetFloatPanel}
          >
            {configCollapsed ? (
              <button
                type="button"
                className="agents-config-collapse"
                title="展开配置栏"
                onClick={() => {
                  setConfigCollapsed(false);
                  adjustFloatForSettings(false); // 浮动模式：面板向左扩展 280（右缘不动）
                }}
              >
                <ChevronRight size={13} />
              </button>
            ) : null}
            <span
              className="agents-chat__title"
              title={sessionTitle || undefined}
            >
              <Sparkles size={14} />
              <span className="agents-chat__title-text">
                {sessionTitle || (debugMode ? "节点调试对话" : "对话")}
              </span>
            </span>
            <div className="agents-chat__actions">
              <div className="agents-chat__history">
                <button
                  className="wf-btn wf-btn--sm"
                  data-agent-history-toggle
                  onClick={() => {
                    // 原生浏览器控件可能盖住 HTML 浮层，打开前先隐藏
                    if (!historyOpen) {
                      void sendCommand("browser.hide", {}).catch(() => {});
                    }
                    setHistoryOpen((cur) => !cur);
                  }}
                >
                  <History size={12} /> 历史对话
                </button>
                {historyOpen ? (
                  <AgentHistoryPopover
                    agentId={id}
                    currentSessionId={sessionId}
                    onSelect={(next) => {
                      setSessionId(next);
                      setChatError("");
                    }}
                    onRenamed={(sid, title) => {
                      if (sid === sessionId) setSessionTitle(title);
                    }}
                    onClose={closeHistory}
                  />
                ) : null}
              </div>
              <div className="agents-chat__history">
                <button
                  className="wf-btn wf-btn--sm"
                  data-agent-usage-toggle
                  onClick={() => setUsageOpen((cur) => !cur)}
                >
                  <Activity size={12} /> 用量
                </button>
                {usageOpen ? (
                  <AgentUsagePopover agentId={id} onClose={closeUsage} />
                ) : null}
              </div>
              <button
                className="wf-btn wf-btn--sm"
                onClick={() => void resetChat()}
                disabled={sending || messages.length === 0}
              >
                <Trash2 size={12} /> 新对话
              </button>
              <button
                type="button"
                className={"wf-btn wf-btn--sm agents-float-toggle" + (floatMode ? " is-active" : "")}
                onClick={toggleFloatMode}
                title="悬浮在工作区上方（工作区全铺）"
                aria-pressed={floatMode}
              >
                <Layers size={12} />
              </button>
              <button
                className={"wf-btn wf-btn--sm agent-sidebar-toggle" + (sidebarOpen ? " is-active" : "")}
                onClick={() => setSidebarOpen((cur) => !cur)}
                title="侧边栏"
                aria-pressed={sidebarOpen}
                disabled={floatMode}
              >
                <PanelRight size={12} />
              </button>
            </div>
          </div>

          <div className="agents-chat__viewport">
          {outlineItems.length > 1 ? (
            <div
              className={"agents-chat__outline" + (outlineOpen ? " is-open" : "")}
              onMouseEnter={openOutline}
              onMouseLeave={scheduleCloseOutline}
            >
              <div className="agents-chat__outline-rail">
                {outlineItems.map((it) => (
                  <button
                    key={it.id}
                    type="button"
                    className={"agents-chat__outline-dot" + (it.id === activeMsgId ? " is-active" : "")}
                    title={`第 ${it.index} 轮提问`}
                    aria-label={`跳到第 ${it.index} 轮提问`}
                    onClick={() => jumpToMessage(it.id)}
                  />
                ))}
              </div>
              {outlineOpen ? (
                <div className="agents-chat__outline-panel" role="navigation" aria-label="对话目录">
                  {outlineItems.map((it) => (
                    <button
                      key={it.id}
                      type="button"
                      className={"agents-chat__outline-item" + (it.id === activeMsgId ? " is-active" : "")}
                      onClick={() => jumpToMessage(it.id)}
                    >
                      <span className="agents-chat__outline-num">{it.index}</span>
                      <span className="agents-chat__outline-text">{it.text}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="agents-chat__body" ref={listRef}
            onScroll={(e) => { onListScroll(e); setLinkMenu(null); }}
            onClick={handleChatBodyClick} onContextMenu={handleChatBodyContext}>
            {wfCard ? (
              <div className={"agents-chat__wf-live" + (wfCard.done ? " is-done" : "")}>
                <div className="agents-chat__wf-live-head">
                  <span className="agents-chat__wf-live-title">
                    {wfCard.done ? "工作流驱动的 Agent 运行已结束" : "工作流正在驱动此 Agent"}
                  </span>
                  <button
                    className="agents-chat__wf-live-x"
                    onClick={() => setWfDismissed(wfCard.requestId)}
                    aria-label="关闭"
                  >×</button>
                </div>
                <div className="agents-chat__wf-live-status">
                  {wfCard.error || wfCard.status || "…"}
                </div>
                {wfCard.tools.length ? (
                  <ul className="agents-chat__wf-live-tools">
                    {wfCard.tools.map((t, i) => (
                      <li
                        key={i}
                        className={`agents-chat__wf-live-tool agents-chat__wf-live-tool--${t.status}`}
                      >{t.name}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {messages.length === 0 ? (
              <div className="agents-chat__welcome">
                <div className="agents-chat__hello">
                  <Sparkles size={18} />
                  <span>{debugMode ? "正在调试 Agent 节点" : `你好，我是 ${doc.name || "Agent"}`}</span>
                </div>
                <p>
                  {debugMode
                    ? "当前对话使用独立调试会话，消息会带上工作流与节点上下文，不会污染主会话。"
                    : "配置会保存到 Agent 定义库，主会话跨页面保留；工作流 Agent 节点绑定后运行时复用同一套配置。"}
                </p>
              </div>
            ) : (
              messages.map((msg) => (
                <div
                  className={`agents-chat__msg agents-chat__msg--${msg.role}`}
                  key={msg.id}
                  data-mid={msg.id}
                  data-role={msg.role}
                >
                  {msg.role === "assistant" && msg.isHistorySummary ? (
                    <HistorySummaryBlock text={msg.content} />
                  ) : msg.role === "assistant" ? (
                    <>
                      <span className="agents-chat__avatar"><Sparkles size={12} /></span>
                      <AssistantMessageContent
                        msg={msg}
                        onToggle={toggleTimelineItem}
                      />
                    </>
                  ) : (
                    <div className="agents-chat__content">
                      <div className="agents-chat__bubble">
                        <Markdown skillChips className="chat-md">{msg.content}</Markdown>
                        {msg.attachPaths?.length || msg.attachmentNames?.length ? (
                          <span className="agents-chat__attach">
                            {msg.attachPaths && msg.attachPaths.length ? (
                              msg.attachPaths.map((p, i) =>
                                IMAGE_EXT_SET.has(p.split(".").pop()?.toLowerCase() ?? "") ? (
                                  <img
                                    key={`att-${i}`}
                                    className="agents-chat__attach-img"
                                    src={localAgentFileUrl(p)}
                                    alt=""
                                    title="点击放大"
                                    onClick={() => setPreviewImg(localAgentFileUrl(p))}
                                  />
                                ) : (
                                  <span key={`att-${i}`} className="agents-chat__attach-file">
                                    {p.split(/[\\/]/).pop()}
                                  </span>
                                ),
                              )
                            ) : (
                              msg.attachmentNames?.join("、")
                            )}
                          </span>
                        ) : null}
                      </div>
                      <MessageMeta
                        role="user"
                        sentAt={msg.sentAt}
                        copyText={msg.content}
                      />
                    </div>
                  )}
                </div>
              ))
            )}
            {sending && !messages.some((m) => m.streaming) ? (
              <div className="agents-chat__msg agents-chat__msg--assistant">
                <span className="agents-chat__avatar"><Sparkles size={12} /></span>
                <div className="agents-chat__bubble agents-chat__bubble--thinking">
                  <Loader2 size={13} className="spin" /> 正在调用工具并生成回复…
                </div>
              </div>
            ) : null}
            {chatError && !(wfCard && wfCard.error) ? <div className="agents-chat__error">{chatError}</div> : null}
          </div>
          {!atBottom ? (
            <button
              type="button"
              className="agents-chat__jump"
              title="跳到底部"
              onClick={jumpToBottom}
            >
              <ChevronDown size={15} />
            </button>
          ) : null}
          </div>

          <div className="agents-chat__composer">
            {attachments.length > 0 ? (
              <div className="agents-chat__attachments">
                {attachments.map((a) => (
                  <span className="agents-chat__attachment" key={a.id || `${a.name}-${a.path}`}>
                    <Paperclip size={11} />
                    {IMAGE_EXT_SET.has(a.path.split(".").pop()?.toLowerCase() ?? "") ? (
                      <img
                        className="agents-chat__attach-thumb"
                        src={localAgentFileUrl(a.path)}
                        alt=""
                        title="点击放大"
                        onClick={() => setPreviewImg(localAgentFileUrl(a.path))}
                      />
                    ) : null}
                    <span className="agents-chat__attachment-name" title={a.name}>{a.name}</span>
                    {formatSize(a.size) ? (
                      <span className="agents-chat__attachment-size">{formatSize(a.size)}</span>
                    ) : null}
                    <button
                      type="button"
                      className="agents-chat__attachment-del"
                      title="移除附件"
                      disabled={sending}
                      onClick={() => setAttachments((cur) => cur.filter((x) => x !== a))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            {attachError ? <div className="agents-chat__attach-error">{attachError}</div> : null}
            {approvals.map((item) => (
              <div className={"agents-approval" + (item.status !== "pending" ? ` is-${item.status}` : "")}
                key={item.pending_id}>
                <div className="agents-approval__head">
                  <span className="agents-approval__icon"><ShieldCheck size={15} /></span>
                  <div className="agents-approval__title">
                    <strong>{toolLabel(item.tool)}</strong>
                    <span>Agent 请求执行此操作，是否允许？</span>
                  </div>
                  {item.status === "pending" ? (
                    <span className="agents-approval__wait">等待确认</span>
                  ) : (
                    <span className="agents-approval__result">
                      {item.status === "approved" ? "已允许" : "已拒绝"}
                    </span>
                  )}
                </div>
                <pre className="agents-approval__detail" title={approvalSummary(item.tool, item.args)}>
                  {approvalSummary(item.tool, item.args)}
                </pre>
                {item.status === "pending" ? (
                  <div className="agents-approval__actions">
                    <button
                      type="button"
                      className="agents-approval__btn agents-approval__btn--deny"
                      disabled={Boolean(resolvingApproval)}
                      onClick={() => void resolveApproval(item, false)}
                    >拒绝</button>
                    <button
                      type="button"
                      className="agents-approval__btn agents-approval__btn--allow"
                      disabled={Boolean(resolvingApproval)}
                      onClick={() => void resolveApproval(item, true)}
                    >
                      {resolvingApproval === item.pending_id
                        ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                      允许执行
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
            {pickedFiles.length > 0 ? (
              <div className="agents-chat__ctx">
                {pickedFiles.map((fp) => (
                  <span className="agents-chat__ctx-chip" key={`fl-${fp}`}>
                    <FolderOpen size={11} />
                    <span className="agents-chat__ctx-name" title={fp}>{fp}</span>
                    <button
                      type="button"
                      className="agents-chat__ctx-del"
                      title="移除引用"
                      disabled={sending}
                      onClick={() => setPickedFiles((cur) => cur.filter((x) => x !== fp))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <div className="agents-chat__composer-box">
              {mention ? (
                <div className="agents-chat__menu" ref={menuRef} onMouseDown={(e) => e.stopPropagation()}>
                  <div className="agents-chat__menu-title">
                    {mention.trigger === "/" ? "选择技能" : "选择文件 / 文件夹"}
                  </div>
                  <div className="agents-chat__menu-list">
                    {mention.trigger === "/" ? (
                      filteredSkills.length > 0 ? filteredSkills.map((s, i) => (
                        <button
                          key={s.id}
                          type="button"
                          className={"agents-chat__menu-item" + (i === mentionIndex ? " is-active" : "")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => pickMentionItem("skill", { skillId: s.id, skillName: s.name })}
                        >
                          <Sparkles size={13} />
                          <span className="agents-chat__menu-name">{s.name}</span>
                          {s.description ? <span className="agents-chat__menu-sub">{s.description}</span> : null}
                        </button>
                      )) : (
                        <div className="agents-chat__menu-empty">
                          {skillsLoading ? "加载技能中…"
                            : (doc?.skills.length ?? 0) === 0
                              ? "该 Agent 未挂载 Skill，请到上方 Skill 区添加"
                              : "没有匹配的已挂载技能"}
                        </div>
                      )
                    ) : filteredFiles.length > 0 ? filteredFiles.map((f, i) => (
                      <button
                        key={f.path}
                        type="button"
                        className={"agents-chat__menu-item" + (i === mentionIndex ? " is-active" : "")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pickMentionItem("file", { filePath: f.path })}
                      >
                        {f.type === "dir" ? <Folder size={13} /> : <FileText size={13} />}
                        <span className="agents-chat__menu-name">{f.path}</span>
                        {f.type === "file" && f.size > 0 ? <span className="agents-chat__menu-sub">{formatSize(f.size)}</span> : null}
                      </button>
                    )) : (
                      <div className="agents-chat__menu-empty">
                        {wsLoading ? "加载工作区中…" : wsError ? wsError : "没有匹配的文件 / 文件夹"}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}
              <RichComposer
                ref={inputRef}
                value={input}
                placeholder="给 Agent 发消息…（/ 选技能，@ 选文件，Enter 发送，Shift + Enter 换行）"
                onChange={(text, picked, caret) => {
                  setInput(text);
                  setPickedSkillIds(new Set(picked.map((s) => s.id)));
                  setMention(detectMention(text, caret));
                  setMentionIndex(0);
                }}
                onPasteFiles={onPasteFiles}
                resolveSkill={(name) => {
                  // 优化回填时把标记还原为胶囊；未挂载/已删除的技能保留为纯文本
                  const mounted = new Set(doc?.skills ?? []);
                  const s = skills.find((x) => x.name === name && mounted.has(x.id));
                  return s ? { id: s.id, name: s.name } : null;
                }}
                onKeyDown={(e) => {
                  if (mention) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      const n = mention.trigger === "/" ? filteredSkills.length : filteredFiles.length;
                      setMentionIndex((i) => (n ? (i + 1) % n : 0));
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      const n = mention.trigger === "/" ? filteredSkills.length : filteredFiles.length;
                      setMentionIndex((i) => (n ? (i - 1 + n) % n : 0));
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      closeMention();
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      if (mention.trigger === "/") {
                        const sel = filteredSkills[Math.min(mentionIndex, filteredSkills.length - 1)];
                        if (sel) pickMentionItem("skill", { skillId: sel.id, skillName: sel.name });
                        else void send();
                      } else {
                        const sel = filteredFiles[Math.min(mentionIndex, filteredFiles.length - 1)];
                        if (sel) pickMentionItem("file", { filePath: sel.path });
                        else void send();
                      }
                      return;
                    }
                  }
                  if (e.key === "Enter") {
                    if (e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    if (e.shiftKey) inputRef.current?.insertLineBreak();
                    else void send();
                  }
                }}
              />
              <div className="agents-chat__bar">
                <input
                  ref={fileRef}
                  className="agents-chat__file"
                  type="file"
                  multiple
                  accept=".png,.jpg,.jpeg,.webp,.gif,.bmp,.pdf,.txt,.md,.json,.csv,.yaml,.yml,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    void addFiles(files);
                  }}
                />
                <div className="agents-chat__plus-wrap" ref={plusWrapRef}>
                  <button
                    type="button"
                    className="agents-chat__plus"
                    title="更多操作"
                    aria-haspopup="menu"
                    aria-expanded={plusOpen}
                    onClick={() => {
                      setModelOpen(false);
                      setPlusOpen((v) => !v);
                    }}
                  >
                    <Plus size={15} />
                  </button>
                  {plusOpen ? (
                    <div className="agents-chat__plus-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          fileRef.current?.click();
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Paperclip size={13} /></span>
                        <span className="agents-chat__plus-name">文件</span>
                        <span className="agents-chat__plus-desc">添加图片或文档到本条消息</span>
                      </button>
                      <button type="button" role="menuitem" className="agents-chat__plus-item" onClick={startSkillMention}>
                        <span className="agents-chat__plus-icon"><Wrench size={13} /></span>
                        <span className="agents-chat__plus-name">技能</span>
                        <span className="agents-chat__plus-desc">插入已挂载的技能</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setMenuView("root");
                          setModelOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Bot size={13} /></span>
                        <span className="agents-chat__plus-name">模型</span>
                        <span className="agents-chat__plus-desc">选择本会话使用的模型</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setMenuView("effort");
                          setModelOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Brain size={13} /></span>
                        <span className="agents-chat__plus-name">推理等级</span>
                        <span className="agents-chat__plus-desc">设置模型的思考深度</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          selectChatMode(chatMode === "auto" ? "manual" : "auto");
                        }}
                      >
                        <span className="agents-chat__plus-icon"><ShieldCheck size={13} /></span>
                        <span className="agents-chat__plus-name">权限</span>
                        <span className="agents-chat__plus-desc">
                          切换手动审批与自动执行（当前：{currentChatMode.label}）
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        disabled={!input.trim() || sending}
                        onClick={() => {
                          setPlusOpen(false);
                          setTaskOptimizeOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Sparkles size={13} /></span>
                        <span className="agents-chat__plus-name">AI 优化</span>
                        <span className="agents-chat__plus-desc">优化当前提示词</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setHistoryOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><History size={13} /></span>
                        <span className="agents-chat__plus-name">历史对话</span>
                        <span className="agents-chat__plus-desc">查看并恢复历史会话</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setUsageOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Activity size={13} /></span>
                        <span className="agents-chat__plus-name">用量</span>
                        <span className="agents-chat__plus-desc">查看 Token 消耗统计</span>
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="agents-chat__mode-wrap" ref={modeWrapRef}>
                  <button
                    type="button"
                    className={"agents-chat__mode" + (chatMode === "auto" ? " is-warn" : " is-manual")}
                    title={chatMode === "auto"
                      ? "当前：自动执行，点击切换为「手动审批」"
                      : "当前：手动审批，点击切换为「自动执行」"}
                    onClick={() => selectChatMode(chatMode === "auto" ? "manual" : "auto")}
                  >
                    <CurrentModeIcon size={12} />
                    <span className="agents-chat__mode-label">{currentChatMode.label}</span>
                  </button>
                  {modeConfirmOpen ? (
                    <div className="agents-chat__mode-confirm" role="alertdialog" aria-label="确认切换为自动执行">
                      <p>切换为「自动执行」后，已启用工具校验通过即直接运行，危险操作不再逐次确认。</p>
                      <div className="agents-chat__mode-confirm__actions">
                        <button
                          type="button"
                          className="agents-chat__mode-confirm__cancel"
                          onClick={() => setModeConfirmOpen(false)}
                        >
                          取消
                        </button>
                        <button type="button" className="agents-chat__mode-confirm__ok" onClick={confirmAutoMode}>
                          确认切换
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="agents-chat__bar-spacer" />
                <button
                  type="button"
                  className="agents-chat__optimize"
                  title="用 AI 优化这条提示词"
                  disabled={!input.trim() || sending}
                  onClick={() => setTaskOptimizeOpen(true)}
                >
                  <Sparkles size={12} />
                  <span>AI 优化</span>
                </button>
                <button
                  type="button"
                  className="agents-chat__icon-btn"
                  onClick={() => fileRef.current?.click()}
                  disabled={sending || uploading}
                  title="添加附件"
                >
                  {uploading ? <Loader2 size={14} className="spin" /> : <Paperclip size={15} />}
                </button>
                <div className="agents-chat__model-wrap" ref={modelWrapRef}>
                  <button
                    type="button"
                    className="agents-chat__model-chip"
                    title={chatModel
                      ? `本 Agent 已切换模型：${chatModelLabel}${chatEffort ? `（思考 ${chatEffortLabel}）` : ""}`
                      : `使用全局默认模型${modelDisplay ? `（${modelDisplay || model}）` : ""}，点击切换模型与思考等级`}
                    onClick={() => {
                      setMenuView("root");
                      setModelOpen((v) => !v);
                    }}
                    aria-haspopup="menu"
                    aria-expanded={modelOpen}
                  >
                    <Bot size={12} />
                    <span className="agents-chat__model-name">{chatModelLabel}</span>
                    {chatEffort ? <span className="agents-chat__badge">{chatEffortLabel}</span> : null}
                    <ChevronDown size={11} className={"agents-chat__model-caret" + (modelOpen ? " is-open" : "")} />
                  </button>
              {modelOpen ? (
                <div className="agents-chat-mode-menu agents-chat__model-menu" ref={modelMenuRef} role="menu">
                  {menuView === "root" ? (
                    <>
                      <button
                        type="button"
                        className="agents-chat__picker-row"
                        onClick={() => setMenuView("model")}
                      >
                        <span className="agents-chat__picker-label">模型</span>
                        <span className="agents-chat__picker-value">{chatModelLabel}</span>
                        <ChevronRight size={12} className="agents-chat__picker-caret" />
                      </button>
                      <button
                        type="button"
                        className="agents-chat__picker-row"
                        onClick={() => setMenuView("effort")}
                      >
                        <span className="agents-chat__picker-label">推理等级</span>
                        <span className="agents-chat__picker-value">{chatEffortLabel}</span>
                        <ChevronRight size={12} className="agents-chat__picker-caret" />
                      </button>
                    </>
                  ) : null}
                  {menuView === "model" ? (
                    <>
                      <button
                        type="button"
                        className="agents-chat__menu-back"
                        onClick={() => setMenuView("root")}
                      >
                        <ChevronLeft size={12} /> 模型
                      </button>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={!chatModel}
                        className={"agents-chat__model-item" + (!chatModel ? " is-active" : "")}
                        onClick={() => pickChatModel("")}
                      >
                        <span className="agents-chat__model-item__text">
                          <strong>全局默认</strong>
                          <span>使用当前激活的全局模型{modelDisplay ? `（${modelDisplay || model}）` : ""}</span>
                        </span>
                        {!chatModel ? <Check size={14} /> : null}
                      </button>
                      {chatModels.map((entry) => (
                        <button
                          key={entry.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={chatModel === entry.id}
                          className={"agents-chat__model-item"
                            + (chatModel === entry.id ? " is-active" : "")
                            + (entry.enabled === false ? " is-disabled" : "")}
                          onClick={() => pickChatModel(entry.id)}
                        >
                          <span className="agents-chat__model-item__text">
                            <strong>{modelMenuLabel(entry)}</strong>
                            <span>{entry.model || entry.name}{entry.enabled === false ? " · 已停用" : ""}</span>
                          </span>
                          {chatModel === entry.id ? <Check size={14} /> : null}
                        </button>
                      ))}
                      {chatModels.length === 0 ? (
                        <div className="agents-chat-mode-menu__empty">
                          暂无模型条目，可在「设置 · 模型管理」中添加
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  {menuView === "effort" ? (
                    <>
                      <button
                        type="button"
                        className="agents-chat__menu-back"
                        onClick={() => setMenuView("root")}
                      >
                        <ChevronLeft size={12} /> 推理等级
                      </button>
                      <div className="agents-chat__effort-grid">
                        {chatEffortOptions.map((option) => {
                          const active = (chatEffort || "none") === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              role="menuitemradio"
                              aria-checked={active}
                              className={"agents-chat__effort-item" + (active ? " is-active" : "")}
                              onClick={() => pickChatEffort(option.value)}
                            >
                              <span>{option.value === "none" ? "默认" : option.label}</span>
                              {active ? <Check size={12} /> : null}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
                </div>
                <button
                  className={"agents-chat__send" + (sending && stopping ? " is-stopping" : "")}
                  onClick={() => (sending ? void stopRun() : void send())}
                  disabled={sending ? stopping : (uploading || !input.trim())}
                  title={sending ? (stopping ? "正在停止…" : "停止") : "发送"}
                >
                  {sending
                    ? (stopping
                      ? <Loader2 size={14} className="spin" />
                      : <Square size={14} fill="currentColor" />)
                    : <ArrowUp size={16} />}
                </button>
              </div>
            </div>
          </div>
        </div>
              </div>
            </div>
          </>
        ) : (
          <>
        {configCollapsed ? null : (
        <div className="agents-detail__config" style={{ width: configWidth }}>
          {debugMode ? (
            <div className="agents-debug-banner">
              正在调试工作流「{debugWorkflowName || "未命名工作流"}」的 Agent 节点，使用独立调试会话；消息不会写入主会话。
              <Link className="agents-debug-banner__link" to={`/workflows/${encodeURIComponent(debugWorkflow)}`}>
                <WorkflowIcon size={12} /> 返回工作流
              </Link>
            </div>
          ) : null}

          <section className="wf-ai-section">
            <div className="agents-config-head">
              <div className="wf-ai-section__head">基本信息</div>
              <button
                type="button"
                className="agents-config-collapse"
                title="收起配置栏"
                onClick={() => setConfigCollapsed(true)}
              >
                <ChevronLeft size={13} />
              </button>
            </div>
            <div className="wf-ai-rows">
              <label className="wf-field">
                <span className="wf-field__label">名称</span>
                <input
                  className="wf-input"
                  value={doc.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  placeholder="Agent 名称"
                />
              </label>
              <label className="wf-field">
                <span className="wf-field__label">描述</span>
                <div className="agents-prompt-field">
                  <textarea
                    className="wf-input agents-textarea"
                    rows={2}
                    value={doc.description}
                    onChange={(e) => patch({ description: e.target.value })}
                    placeholder="一句话说明这个 Agent 的职责"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="agents-prompt-optimize"
                    title={doc.description.trim()
                      ? "用 AI 优化描述"
                      : "用 AI 生成描述"}
                    onClick={() => setDescOptimizeOpen(true)}
                  >
                    <Sparkles size={11} />
                    <span>{doc.description.trim() ? "AI 优化" : "AI 生成"}</span>
                  </button>
                </div>
              </label>
              <label className="wf-field">
                <span className="wf-field__label">系统提示词</span>
                <div className="agents-prompt-field">
                  <textarea
                    className="wf-input agents-textarea"
                    rows={5}
                    value={doc.system_prompt}
                    onChange={(e) => patch({ system_prompt: e.target.value })}
                    placeholder="定义 Agent 的角色、能力与输出要求"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="agents-prompt-optimize"
                    title={doc.system_prompt.trim()
                      ? "用 AI 优化系统提示词"
                      : "用 AI 生成系统提示词"}
                    onClick={() => setPromptOptimizeOpen(true)}
                  >
                    <Sparkles size={11} />
                    <span>{doc.system_prompt.trim() ? "AI 优化" : "AI 生成"}</span>
                  </button>
                </div>
              </label>
              <div className="agents-params">
                <label className="wf-field">
                  <span className="wf-field__label">温度</span>
                  <input
                    className="wf-input"
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    value={doc.temperature}
                    onChange={(e) => patch({ temperature: Number(e.target.value) })}
                  />
                </label>
                <label className="wf-field">
                  <span className="wf-field__label">最大步数</span>
                  <input
                    className="wf-input"
                    type="number"
                    min={1}
                    value={doc.max_steps}
                    onChange={(e) => patch({ max_steps: Math.max(1, Number(e.target.value) || 1) })}
                  />
                </label>
                <label className="wf-field">
                  <span className="wf-field__label">超时（秒）</span>
                  <input
                    className="wf-input"
                    type="number"
                    min={1}
                    value={doc.timeout}
                    onChange={(e) => patch({ timeout: Math.max(1, Number(e.target.value) || 1) })}
                  />
                </label>
              </div>
              <label className="wf-field">
                <span className="wf-field__label">记忆自动沉淀</span>
                <label className="agents-automem" title="每轮对话结束后，用模型自动把值得记住的信息（偏好、背景、决定、待办）并入该 Agent 专属记忆；无需 Agent 主动调用工具">
                  <input
                    type="checkbox"
                    checked={doc.auto_memory}
                    onChange={(e) => patch({ auto_memory: e.target.checked })}
                  />
                  <span>对话结束后自动沉淀重要信息到专属记忆</span>
                </label>
              </label>
              <label className="wf-field">
                <span className="wf-field__label">工作区</span>
                <div className="agents-workspace">
                  <input
                    className="wf-input"
                    value={doc.workspace}
                    onChange={(e) => patch({ workspace: e.target.value })}
                    placeholder="留空则使用 data/workspaces/agents/<AgentID>"
                  />
                  <button type="button" className="wf-btn" onClick={() => void pickWorkspace()}>
                    <FolderOpen size={13} /> 选择
                  </button>
                </div>
              </label>
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-ai-section__head">工具白名单 · 已选 {doc.tools.length}</div>
            <div className="wf-field__hint">
              默认「手动审批」：命令、写文件与浏览器写操作需确认，读取/查询直接执行；切换为「自动执行」后全部直接运行。
            </div>
            <div className="wf-agent-tools">
              <div className="wf-agent-tools__group">
                <div className="wf-agent-tools__title">内置工具</div>
                {BUILTIN_TOOLS.map((tool) => {
                  const token = `builtin:${tool.name}`;
                  return (
                    <label className="wf-agent-tool" key={token} title={tool.desc}>
                      <input
                        type="checkbox"
                        checked={selectedTools.has(token)}
                        onChange={(e) => toggleTool(token, e.target.checked)}
                      />
                      <span className="wf-agent-tool__name">{tool.label}</span>
                      <span className="wf-agent-tool__desc">{tool.desc}</span>
                    </label>
                  );
                })}
              </div>
              <div className="wf-agent-tools__group">
                <div className="wf-agent-tools__title">浏览器工具</div>
                {BROWSER_TOOLS.map((tool) => {
                  const token = `browser:${tool.name}`;
                  return (
                    <label className="wf-agent-tool" key={token} title={tool.desc}>
                      <input
                        type="checkbox"
                        checked={selectedTools.has(token)}
                        onChange={(e) => toggleTool(token, e.target.checked)}
                      />
                      <span className="wf-agent-tool__name">{tool.label}</span>
                      <span className="wf-agent-tool__desc">{tool.desc}</span>
                    </label>
                  );
                })}
              </div>
              {/* 插件工具：选择已安装插件的工具，可覆盖参数（档案 tool_params，优先于插件库默认参数） */}
              <div className="wf-agent-tools__group">
                <div className="wf-agent-tools__head">
                  <div className="wf-agent-tools__title">插件工具</div>
                  <div className="wf-agent-tools__headactions">
                    <AgentPluginToolPicker
                      plugins={plugins}
                      selected={selectedTools}
                      loading={pluginsLoading}
                      onToggle={toggleTool}
                    />
                    <button
                      type="button"
                      className="wf-btn wf-btn--sm"
                      title="管理插件库（导入 / 删除 / 配置默认参数）"
                      onClick={() => openSettingsModal({ tab: "plugins" })}
                    >
                      <Settings size={13} /> 管理
                    </button>
                  </div>
                </div>
                {pluginRows.length === 0 ? (
                  <div className="wf-agent-tools__empty">
                    {pluginsLoading ? "正在读取插件…"
                      : plugins.length === 0 ? "暂无插件，点击「管理」导入插件"
                        : "尚未添加插件工具"}
                  </div>
                ) : pluginRows.map(({ token, pluginId, toolName, plugin, tool }) => {
                  const missing = pluginsLoaded && (!plugin || !tool);
                  const fields = tool?.inputs ?? [];
                  const hasParams = !missing && fields.length > 0;
                  const defaults = savedDefaultsOf(plugin, tool);
                  const overrides = (doc.tool_params ?? {})[token] ?? {};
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
                                  <select className="wf-input wf-input--sm" value={String(raw ?? "")}
                                    onChange={(e) => setToolParam(token, field.name, e.target.value)}>
                                    <option value="">未设置</option>
                                    {(field.options as unknown[]).map((o) => (
                                      <option key={String(o)} value={String(o)}>{String(o)}</option>
                                    ))}
                                  </select>
                                );
                              } else {
                                control = (
                                  <input
                                    className="wf-input wf-input--sm"
                                    value={raw == null ? "" : String(raw)}
                                    placeholder={field.description || `请输入 ${field.label || field.name}`}
                                    onChange={(e) => setToolParam(token, field.name, e.target.value)}
                                  />
                                );
                              }
                              return (
                                <div className="wf-varrow" key={field.name}>
                                  <div className="wf-plugin-fieldname"
                                    title={[field.name, field.description].filter(Boolean).join(" · ")}>
                                    <span>{field.label || field.name}</span>
                                    {field.required ? <span className="wf-req">必填</span> : null}
                                  </div>
                                  <span className="wf-plugin-type" title={field.type || "string"}>
                                    {field.type || "string"}
                                  </span>
                                  {control}
                                </div>
                              );
                            })}
                          </div>
                          <div className="wf-agent-tool__paramactions">
                            <span>仅当前 Agent 生效（优先于插件库默认参数）</span>
                            <button
                              type="button"
                              className="wf-btn wf-btn--sm"
                              onClick={() => resetToolParams(token)}
                            >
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

          {/* MCP 服务：勾选服务 = 启用其全部工具，再按需取消单个工具 */}
          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">MCP 服务 · 已选 {mcpTokens.length} 个工具</div>
              <div className="wf-agent-tools__headactions">
                <AgentMcpPicker
                  servers={mcpServers}
                  selected={selectedMcpServerIds}
                  loading={mcpServersLoading}
                  toolsLoading={mcpToolsLoading}
                  onToggle={(server, checked) => void toggleMcpServer(server, checked)}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理 MCP 服务（新增 / 编辑 / 删除）"
                  onClick={() => openSettingsModal({ tab: "mcps" })}
                >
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
              ) : mcpTokens.length === 0 ? (
                <div className="wf-agent-tools__empty">尚未添加 MCP 服务</div>
              ) : [...selectedMcpServerIds].map((sid) => {
                  const server = mcpServers.find((s) => s.id === sid);
                  const list = mcpTools[sid];
                  const err = mcpToolErrors[sid];
                  const toolsOfServer = mcpTokens.filter((t) => t.split(":")[1] === sid);
                  const open = Boolean(mcpOpen[sid]);
                  return (
                    <div className="wf-agent-tools__plugin" key={sid}>
                      <div className="wf-agent-tools__plugin-name" title={server?.description || server?.name || sid}>
                        <button
                          type="button"
                          className="wf-agent-tools__toggle"
                          aria-expanded={open}
                          title={open ? "收起工具列表" : "展开工具列表"}
                          onClick={() => setMcpOpen((cur) => ({ ...cur, [sid]: !open }))}
                        >
                          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </button>
                        <span className="wf-agent-tools__plugin-title">
                          {server ? server.name : `服务已失效（${sid}）`}
                        </span>
                        {server ? <span className="wf-agent-tools__transport">{server.transport}</span> : null}
                        <button
                          type="button"
                          className="wf-agent-tools__load"
                          disabled={!server}
                          onClick={() => void loadMcpTools(sid, Boolean(list))}
                        >
                          {!server ? "服务已删除" : mcpToolsLoading[sid] ? "连接中…" : list ? "刷新工具" : "加载工具"}
                        </button>
                        <button
                          type="button"
                          className="wf-agent-tool__del"
                          title="移除该服务的全部工具"
                          onClick={() => removeMcpServerTokens(sid)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                      {open ? (
                        <>
                          {err ? <div className="wf-agent-tools__empty">{err}</div> : null}
                          {list && list.length === 0 && !err ? (
                            <div className="wf-agent-tools__empty">该服务没有可用工具</div>
                          ) : null}
                          {(list ?? []).map((t) => {
                            const value = `mcp:${sid}:${t.name}`;
                            return (
                              <label className="wf-agent-tool" key={value} title={t.description || t.name}>
                                <input
                                  type="checkbox"
                                  checked={selectedTools.has(value)}
                                  onChange={(e) => toggleTool(value, e.target.checked)}
                                />
                                <span className="wf-agent-tool__name">{t.name}</span>
                                <span className="wf-agent-tool__desc">{t.description || ""}</span>
                              </label>
                            );
                          })}
                          {/* 工具列表未加载时的已选 token 也可见（按名称展示） */}
                          {(!list || list.length === 0) && toolsOfServer.length > 0 ? toolsOfServer.map((value) => (
                            <label className="wf-agent-tool" key={value} title={value}>
                              <input
                                type="checkbox"
                                checked
                                onChange={() => {}}
                              />
                              <span className="wf-agent-tool__name">{value.split(":")[2]}</span>
                              <span className="wf-agent-tool__desc">工具列表未加载，可点击上方「加载工具」</span>
                            </label>
                          )) : null}
                        </>
                      ) : null}
                    </div>
                  );
                })}
            </div>
          </section>

          {/* 子 Agent：主 Agent 通过工具委派任务，结果只回传摘要 */}
          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">子 Agent · 已选 {selectedSubagentIds.size}</div>
              <div className="wf-agent-tools__headactions">
                <AgentSubagentPicker
                  subagents={subagents}
                  selected={selectedSubagentIds}
                  loading={subagentsLoading}
                  onToggle={(id, checked) => toggleTool(`subagent:${id}`, checked)}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理子 Agent（新增 / 编辑 / 删除）"
                  onClick={() => openSettingsModal({ tab: "subagents" })}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              在「管理」中维护子 Agent 后选择启用；Agent 通过工具把任务委派给子 Agent，结果只回传摘要。子 Agent 默认继承主 Agent 的工具（不包含其他子 Agent）。
            </div>
            <div className="wf-agent-tools">
              {selectedSubagentIds.size === 0 ? (
                <div className="wf-agent-tools__empty">尚未添加子 Agent</div>
              ) : [...selectedSubagentIds].map((id) => {
                  const config = subagents.find((s) => s.id === id);
                  const missing = subagentsLoaded && !config;
                  return (
                    <div
                      key={id}
                      className={"wf-agent-tool wf-agent-tool--selected wf-agent-tool--entry" + (missing ? " is-missing" : "")}
                      title={id}
                    >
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
                        onClick={() => toggleTool(`subagent:${id}`, false)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">Skill · 已挂载 {doc.skills.length}</div>
              <div className="wf-agent-tools__headactions">
                <AgentSkillPicker
                  skills={skills}
                  selected={selectedSkills}
                  loading={skillsLoading}
                  onToggle={toggleSkill}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理 Skill 库（新增/编辑/删除）"
                  onClick={() => setSkillMgrOpen(true)}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              选中的技能会注入系统提示词概要，Agent 通过 skill_load 按需读取正文。
            </div>
            <div className="wf-agent-tools">
              {doc.skills.length === 0 ? (
                <div className="wf-agent-tools__empty">尚未挂载 Skill</div>
              ) : doc.skills.map((sid) => {
                  const meta = skills.find((s) => s.id === sid);
                  const missing = !meta;
                  return (
                    <div
                      key={sid}
                      className={"wf-agent-tool wf-agent-tool--selected wf-agent-tool--entry" + (missing ? " is-missing" : "")}
                      title={sid}
                    >
                      <span className="wf-agent-tool__name">
                        {meta ? meta.name : `Skill 已失效（${sid}）`}
                      </span>
                      <span className="wf-agent-tool__desc">
                        {missing ? "请从 Skill 库重新挂载" : (meta.description || meta.category || sid)}
                      </span>
                      <button
                        type="button"
                        className="wf-agent-tool__del"
                        title="移除"
                        onClick={() => toggleSkill(sid, false)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">
                知识库 · 已挂载 {doc.knowledge_bases.length}
              </div>
              <div className="wf-agent-tools__headactions">
                <AgentKnowledgePicker
                  bases={kbBases}
                  selected={selectedKnowledge}
                  loading={kbLoading}
                  onToggle={toggleKnowledge}
                />
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理知识库（新增/编辑/删除）"
                  onClick={() => setKbMgrOpen(true)}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              选中的知识库会自动暴露 knowledge_search 工具，只检索已勾选的资料。
              {doc.knowledge.length > 0 ? `另有 ${doc.knowledge.length} 个旧版本地知识源路径（不参与检索，可在后端档案中清理）。` : ""}
            </div>
            <div className="wf-agent-tools">
              {doc.knowledge_bases.length === 0 ? (
                <div className="wf-agent-tools__empty">尚未挂载知识库</div>
              ) : doc.knowledge_bases.map((bid) => {
                  const base = kbBases.find((k) => k.id === bid);
                  const missing = !base;
                  return (
                    <div
                      key={bid}
                      className={"wf-agent-tool wf-agent-tool--selected wf-agent-tool--entry" + (missing ? " is-missing" : "")}
                      title={bid}
                    >
                      <span className="wf-agent-tool__name">
                        {base ? base.name : `知识库已失效（${bid}）`}
                      </span>
                      <span className="wf-agent-tool__desc">
                        {missing ? "请到「管理」中重新创建或移除" : base.path}
                      </span>
                      <button
                        type="button"
                        className="wf-agent-tool__del"
                        title="移除"
                        onClick={() => toggleKnowledge(bid, false)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
            </div>
          </section>

          {/* 浏览器 Profile：单选（默认 shared），管理走 ProfileManager 弹窗 */}
          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">浏览器 Profile · 已选 1</div>
              <div className="wf-agent-tools__headactions">
                <button
                  type="button"
                  className="wf-btn wf-btn--sm"
                  title="管理浏览器 Profile（新增 / 改名 / 删除）"
                  onClick={() => setProfileMgrOpen(true)}
                >
                  <Settings size={13} /> 管理
                </button>
              </div>
            </div>
            <div className="wf-field__hint">
              每个 Profile 有独立的 cookie / 登录态，用于多账号场景；留空（共享）时所有 Agent 使用同一登录态。管理 Profile 请点「管理」。
            </div>
            <div className="wf-agent-tools">
              {/* 共享 profile（默认）选项：id = "" */}
              <label className="wf-agent-tool" key="__shared__">
                <input
                  type="radio"
                  name="browser-profile"
                  checked={browserProfile === ""}
                  onChange={() => { setBrowserProfile(""); patch({ browser_profile_id: "" }); }}
                />
                <span className="wf-agent-tool__name">共享 profile（默认）</span>
                <span className="wf-agent-tool__desc">所有 Agent 共用登录态</span>
              </label>
              {profiles.filter((p) => !p.is_shared).map((p) => (
                <label className="wf-agent-tool" key={p.id}>
                  <input
                    type="radio"
                    name="browser-profile"
                    checked={browserProfile === p.id}
                    onChange={() => { setBrowserProfile(p.id); patch({ browser_profile_id: p.id }); }}
                  />
                  <span className="wf-agent-tool__name">{p.name}</span>
                  <span className="wf-agent-tool__desc">
                    {p.user_agent.trim() !== "" ? "UA 已自定义" : ""}
                  </span>
                </label>
              ))}
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-ai-section__head">关联工作流 · {references.length} 个节点</div>
            {references.length === 0 ? (
              <div className="wf-agent-tools__empty">尚未被工作流 Agent 节点引用</div>
            ) : (
              <div className="agents-refs">
                {references.map((ref) => (
                  <Link
                    className="agents-ref"
                    key={`${ref.workflow_id}-${ref.node_id}`}
                    to={`/workflows/${encodeURIComponent(ref.workflow_id)}`}
                    title="打开工作流"
                  >
                    <WorkflowIcon size={12} />
                    <span className="agents-ref__name">{ref.workflow_name}</span>
                    <span className="agents-ref__node">{ref.node_id}</span>
                  </Link>
                ))}
              </div>
            )}
          </section>
        </div>
        )}

        {/* 可拖拽分隔条：双击复位到 430px；折叠时与左栏一起隐藏 */}
        {configCollapsed ? null : (
        <div
          className="agents-detail__divider"
          role="separator"
          aria-orientation="vertical"
          title="拖拽调整左右宽度，双击复位"
          onPointerDown={onDividerDown}
          onPointerMove={onDividerMove}
          onPointerUp={onDividerUp}
          onPointerCancel={onDividerUp}
          onDoubleClick={() => setConfigWidth(430)}
        >
          <span className="agents-detail__divider-grip" />
        </div>
        )}

        <div className="agents-detail__chat">
          <div className="agents-chat__head">
            {configCollapsed ? (
              <button
                type="button"
                className="agents-config-collapse"
                title="展开配置栏"
                onClick={() => setConfigCollapsed(false)}
              >
                <ChevronRight size={13} />
              </button>
            ) : null}
            <span
              className="agents-chat__title"
              title={sessionTitle || undefined}
            >
              <Sparkles size={14} />
              <span className="agents-chat__title-text">
                {sessionTitle || (debugMode ? "节点调试对话" : "对话")}
              </span>
            </span>
            <div className="agents-chat__actions">
              <div className="agents-chat__history">
                <button
                  className="wf-btn wf-btn--sm"
                  data-agent-history-toggle
                  onClick={() => {
                    // 原生浏览器控件可能盖住 HTML 浮层，打开前先隐藏
                    if (!historyOpen) {
                      void sendCommand("browser.hide", {}).catch(() => {});
                    }
                    setHistoryOpen((cur) => !cur);
                  }}
                >
                  <History size={12} /> 历史对话
                </button>
                {historyOpen ? (
                  <AgentHistoryPopover
                    agentId={id}
                    currentSessionId={sessionId}
                    onSelect={(next) => {
                      setSessionId(next);
                      setChatError("");
                    }}
                    onRenamed={(sid, title) => {
                      if (sid === sessionId) setSessionTitle(title);
                    }}
                    onClose={closeHistory}
                  />
                ) : null}
              </div>
              <div className="agents-chat__history">
                <button
                  className="wf-btn wf-btn--sm"
                  data-agent-usage-toggle
                  onClick={() => setUsageOpen((cur) => !cur)}
                >
                  <Activity size={12} /> 用量
                </button>
                {usageOpen ? (
                  <AgentUsagePopover agentId={id} onClose={closeUsage} />
                ) : null}
              </div>
              <button
                className="wf-btn wf-btn--sm"
                onClick={() => void resetChat()}
                disabled={sending || messages.length === 0}
              >
                <Trash2 size={12} /> 新对话
              </button>
              <button
                type="button"
                className={"wf-btn wf-btn--sm agents-float-toggle" + (floatMode ? " is-active" : "")}
                onClick={toggleFloatMode}
                title="悬浮在工作区上方（工作区全铺）"
                aria-pressed={floatMode}
              >
                <Layers size={12} />
              </button>
              <button
                className={"wf-btn wf-btn--sm agent-sidebar-toggle" + (sidebarOpen ? " is-active" : "")}
                onClick={() => setSidebarOpen((cur) => !cur)}
                title="侧边栏"
                aria-pressed={sidebarOpen}
                disabled={floatMode}
              >
                <PanelRight size={12} />
              </button>
            </div>
          </div>

          <div className="agents-chat__viewport">
          {outlineItems.length > 1 ? (
            <div
              className={"agents-chat__outline" + (outlineOpen ? " is-open" : "")}
              onMouseEnter={openOutline}
              onMouseLeave={scheduleCloseOutline}
            >
              <div className="agents-chat__outline-rail">
                {outlineItems.map((it) => (
                  <button
                    key={it.id}
                    type="button"
                    className={"agents-chat__outline-dot" + (it.id === activeMsgId ? " is-active" : "")}
                    title={`第 ${it.index} 轮提问`}
                    aria-label={`跳到第 ${it.index} 轮提问`}
                    onClick={() => jumpToMessage(it.id)}
                  />
                ))}
              </div>
              {outlineOpen ? (
                <div className="agents-chat__outline-panel" role="navigation" aria-label="对话目录">
                  {outlineItems.map((it) => (
                    <button
                      key={it.id}
                      type="button"
                      className={"agents-chat__outline-item" + (it.id === activeMsgId ? " is-active" : "")}
                      onClick={() => jumpToMessage(it.id)}
                    >
                      <span className="agents-chat__outline-num">{it.index}</span>
                      <span className="agents-chat__outline-text">{it.text}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="agents-chat__body" ref={listRef}
            onScroll={(e) => { onListScroll(e); setLinkMenu(null); }}
            onClick={handleChatBodyClick} onContextMenu={handleChatBodyContext}>
            {wfCard ? (
              <div className={"agents-chat__wf-live" + (wfCard.done ? " is-done" : "")}>
                <div className="agents-chat__wf-live-head">
                  <span className="agents-chat__wf-live-title">
                    {wfCard.done ? "工作流驱动的 Agent 运行已结束" : "工作流正在驱动此 Agent"}
                  </span>
                  <button
                    className="agents-chat__wf-live-x"
                    onClick={() => setWfDismissed(wfCard.requestId)}
                    aria-label="关闭"
                  >×</button>
                </div>
                <div className="agents-chat__wf-live-status">
                  {wfCard.error || wfCard.status || "…"}
                </div>
                {wfCard.tools.length ? (
                  <ul className="agents-chat__wf-live-tools">
                    {wfCard.tools.map((t, i) => (
                      <li
                        key={i}
                        className={`agents-chat__wf-live-tool agents-chat__wf-live-tool--${t.status}`}
                      >{t.name}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {messages.length === 0 ? (
              <div className="agents-chat__welcome">
                <div className="agents-chat__hello">
                  <Sparkles size={18} />
                  <span>{debugMode ? "正在调试 Agent 节点" : `你好，我是 ${doc.name || "Agent"}`}</span>
                </div>
                <p>
                  {debugMode
                    ? "当前对话使用独立调试会话，消息会带上工作流与节点上下文，不会污染主会话。"
                    : "配置会保存到 Agent 定义库，主会话跨页面保留；工作流 Agent 节点绑定后运行时复用同一套配置。"}
                </p>
              </div>
            ) : (
              messages.map((msg) => (
                <div
                  className={`agents-chat__msg agents-chat__msg--${msg.role}`}
                  key={msg.id}
                  data-mid={msg.id}
                  data-role={msg.role}
                >
                  {msg.role === "assistant" && msg.isHistorySummary ? (
                    <HistorySummaryBlock text={msg.content} />
                  ) : msg.role === "assistant" ? (
                    <>
                      <span className="agents-chat__avatar"><Sparkles size={12} /></span>
                      <AssistantMessageContent
                        msg={msg}
                        onToggle={toggleTimelineItem}
                      />
                    </>
                  ) : (
                    <div className="agents-chat__content">
                      <div className="agents-chat__bubble">
                        <Markdown skillChips className="chat-md">{msg.content}</Markdown>
                        {msg.attachPaths?.length || msg.attachmentNames?.length ? (
                          <span className="agents-chat__attach">
                            {msg.attachPaths && msg.attachPaths.length ? (
                              msg.attachPaths.map((p, i) =>
                                IMAGE_EXT_SET.has(p.split(".").pop()?.toLowerCase() ?? "") ? (
                                  <img
                                    key={`att-${i}`}
                                    className="agents-chat__attach-img"
                                    src={localAgentFileUrl(p)}
                                    alt=""
                                    title="点击放大"
                                    onClick={() => setPreviewImg(localAgentFileUrl(p))}
                                  />
                                ) : (
                                  <span key={`att-${i}`} className="agents-chat__attach-file">
                                    {p.split(/[\\/]/).pop()}
                                  </span>
                                ),
                              )
                            ) : (
                              msg.attachmentNames?.join("、")
                            )}
                          </span>
                        ) : null}
                      </div>
                      <MessageMeta
                        role="user"
                        sentAt={msg.sentAt}
                        copyText={msg.content}
                      />
                    </div>
                  )}
                </div>
              ))
            )}
            {sending && !messages.some((m) => m.streaming) ? (
              <div className="agents-chat__msg agents-chat__msg--assistant">
                <span className="agents-chat__avatar"><Sparkles size={12} /></span>
                <div className="agents-chat__bubble agents-chat__bubble--thinking">
                  <Loader2 size={13} className="spin" /> 正在调用工具并生成回复…
                </div>
              </div>
            ) : null}
            {chatError && !(wfCard && wfCard.error) ? <div className="agents-chat__error">{chatError}</div> : null}
          </div>
          {!atBottom ? (
            <button
              type="button"
              className="agents-chat__jump"
              title="跳到底部"
              onClick={jumpToBottom}
            >
              <ChevronDown size={15} />
            </button>
          ) : null}
          </div>

          <div className="agents-chat__composer">
            {attachments.length > 0 ? (
              <div className="agents-chat__attachments">
                {attachments.map((a) => (
                  <span className="agents-chat__attachment" key={a.id || `${a.name}-${a.path}`}>
                    <Paperclip size={11} />
                    {IMAGE_EXT_SET.has(a.path.split(".").pop()?.toLowerCase() ?? "") ? (
                      <img
                        className="agents-chat__attach-thumb"
                        src={localAgentFileUrl(a.path)}
                        alt=""
                        title="点击放大"
                        onClick={() => setPreviewImg(localAgentFileUrl(a.path))}
                      />
                    ) : null}
                    <span className="agents-chat__attachment-name" title={a.name}>{a.name}</span>
                    {formatSize(a.size) ? (
                      <span className="agents-chat__attachment-size">{formatSize(a.size)}</span>
                    ) : null}
                    <button
                      type="button"
                      className="agents-chat__attachment-del"
                      title="移除附件"
                      disabled={sending}
                      onClick={() => setAttachments((cur) => cur.filter((x) => x !== a))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            {attachError ? <div className="agents-chat__attach-error">{attachError}</div> : null}
            {approvals.map((item) => (
              <div className={"agents-approval" + (item.status !== "pending" ? ` is-${item.status}` : "")}
                key={item.pending_id}>
                <div className="agents-approval__head">
                  <span className="agents-approval__icon"><ShieldCheck size={15} /></span>
                  <div className="agents-approval__title">
                    <strong>{toolLabel(item.tool)}</strong>
                    <span>Agent 请求执行此操作，是否允许？</span>
                  </div>
                  {item.status === "pending" ? (
                    <span className="agents-approval__wait">等待确认</span>
                  ) : (
                    <span className="agents-approval__result">
                      {item.status === "approved" ? "已允许" : "已拒绝"}
                    </span>
                  )}
                </div>
                <pre className="agents-approval__detail" title={approvalSummary(item.tool, item.args)}>
                  {approvalSummary(item.tool, item.args)}
                </pre>
                {item.status === "pending" ? (
                  <div className="agents-approval__actions">
                    <button
                      type="button"
                      className="agents-approval__btn agents-approval__btn--deny"
                      disabled={Boolean(resolvingApproval)}
                      onClick={() => void resolveApproval(item, false)}
                    >拒绝</button>
                    <button
                      type="button"
                      className="agents-approval__btn agents-approval__btn--allow"
                      disabled={Boolean(resolvingApproval)}
                      onClick={() => void resolveApproval(item, true)}
                    >
                      {resolvingApproval === item.pending_id
                        ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                      允许执行
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
            {pickedFiles.length > 0 ? (
              <div className="agents-chat__ctx">
                {pickedFiles.map((fp) => (
                  <span className="agents-chat__ctx-chip" key={`fl-${fp}`}>
                    <FolderOpen size={11} />
                    <span className="agents-chat__ctx-name" title={fp}>{fp}</span>
                    <button
                      type="button"
                      className="agents-chat__ctx-del"
                      title="移除引用"
                      disabled={sending}
                      onClick={() => setPickedFiles((cur) => cur.filter((x) => x !== fp))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <div className="agents-chat__composer-box">
              {mention ? (
                <div className="agents-chat__menu" ref={menuRef} onMouseDown={(e) => e.stopPropagation()}>
                  <div className="agents-chat__menu-title">
                    {mention.trigger === "/" ? "选择技能" : "选择文件 / 文件夹"}
                  </div>
                  <div className="agents-chat__menu-list">
                    {mention.trigger === "/" ? (
                      filteredSkills.length > 0 ? filteredSkills.map((s, i) => (
                        <button
                          key={s.id}
                          type="button"
                          className={"agents-chat__menu-item" + (i === mentionIndex ? " is-active" : "")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => pickMentionItem("skill", { skillId: s.id, skillName: s.name })}
                        >
                          <Sparkles size={13} />
                          <span className="agents-chat__menu-name">{s.name}</span>
                          {s.description ? <span className="agents-chat__menu-sub">{s.description}</span> : null}
                        </button>
                      )) : (
                        <div className="agents-chat__menu-empty">
                          {skillsLoading ? "加载技能中…"
                            : (doc?.skills.length ?? 0) === 0
                              ? "该 Agent 未挂载 Skill，请到上方 Skill 区添加"
                              : "没有匹配的已挂载技能"}
                        </div>
                      )
                    ) : filteredFiles.length > 0 ? filteredFiles.map((f, i) => (
                      <button
                        key={f.path}
                        type="button"
                        className={"agents-chat__menu-item" + (i === mentionIndex ? " is-active" : "")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pickMentionItem("file", { filePath: f.path })}
                      >
                        {f.type === "dir" ? <Folder size={13} /> : <FileText size={13} />}
                        <span className="agents-chat__menu-name">{f.path}</span>
                        {f.type === "file" && f.size > 0 ? <span className="agents-chat__menu-sub">{formatSize(f.size)}</span> : null}
                      </button>
                    )) : (
                      <div className="agents-chat__menu-empty">
                        {wsLoading ? "加载工作区中…" : wsError ? wsError : "没有匹配的文件 / 文件夹"}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}
              <RichComposer
                ref={inputRef}
                value={input}
                placeholder="给 Agent 发消息…（/ 选技能，@ 选文件，Enter 发送，Shift + Enter 换行）"
                onChange={(text, picked, caret) => {
                  setInput(text);
                  setPickedSkillIds(new Set(picked.map((s) => s.id)));
                  setMention(detectMention(text, caret));
                  setMentionIndex(0);
                }}
                onPasteFiles={onPasteFiles}
                resolveSkill={(name) => {
                  // 优化回填时把标记还原为胶囊；未挂载/已删除的技能保留为纯文本
                  const mounted = new Set(doc?.skills ?? []);
                  const s = skills.find((x) => x.name === name && mounted.has(x.id));
                  return s ? { id: s.id, name: s.name } : null;
                }}
                onKeyDown={(e) => {
                  if (mention) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      const n = mention.trigger === "/" ? filteredSkills.length : filteredFiles.length;
                      setMentionIndex((i) => (n ? (i + 1) % n : 0));
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      const n = mention.trigger === "/" ? filteredSkills.length : filteredFiles.length;
                      setMentionIndex((i) => (n ? (i - 1 + n) % n : 0));
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      closeMention();
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      if (mention.trigger === "/") {
                        const sel = filteredSkills[Math.min(mentionIndex, filteredSkills.length - 1)];
                        if (sel) pickMentionItem("skill", { skillId: sel.id, skillName: sel.name });
                        else void send();
                      } else {
                        const sel = filteredFiles[Math.min(mentionIndex, filteredFiles.length - 1)];
                        if (sel) pickMentionItem("file", { filePath: sel.path });
                        else void send();
                      }
                      return;
                    }
                  }
                  if (e.key === "Enter") {
                    if (e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    if (e.shiftKey) inputRef.current?.insertLineBreak();
                    else void send();
                  }
                }}
              />
              <div className="agents-chat__bar">
                <input
                  ref={fileRef}
                  className="agents-chat__file"
                  type="file"
                  multiple
                  accept=".png,.jpg,.jpeg,.webp,.gif,.bmp,.pdf,.txt,.md,.json,.csv,.yaml,.yml,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    void addFiles(files);
                  }}
                />
                <div className="agents-chat__plus-wrap" ref={plusWrapRef}>
                  <button
                    type="button"
                    className="agents-chat__plus"
                    title="更多操作"
                    aria-haspopup="menu"
                    aria-expanded={plusOpen}
                    onClick={() => {
                      setModelOpen(false);
                      setPlusOpen((v) => !v);
                    }}
                  >
                    <Plus size={15} />
                  </button>
                  {plusOpen ? (
                    <div className="agents-chat__plus-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          fileRef.current?.click();
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Paperclip size={13} /></span>
                        <span className="agents-chat__plus-name">文件</span>
                        <span className="agents-chat__plus-desc">添加图片或文档到本条消息</span>
                      </button>
                      <button type="button" role="menuitem" className="agents-chat__plus-item" onClick={startSkillMention}>
                        <span className="agents-chat__plus-icon"><Wrench size={13} /></span>
                        <span className="agents-chat__plus-name">技能</span>
                        <span className="agents-chat__plus-desc">插入已挂载的技能</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setMenuView("root");
                          setModelOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Bot size={13} /></span>
                        <span className="agents-chat__plus-name">模型</span>
                        <span className="agents-chat__plus-desc">选择本会话使用的模型</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setMenuView("effort");
                          setModelOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Brain size={13} /></span>
                        <span className="agents-chat__plus-name">推理等级</span>
                        <span className="agents-chat__plus-desc">设置模型的思考深度</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          selectChatMode(chatMode === "auto" ? "manual" : "auto");
                        }}
                      >
                        <span className="agents-chat__plus-icon"><ShieldCheck size={13} /></span>
                        <span className="agents-chat__plus-name">权限</span>
                        <span className="agents-chat__plus-desc">
                          切换手动审批与自动执行（当前：{currentChatMode.label}）
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        disabled={!input.trim() || sending}
                        onClick={() => {
                          setPlusOpen(false);
                          setTaskOptimizeOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Sparkles size={13} /></span>
                        <span className="agents-chat__plus-name">AI 优化</span>
                        <span className="agents-chat__plus-desc">优化当前提示词</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setHistoryOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><History size={13} /></span>
                        <span className="agents-chat__plus-name">历史对话</span>
                        <span className="agents-chat__plus-desc">查看并恢复历史会话</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="agents-chat__plus-item"
                        onClick={() => {
                          setPlusOpen(false);
                          setUsageOpen(true);
                        }}
                      >
                        <span className="agents-chat__plus-icon"><Activity size={13} /></span>
                        <span className="agents-chat__plus-name">用量</span>
                        <span className="agents-chat__plus-desc">查看 Token 消耗统计</span>
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="agents-chat__mode-wrap" ref={modeWrapRef}>
                  <button
                    type="button"
                    className={"agents-chat__mode" + (chatMode === "auto" ? " is-warn" : " is-manual")}
                    title={chatMode === "auto"
                      ? "当前：自动执行，点击切换为「手动审批」"
                      : "当前：手动审批，点击切换为「自动执行」"}
                    onClick={() => selectChatMode(chatMode === "auto" ? "manual" : "auto")}
                  >
                    <CurrentModeIcon size={12} />
                    <span className="agents-chat__mode-label">{currentChatMode.label}</span>
                  </button>
                  {modeConfirmOpen ? (
                    <div className="agents-chat__mode-confirm" role="alertdialog" aria-label="确认切换为自动执行">
                      <p>切换为「自动执行」后，已启用工具校验通过即直接运行，危险操作不再逐次确认。</p>
                      <div className="agents-chat__mode-confirm__actions">
                        <button
                          type="button"
                          className="agents-chat__mode-confirm__cancel"
                          onClick={() => setModeConfirmOpen(false)}
                        >
                          取消
                        </button>
                        <button type="button" className="agents-chat__mode-confirm__ok" onClick={confirmAutoMode}>
                          确认切换
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="agents-chat__bar-spacer" />
                <button
                  type="button"
                  className="agents-chat__optimize"
                  title="用 AI 优化这条提示词"
                  disabled={!input.trim() || sending}
                  onClick={() => setTaskOptimizeOpen(true)}
                >
                  <Sparkles size={12} />
                  <span>AI 优化</span>
                </button>
                <button
                  type="button"
                  className="agents-chat__icon-btn"
                  onClick={() => fileRef.current?.click()}
                  disabled={sending || uploading}
                  title="添加附件"
                >
                  {uploading ? <Loader2 size={14} className="spin" /> : <Paperclip size={15} />}
                </button>
                <div className="agents-chat__model-wrap" ref={modelWrapRef}>
                  <button
                    type="button"
                    className="agents-chat__model-chip"
                    title={chatModel
                      ? `本 Agent 已切换模型：${chatModelLabel}${chatEffort ? `（思考 ${chatEffortLabel}）` : ""}`
                      : `使用全局默认模型${modelDisplay ? `（${modelDisplay || model}）` : ""}，点击切换模型与思考等级`}
                    onClick={() => {
                      setMenuView("root");
                      setModelOpen((v) => !v);
                    }}
                    aria-haspopup="menu"
                    aria-expanded={modelOpen}
                  >
                    <Bot size={12} />
                    <span className="agents-chat__model-name">{chatModelLabel}</span>
                    {chatEffort ? <span className="agents-chat__badge">{chatEffortLabel}</span> : null}
                    <ChevronDown size={11} className={"agents-chat__model-caret" + (modelOpen ? " is-open" : "")} />
                  </button>
              {modelOpen ? (
                <div className="agents-chat-mode-menu agents-chat__model-menu" ref={modelMenuRef} role="menu">
                  {menuView === "root" ? (
                    <>
                      <button
                        type="button"
                        className="agents-chat__picker-row"
                        onClick={() => setMenuView("model")}
                      >
                        <span className="agents-chat__picker-label">模型</span>
                        <span className="agents-chat__picker-value">{chatModelLabel}</span>
                        <ChevronRight size={12} className="agents-chat__picker-caret" />
                      </button>
                      <button
                        type="button"
                        className="agents-chat__picker-row"
                        onClick={() => setMenuView("effort")}
                      >
                        <span className="agents-chat__picker-label">推理等级</span>
                        <span className="agents-chat__picker-value">{chatEffortLabel}</span>
                        <ChevronRight size={12} className="agents-chat__picker-caret" />
                      </button>
                    </>
                  ) : null}
                  {menuView === "model" ? (
                    <>
                      <button
                        type="button"
                        className="agents-chat__menu-back"
                        onClick={() => setMenuView("root")}
                      >
                        <ChevronLeft size={12} /> 模型
                      </button>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={!chatModel}
                        className={"agents-chat__model-item" + (!chatModel ? " is-active" : "")}
                        onClick={() => pickChatModel("")}
                      >
                        <span className="agents-chat__model-item__text">
                          <strong>全局默认</strong>
                          <span>使用当前激活的全局模型{modelDisplay ? `（${modelDisplay || model}）` : ""}</span>
                        </span>
                        {!chatModel ? <Check size={14} /> : null}
                      </button>
                      {chatModels.map((entry) => (
                        <button
                          key={entry.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={chatModel === entry.id}
                          className={"agents-chat__model-item"
                            + (chatModel === entry.id ? " is-active" : "")
                            + (entry.enabled === false ? " is-disabled" : "")}
                          onClick={() => pickChatModel(entry.id)}
                        >
                          <span className="agents-chat__model-item__text">
                            <strong>{modelMenuLabel(entry)}</strong>
                            <span>{entry.model || entry.name}{entry.enabled === false ? " · 已停用" : ""}</span>
                          </span>
                          {chatModel === entry.id ? <Check size={14} /> : null}
                        </button>
                      ))}
                      {chatModels.length === 0 ? (
                        <div className="agents-chat-mode-menu__empty">
                          暂无模型条目，可在「设置 · 模型管理」中添加
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  {menuView === "effort" ? (
                    <>
                      <button
                        type="button"
                        className="agents-chat__menu-back"
                        onClick={() => setMenuView("root")}
                      >
                        <ChevronLeft size={12} /> 推理等级
                      </button>
                      <div className="agents-chat__effort-grid">
                        {chatEffortOptions.map((option) => {
                          const active = (chatEffort || "none") === option.value;
                          return (
                            <button
                              key={option.value}
                              type="button"
                              role="menuitemradio"
                              aria-checked={active}
                              className={"agents-chat__effort-item" + (active ? " is-active" : "")}
                              onClick={() => pickChatEffort(option.value)}
                            >
                              <span>{option.value === "none" ? "默认" : option.label}</span>
                              {active ? <Check size={12} /> : null}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
                </div>
                <button
                  className={"agents-chat__send" + (sending && stopping ? " is-stopping" : "")}
                  onClick={() => (sending ? void stopRun() : void send())}
                  disabled={sending ? stopping : (uploading || !input.trim())}
                  title={sending ? (stopping ? "正在停止…" : "停止") : "发送"}
                >
                  {sending
                    ? (stopping
                      ? <Loader2 size={14} className="spin" />
                      : <Square size={14} fill="currentColor" />)
                    : <ArrowUp size={16} />}
                </button>
              </div>
            </div>
          </div>
        </div>

        {sidebarOpen ? (
          <>
            {/* 对话区与右侧侧边栏之间的拖拽分隔条 */}
            <div
              className="agents-detail__divider"
              role="separator"
              aria-orientation="vertical"
              title="拖拽调整对话区与侧边栏宽度，双击复位"
              onPointerDown={onSidebarDividerDown}
              onPointerMove={onSidebarDividerMove}
              onPointerUp={onSidebarDividerUp}
              onPointerCancel={onSidebarDividerUp}
              onDoubleClick={() => setSidebarWidth(380)}
            >
              <span className="agents-detail__divider-grip" />
            </div>
            <AgentSidebar
              width={sidebarWidth}
              agentId={id}
              workspace={doc.workspace}
              suspended={historyOpen || usageOpen || sidebarResizing}
              onClose={() => setSidebarOpen(false)}
            />
          </>
        ) : null}

          </>
        )}
      </div>
    </div>
  );
}
