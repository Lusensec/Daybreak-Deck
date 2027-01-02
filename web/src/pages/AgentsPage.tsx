import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent as ReactClipboardEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode, type UIEvent as ReactUIEvent,
} from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  Activity, ArrowLeft, ArrowUp, Bot, Brain, Check, CheckCircle2, ChevronDown,
  ChevronLeft, ChevronRight, Clock, Code, Copy, ExternalLink, FileText, Folder, FolderOpen,
  Globe, History, Layers, Loader2, MessageCircle, PanelRight, Paperclip, Pencil, Play, Plus, RefreshCw,
  Search, Settings,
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
import { AgentIdeWorkspace } from "../features/agent/AgentIdeWorkspace";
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
import { useAgentStatusAll } from "../store/agentStatus";
import { createPortal } from "react-dom";
import {
  AgentMcpPicker, AgentPluginToolPicker, AgentSubagentPicker,
  KnowledgeManagerModal, SkillLibraryModal,
} from "../features/workflow/managers";
import { useBrowserStore, normalizeUrl } from "../features/browser/store";
import { ProfileManager, type BrowserProfile } from "../features/browser/ProfileManager";
import { useLiveAgentRun } from "../features/agent/liveAgentRun";
import {
  setAgentSessionSnapshot, clearAgentSessionSnapshot,
} from "../features/agent/sessionSnapshot";
import {
  getAgentSessionCache, setAgentSessionCache, clearAgentSessionCache, setAgentSessionCacheTitle,
} from "../features/agent/sessionCache";
import { detachToFloat } from "../features/floating/floatClient";
import { useDetachStore } from "../features/floating/detachStore";
import {
  useLiveRun, type LiveInterrupt, type LiveQuestion, type LiveRunSnapshot, type ToolStatus, type ToolRow, type TimelineItem,
} from "../features/agent/liveRun";
import { Button, EmptyState, PageHeader, SearchInput, Skeleton } from "../ui";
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
  /** 分组归属："" = 未分组，否则为分组 id */
  folder_id: string;
  updated_at: string;
}

/** 分组（方案 B）：彩色方块 + 名称 + 数量角标 */
interface AgentGroup {
  id: string;
  name: string;
  color: string;
  order: number;
  count: number;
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
  /** 分组归属："" = 未分组，否则为分组 id */
  folder_id: string;
  /** 绑定的工作流（画布语境）："" = 未绑定，否则为工作流 id */
  workflow_id: string;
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
  /** 历史消息回看：运行过程明细（思考 / 工具 / 中间文本 / Agent 反问），后端落盘字段名固定 */
  detail?: Array<{
    kind: "thinking" | "tool" | "text" | "question";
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
    /** kind="question"（agent.ask_user）：问题 / 选项 / 用户答案 */
    prompt?: string;
    options?: string[];
    multi?: boolean;
    answer?: string;
    chosen_option?: string;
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
  /** 本轮报错的错误码（后端落盘 / RPC 抛错回填），有值时展示「继续」恢复入口 */
  errorCode?: string;
}

type ChatMode = "manual" | "auto" | "full";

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
  { value: "auto", label: "自动审批", short: "自动", desc: "校验通过后直接运行，Agent 关键处可反问", icon: Zap, warn: true },
  { value: "full", label: "自动执行", short: "执行", desc: "不弹审批、不再提问，任务直接执行到底", icon: Bot, warn: true },
];

/** localStorage 键：首次切换到自动审批的确认标记（确认后不再提示） */
const AUTO_MODE_CONFIRM_KEY = "daybreak.deck.agents.autoModeConfirmed";
/** localStorage 键：首次切换到自动执行（完全自主）的确认标记（确认后不再提示） */
const FULL_MODE_CONFIRM_KEY = "daybreak.deck.agents.fullModeConfirmed";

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
    computer_screenshot: "桌面截图",
    computer_click: "鼠标点击",
    computer_move: "移动鼠标",
    computer_type: "键入文本",
    computer_key: "按键组合",
    computer_scroll: "滚轮滚动",
    // 画布工具族（canvas:*）：与 features/workflow/agent 的 AGENT_TOOL_LABELS 同源
    get_workflow: "读取画布",
    get_node_schema: "读取节点说明",
    add_node: "添加节点",
    update_node: "修改节点",
    delete_node: "删除节点",
    connect_nodes: "连接节点",
    disconnect_nodes: "断开连线",
    set_variables: "设置变量",
    auto_layout: "自动布局",
    validate_draft: "校验草稿",
    finish_proposal: "生成修改建议",
    get_canvas_page: "查看画布浏览器页面",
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
 * 反问（agent.ask_user）历史回看折叠块：默认折叠显示「反问：prompt（N 选项）」，
 * 展开显示选项列表 + 用户答案 + 状态图标（answered=Check / timeout=Clock / cancelled=XCircle）。
 * 流式进行中不实时渲染（本次范围只做 pending 卡片 + 历史回看，见 spec 注释）。
 */
function QuestionBlock({ item, open, onToggle }: {
  item: Extract<TimelineItem, { kind: "question" }>;
  open: boolean;
  onToggle: () => void;
}) {
  const status = item.status ?? "running";
  const statusIcon =
    status === "answered" ? <Check size={12} /> :
    status === "timeout" ? <Clock size={12} /> :
    status === "cancelled" ? <XCircle size={12} /> :
    <Loader2 size={12} className="spin" />;
  const statusLabel =
    status === "answered" ? "已作答" :
    status === "timeout" ? "超时未答" :
    status === "cancelled" ? "已取消" : "进行中…";
  const options = item.options?.filter(Boolean) ?? [];
  const answerText = (item.answer ?? "").trim();
  const subText = options.length > 0
    ? `反问：${item.prompt}（${options.length} 选项）`
    : `反问：${item.prompt}`;
  return (
    <div className={
      "agents-question-row"
      + (open ? " is-open" : "")
      + (status === "answered" ? " is-answered" : "")
      + (status === "timeout" ? " is-timeout" : "")
      + (status === "cancelled" ? " is-cancelled" : "")
    }>
      <button type="button" className="agents-question-row__head" onClick={onToggle}>
        <MessageCircle size={12} className="agents-question-row__icon" />
        <span className="agents-question-row__sub">{subText}</span>
        <span className="agents-question-row__status">{statusLabel}</span>
        <ChevronRight size={12} className={"agents-collapse" + (open ? " is-open" : "")} />
      </button>
      {open ? (
        <div className="agents-question-row__body">
          {options.length > 0 ? (
            <div className="agents-question-row__options">
              {options.map((opt) => (
                <span
                  key={opt}
                  className={
                    "agents-question-row__chip"
                    + (item.chosen_option === opt ? " is-chosen" : "")
                  }
                >
                  {item.chosen_option === opt ? <Check size={10} /> : null}
                  <span className="agents-question-row__chip-label">{opt}</span>
                </span>
              ))}
            </div>
          ) : null}
          {answerText ? (
            <div className="agents-question-row__field">
              <span className="agents-question-row__field-label">回答</span>
              <pre className="agents-question-row__pre">{answerText}</pre>
            </div>
          ) : null}
          <div className="agents-question-row__meta">
            <span className="agents-question-row__meta-status">{statusIcon} {statusLabel}</span>
            {item.durationMs !== undefined ? <span>{formatDuration(item.durationMs)}</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 「运行过程」容器：正文置顶后折叠收纳 思考块 / 工具行 / 中间文本块 / 反问折叠块。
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
            if (item.kind === "question") {
              return (
                <QuestionBlock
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
              // 反问折叠块（kind==="question"）仅在历史回看产出，流式期间不实时渲染（本次范围只做 pending 卡片）
              if (item.kind === "text" && !item.content) return null;
              if (item.kind === "text") {
                return <Markdown skillChips key={item.key} className="chat-md">{item.content}</Markdown>;
              }
              return null;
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
const _MAX_QUEUED = 5; // 发送队列多槽 FIFO 上限，超出拒绝入队并提示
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

/** 画布工具族（canvas:*）：与后端 workflow_agent_service.CANVAS_TOOL_NAMES 对齐。
 *  勾选后绑定工作流画布时授予该 Agent（只读模式剥离写工具）。 */
const CANVAS_CONTEXT_TOOLS = [
  { name: "get_workflow", label: "读取画布", desc: "读取当前草稿的节点、连线、变量" },
  { name: "get_node_schema", label: "节点说明", desc: "读取全部节点类型的字段与默认值（单一来源）" },
  { name: "add_node", label: "添加节点", desc: "向画布草稿添加节点" },
  { name: "update_node", label: "修改节点", desc: "更新节点参数或位置" },
  { name: "delete_node", label: "删除节点", desc: "删除节点及其连线" },
  { name: "connect_nodes", label: "连接节点", desc: "连接两个节点" },
  { name: "disconnect_nodes", label: "断开连线", desc: "按边或两端节点删除连线" },
  { name: "set_variables", label: "设置变量", desc: "整体替换画布局部变量" },
  { name: "auto_layout", label: "自动布局", desc: "重排画布节点位置" },
  { name: "validate_draft", label: "校验草稿", desc: "校验草稿完整性与引用" },
  { name: "finish_proposal", label: "生成建议", desc: "提交修改建议单（校验后应用 / 可撤销）" },
  { name: "get_canvas_page", label: "画布页面", desc: "查看画布浏览器的当前页面状态" },
];

const BROWSER_TOOLS = [
  { name: "browser_open", label: "打开网页", desc: "browser_open" },
  { name: "browser_close", label: "关闭网页", desc: "browser_close 关闭当前页面并释放宿主（回收内存）；不清除登录态，再次打开需重新导航" },
  { name: "browser_wait", label: "等待元素", desc: "browser_wait" },
  { name: "browser_click", label: "点击元素", desc: "browser_click（手动模式需确认）" },
  { name: "browser_input", label: "输入文本", desc: "browser_input（手动模式需确认）" },
  { name: "browser_extract", label: "提取内容", desc: "browser_extract" },
  { name: "browser_js", label: "执行 JS", desc: "browser_js（手动模式需确认）" },
  { name: "browser_screenshot", label: "页面截图", desc: "browser_screenshot" },
  { name: "browser_pick", label: "选取元素", desc: "browser_pick 枚举视口内可点击元素（编号+坐标），选择器写不出时用它定位" },
  { name: "browser_upload_file", label: "上传文件", desc: "browser_upload_file 向 <input type=file>（可隐藏，不依赖上传按钮）注入本地文件" },
  { name: "browser_set_clipboard", label: "剪贴板注入", desc: "browser_set_clipboard 写入剪贴板（纯文本/富文本 HTML）并模拟 Ctrl+V 粘贴，通用注入富文本编辑器" },
];

const COMPUTER_TOOLS = [
  { name: "computer_screenshot", label: "桌面截图", desc: "抓取全部显示器画面（视觉模型下可直接查看）" },
  { name: "computer_click", label: "鼠标点击", desc: "在桌面点击指定位置（支持双击/右键，手动模式需确认）" },
  { name: "computer_move", label: "移动鼠标", desc: "移动光标到指定位置" },
  { name: "computer_type", label: "键入文本", desc: "向当前焦点输入文本（手动模式需确认）" },
  { name: "computer_key", label: "按键组合", desc: "发送按键/组合键，如 ctrl+s（手动模式需确认）" },
  { name: "computer_scroll", label: "滚轮滚动", desc: "在指定位置滚动（手动模式需确认）" },
];

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 该 Agent 专属浏览器标签的 id（与后端 agent_chat_service.agent_browser_tab 同规则）：
 *  浏览器::Agent-<aid 前 8 位>[·<profile>]，按 Agent 隔离；未绑 profile 用默认目录。 */
function agentBrowserTabId(agentId: string, profileId?: string): string {
  const base = `浏览器::Agent-${agentId.slice(0, 8)}`;
  const p = profileId && profileId !== "shared" ? profileId : "";
  return p ? `${base}·${p}` : base;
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
    mode: (["manual", "auto", "full"].includes(String(data.mode ?? "manual")) ? String(data.mode) : "manual") as ChatMode,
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
    // 分组归属："" = 未分组
    folder_id: String(data.folder_id ?? ""),
    // 绑定的工作流（画布语境）："" = 未绑定
    workflow_id: String(data.workflow_id ?? ""),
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

/** 工作流绑定选择器（设置区）：复刻 WorkflowPage AgentBindingPicker 的 wf-gemenu 两层交互（轻量版）——
 *  一层 = 分组行（色块 + 名称 + 数量 + >）+「未分组」兜底，悬停/点击行激活并对齐二级层顶边；
 *  二层 = 嵌套浮动子面板（flyout），列组内工作流，点击即绑定；「不绑定」为一级直选行；
 *  已失效的绑定（工作流被删）置灰提示。设置区靠屏左侧，二层朝右弹出（.wf-wbmenu 覆盖 flyout 方向） */
function WorkflowBindingPicker({ workflows, groups, boundId, loading, error, onPick }: {
  workflows: Array<{ id: string; name: string; folder_id: string }>;
  groups: Array<{ id: string; name: string; color: string }>;
  boundId: string;
  loading: boolean;
  error: string;
  onPick: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  /** 当前激活的一层行（分组 id / "__none__"）；空则不展开二层 */
  const [active, setActive] = useState("");
  /** 二层层顶边相对菜单容器的偏移：默认 0（容器顶），悬停/展开时对齐到该行 */
  const [flyTop, setFlyTop] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const flyRef = useRef<HTMLDivElement | null>(null);

  const byFolder = useMemo(() => {
    const m = new Map<string, typeof workflows>();
    for (const w of workflows) {
      const key = w.folder_id || "__none__";
      const arr = m.get(key);
      if (arr) arr.push(w);
      else m.set(key, [w]);
    }
    return m;
  }, [workflows]);

  /** 一层区块：注册分组（服务端顺序）+「未分组」兜底 */
  const sections = useMemo(
    () => groups.map((g) => ({ key: g.id, name: g.name, color: g.color, isNone: false, items: byFolder.get(g.id) ?? [] }))
      .concat([{ key: "__none__", name: "未分组", color: "", isNone: true, items: byFolder.get("__none__") ?? [] }]),
    [groups, byFolder]);
  const activeSection = sections.find((s) => s.key === active);
  const boundName = boundId ? workflows.find((w) => w.id === boundId)?.name ?? "" : "";
  const boundMissing = boundId !== "" && !workflows.some((w) => w.id === boundId);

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

  function toggleOpen() {
    if (open) {
      setOpen(false);
      setActive("");
      return;
    }
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const W = 212;
    // 左侧预留二层展开层宽度（248 + 间隙），避免贴近视口左缘时二层被裁（设置区靠屏左，二级朝右弹出）
    setPos({
      left: Math.max(8, Math.min(r.left, window.innerWidth - W - 256)),
      top: Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 300)),
    });
    setOpen(true);
  }

  // 外部点击 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return;
      if (menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
      setActive("");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); setActive(""); }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function activate(key: string, row: HTMLElement) {
    setActive(key);
    alignFlyTo(row);
  }

  return (
    <div className="wf-wbwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-input wf-wbbtn"
        onClick={toggleOpen}
        disabled={loading}
      >
        {loading ? <Loader2 size={12} className="spin" /> : <WorkflowIcon size={13} />}
        <span className="wf-wbbtn__label" title={boundName || undefined}>
          {loading ? "正在读取工作流…"
            : boundMissing ? `已失效的工作流（${boundId}），重选后恢复`
            : boundName || "不绑定"}
        </span>
        <ChevronDown size={12} />
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-gemenu wf-wbmenu" style={{ left: pos.left, top: pos.top }} role="menu">
          <div className="wf-gemenu__title">绑定工作流</div>
          <button
            type="button"
            className={"wf-gemenu__field" + (boundId === "" ? " is-selected" : "")}
            onClick={() => { onPick(""); setOpen(false); }}
          >
            {boundId === "" ? <Check size={11} /> : <span className="wf-gemenu__dot" style={{ visibility: "hidden" }} />}
            <span className="wf-gemenu__fname">不绑定</span>
          </button>
          {error ? (
            <div className="wf-gemenu__empty">读取工作流失败：{error}</div>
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
                {workflows.length === 0 ? (
                  <div className="wf-gemenu__empty">暂无工作流，请先到工作流页创建</div>
                ) : sections.map((s) => (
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
                    <ChevronRight size={12} className="wf-wbmenu__chev" />
                  </div>
                ))}
              </div>
            </>
          )}
          {boundMissing ? (
            <div className="wf-gemenu__field is-disabled" title="该工作流已不存在，重选后恢复绑定">
              <span className="wf-gemenu__dot" />
              <span className="wf-gemenu__fname">已失效的工作流（{boundId}），重选后恢复</span>
            </div>
          ) : null}
          {activeSection ? (
            <div className="wf-gemenu__flyout" ref={flyRef} style={{ top: flyTop }}>
              <div className="wf-gemenu__flyhead">{activeSection.name} · 组内 {activeSection.items.length}</div>
              {activeSection.items.length === 0 ? (
                <div className="wf-gemenu__empty">该分组暂无工作流</div>
              ) : activeSection.items.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className={"wf-gemenu__field" + (boundId === w.id ? " is-selected" : "")}
                  title={w.name}
                  onClick={() => { onPick(w.id); setOpen(false); }}
                >
                  <span className="wf-gemenu__fname">{w.name}</span>
                  {boundId === w.id ? <span className="wf-gemenu__ftype">已绑定</span> : null}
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

/** ============================ 全部 Agent 首页 ============================ */
export function AgentListPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  /** 三色状态点：黄=运行中 / 绿=完成未查看(成功) / 红=失败未查看 */
  const { running, unviewed } = useAgentStatusAll();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  /** 新建时直接选分组（"" = 未分组，默认）；创建成功后经 agent.save 写入 folder_id */
  const [newAgentGroup, setNewAgentGroup] = useState("");
  /** 列表页搜索词（纯前端过滤：Agent 名称 / 所属分组名） */
  const [listQuery, setListQuery] = useState("");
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
          folder_id: String(item.folder_id ?? ""),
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

  // ---------- 分组（方案 B） ----------
  const [groups, setGroups] = useState<AgentGroup[]>([]);
  // 分组展开状态：存「展开集」（无记录=收缩，新分组默认收缩；首次全收缩），localStorage 记忆上次状态
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem("agents.groupOpen");
      const arr = raw ? JSON.parse(raw) : null;
      return new Set(Array.isArray(arr) ? arr.filter((k): k is string => typeof k === "string") : []);
    } catch { return new Set(); }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("agents.groupOpen", JSON.stringify([...expandedGroups]));
    } catch { /* 隐私模式等写入失败不记忆 */ }
  }, [expandedGroups]);
  const [groupEditor, setGroupEditor] = useState<{ open: boolean; id: string; name: string; color: string }>(
    { open: false, id: "", name: "", color: "" });
  // 分组顶行拖拽排序（同工作流列表页）：dragId 拖动源、overId 插入目标、dragFromRef 跨渲染取源、suppressClickRef 防拖拽松手误触折叠
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const dragFromRef = useRef<string | null>(null);
  const suppressClickRef = useRef(false);

  const loadGroups = useCallback(async () => {
    try {
      const r = await sendCommand("agent.group.list", {});
      const list = Array.isArray(r.groups) ? r.groups : [];
      setGroups(list.map((raw) => {
        const g = (raw && typeof raw === "object" ? raw : {}) as Partial<AgentGroup>;
        return {
          id: String(g.id ?? ""),
          name: String(g.name ?? ""),
          color: String(g.color ?? ""),
          order: Number(g.order) || 0,
          count: Number(g.count) || 0,
        };
      }).filter((g) => g.id));
    } catch {
      setGroups([]);
    }
  }, []);

  useEffect(() => { void loadGroups(); }, [loadGroups]);

  /** 组色：空则按组名 hash 出一个稳定颜色（零存储也能有彩色方块） */
  function groupColor(g: AgentGroup): string {
    if (g.color) return g.color;
    let h = 0;
    for (let i = 0; i < g.name.length; i++) h = (h * 31 + g.name.charCodeAt(i)) >>> 0;
    return `hsl(${h % 360} 55% 48%)`;
  }

  async function submitGroupEditor() {
    const name = groupEditor.name.trim() || "未命名分组";
    setGroupEditor((s) => ({ ...s, open: false }));
    try {
      if (groupEditor.id) {
        await sendCommand("agent.group.rename", { id: groupEditor.id, name });
        if (groupEditor.color) await sendCommand("agent.group.color", { id: groupEditor.id, color: groupEditor.color });
      } else {
        await sendCommand("agent.group.create", { name, color: groupEditor.color });
      }
      await loadGroups();
    } catch (e) {
      toast.err(`分组操作失败：${errText(e)}`);
    }
  }

  async function deleteGroup(g: AgentGroup) {
    const ok = await confirmOpen({
      title: "删除分组",
      message: `删除分组「${g.name}」不会删除其中的 Agent，成员会移回「未分组」。确定？`,
      danger: true, confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("agent.group.delete", { id: g.id });
      setAgents((cur) => cur.map((a) => (a.folder_id === g.id ? { ...a, folder_id: "" } : a)));
      await loadGroups();
    } catch (e) {
      toast.err(`删除分组失败：${errText(e)}`);
    }
  }

  /** 分组顶行拖拽排序：乐观更新本地顺序 → agent.group.reorder 持久化 → 刷新；失败回滚并 toast */
  async function reorderAgentGroups(newIds: string[]) {
    const prev = groups;
    const pos = new Map(newIds.map((id, i) => [id, i]));
    setGroups([...prev].sort(
      (a, b) => (pos.get(a.id) ?? newIds.length) - (pos.get(b.id) ?? newIds.length),
    ));
    try {
      // main.py _agent_group_reorder 读取的键名为 "order"
      await sendCommand("agent.group.reorder", { order: newIds });
      await loadGroups();
    } catch (e) {
      setGroups(prev);
      toast.err(`分组排序失败：${errText(e)}`);
    }
  }

  async function moveToGroup(item: AgentSummary, gid: string) {
    try {
      const r = await sendCommand("agent.get", { id: item.id });
      const doc = normalizeDoc(r.agent);
      await sendCommand("agent.save", { agent: { ...doc, folder_id: gid }, expected_revision: doc.revision });
      setAgents((cur) => cur.map((a) => (a.id === item.id ? { ...a, folder_id: gid } : a)));
      toast.ok(gid ? `已移入「${groups.find((x) => x.id === gid)?.name || gid}」` : "已移回未分组");
      void loadGroups();
    } catch (e) {
      toast.err(`移动失败：${errText(e)}`);
    }
  }

  function toggleGroup(id: string) {
    setExpandedGroups((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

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
      const gid = newAgentGroup; // 先捕获：下方清理状态不影响本帧已选值
      useAgentTabs.getState().ensure(agent.id, agent.name);
      toast.ok(`已创建 Agent「${agent.name}」`);
      setCreating(false);
      setNewAgentGroup("");
      if (gid) {
        // 方案 A 同款：创建后立即写入 folder_id（agent.save 通道），失败不影响创建本身
        try {
          await sendCommand("agent.save", {
            agent: { ...agent, folder_id: gid },
            expected_revision: agent.revision,
          });
          const gname = groups.find((g) => g.id === gid)?.name ?? gid;
          toast.ok(`已移入分组「${gname}」`);
        } catch {
          const gname = groups.find((g) => g.id === gid)?.name ?? gid;
          toast.err(`移入分组「${gname}」失败，请在 Agent 列表手动移入`);
        }
      }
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

  // 分组区块：注册表里的每个组 + 「未分组」兜底
  const sections = [
    ...groups.map((g) => ({
      id: g.id,
      name: g.name,
      color: groupColor(g),
      isUngrouped: false,
      agents: agents.filter((a) => a.folder_id === g.id),
    })),
    {
      id: "__none__",
      name: "未分组",
      color: "",
      isUngrouped: true,
      agents: agents.filter((a) => !a.folder_id),
    },
  ].filter((s) => !s.isUngrouped || s.agents.length > 0 || groups.length === 0);

  /** 搜索过滤：命中 Agent 名称或分组名（分组名命中时整组保留），空分组不显示 */
  const filteredSections = (() => {
    const q = listQuery.trim().toLowerCase();
    if (!q) return sections;
    return sections
      .map((s) => ({
        ...s,
        agents: s.name.toLowerCase().includes(q)
          ? s.agents
          : s.agents.filter((a) => (a.name || "").toLowerCase().includes(q)),
      }))
      .filter((s) => s.agents.length > 0);
  })();
  const startCreate = () => { setNewName(""); setNewAgentGroup(""); setCreating(true); };

  function agentStatus(id: string): "running" | "ok" | "err" | null {
    if (running.has(id)) return "running";
    const u = unviewed.get(id);
    return u ? (u.ok ? "ok" : "err") : null;
  }

  /** 分组聚合状态（优先级：running > err > ok > null） */
  function groupStatus(agentsList: AgentSummary[]): "running" | "ok" | "err" | null {
    let hasRunning = false, hasErr = false, hasOk = false;
    for (const a of agentsList) {
      if (running.has(a.id)) hasRunning = true;
      else {
        const u = unviewed.get(a.id);
        if (u) { if (u.ok) hasOk = true; else hasErr = true; }
      }
    }
    if (hasRunning) return "running";
    if (hasErr) return "err";
    if (hasOk) return "ok";
    return null;
  }

  function renderAgentCard(item: AgentSummary) {
    return (
      <div className="wf-card" key={item.id}>
        <button
          className="wf-card__main"
          title="打开 Agent 详情"
          onClick={() => openAgent(item)}
        >
          <span className="wf-card__name">
            {item.name || "未命名 Agent"}
            {agentStatus(item.id) ? (
              <span className={`nav-status-dot nav-status-dot--${agentStatus(item.id)}`} />
            ) : null}
          </span>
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
          <select
            className="wf-card__move"
            title="移动到分组"
            value={item.folder_id || ""}
            onChange={(e) => void moveToGroup(item, e.target.value)}
          >
            <option value="">未分组</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
          <button className="wf-btn danger" onClick={() => void deleteAgent(item)}>
            <Trash2 size={13} /> 删除
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wf-page wf-page--list">
      {/* 子窗口（?float=1）为 Agent 专属窗口：标签栏切走 = 再开一个窗口，纯干扰，不渲染 */}
      {new URLSearchParams(window.location.search).has("float") ? null : <AgentTabBar />}
      <div className="wf-list__head">
        <PageHeader
          breadcrumb={[
            { label: "工作台", onClick: () => navigate("/") },
            { label: "Agent" },
          ]}
          icon={<Bot size={18} />}
          /* 统计随标题同行右置：去掉原独占一行的 description，收窄顶部高度 */
          title={
            <>
              Agent
              <span className="wf-list__stat">
                共 {agents.length} 个 Agent{groups.length ? ` · ${groups.length} 个分组` : ""}
              </span>
            </>
          }
          center={
            <>
              <SearchInput
                value={listQuery}
                onValueChange={setListQuery}
                placeholder="搜索 Agent 名称或分组"
                aria-label="搜索 Agent"
              />
              {listQuery.trim() ? (
                <span className="wf-list__count">
                  匹配 {filteredSections.reduce((n, s) => n + s.agents.length, 0)} 个
                </span>
              ) : null}
            </>
          }
          actions={
            <>
              <Button
                size="sm"
                variant="secondary"
                icon={<RefreshCw size={14} />}
                loading={loading}
                onClick={() => void load()}
              >
                刷新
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
                新建 Agent
              </Button>
            </>
          }
        />
      </div>

      <div className="wf-list">
        {loading && agents.length === 0 ? (
          <div className="wf-list__skeleton">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} height={64} className="wf-list__skeleton-row" />
            ))}
          </div>
        ) : error ? (
          <EmptyState
            className="wf-list__empty"
            icon={<XCircle size={20} />}
            title="加载 Agent 列表失败"
            description={error}
            action={
              <Button size="sm" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => void load()}>
                重试
              </Button>
            }
          />
        ) : agents.length === 0 ? (
          <EmptyState
            className="wf-list__empty"
            icon={<Bot size={20} />}
            title="还没有 Agent"
            description="定义系统提示词、工具、技能与知识库；工作流 Agent 节点可直接绑定复用。"
            action={
              <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={startCreate}>
                新建 Agent
              </Button>
            }
          />
        ) : filteredSections.length === 0 ? (
          <EmptyState
            className="wf-list__empty"
            icon={<Search size={20} />}
            title="没有匹配的 Agent"
            description={`未找到包含「${listQuery.trim()}」的 Agent 名称或分组。`}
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
                    + (dragEnabled && dragId === s.id ? " is-dragging" : "")
                    + (overId === s.id ? " drop-target" : "")
                  }
                  draggable={dragEnabled}
                  onClick={() => {
                    if (suppressClickRef.current) return;
                    toggleGroup(s.id);
                  }}
                  onDragStart={(e) => {
                    if (!dragEnabled) return;
                    dragFromRef.current = s.id;
                    setDragId(s.id);
                    e.dataTransfer.effectAllowed = "move";
                    try { e.dataTransfer.setData("text/plain", s.id); } catch { /* 旧浏览器 */ }
                  }}
                  onDragOver={(e) => {
                    if (!dragEnabled || !dragFromRef.current || dragFromRef.current === s.id) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (overId !== s.id) setOverId(s.id);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = dragFromRef.current;
                    dragFromRef.current = null;
                    setOverId(null);
                    if (!dragEnabled || !from || from === s.id) return;
                    // 用完整 groups（真实分组顺序，非过滤后）计算新顺序
                    const ids = groups.map((g) => g.id);
                    const fromIdx = ids.indexOf(from);
                    const toIdx = ids.indexOf(s.id);
                    if (fromIdx < 0 || toIdx < 0) return;
                    ids.splice(fromIdx, 1);
                    ids.splice(toIdx, 0, from);
                    void reorderAgentGroups(ids);
                  }}
                  onDragEnd={() => {
                    dragFromRef.current = null;
                    setDragId(null);
                    setOverId(null);
                    suppressClickRef.current = true;
                    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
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
                    {groupStatus(s.agents) ? (
                      <span className={`nav-status-dot nav-status-dot--${groupStatus(s.agents)}`} />
                    ) : null}
                  </span>
                  <span className="agent-group__badge">{s.agents.length}</span>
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
                        onClick={(e) => { e.stopPropagation(); void deleteGroup(grp); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </>
                  ) : null}
                </div>
                {!isCollapsed ? (
                  <div className="agent-group__body">
                    {s.agents.length
                      ? s.agents.map(renderAgentCard)
                      : <div className="agent-group__empty">该分组下暂无 Agent</div>}
                  </div>
                ) : null}
              </section>
            );
          })
        )}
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
            {/* 创建即分组：默认「未分组」；选中分组时创建成功后自动写入 folder_id */}
            <select
              className="prompt-dialog__input"
              style={{ marginTop: 8 }}
              value={newAgentGroup}
              title="创建后所属分组（默认未分组）"
              onChange={(e) => setNewAgentGroup(e.target.value)}
            >
              <option value="">未分组</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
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
    </div>
  );
}

/** ============================ Agent 详情页 ============================ */
/** 输入草稿按 Agent 隔离：切换 Agent 会重建详情页，草稿存这里避免互相覆盖或丢失 */
const agentDrafts = new Map<string, string>();

/** IDE 模式偏好：按 Agent 记忆（mode / treeOpen / browserOpen / workflowOpen / canvasMode） */
interface AgentIdePrefs {
  mode: boolean;
  treeOpen: boolean;
  browserOpen: boolean;
  /** 展示区「工作流」tab 开关（缺省 false，与浏览器开关各自独立） */
  workflowOpen: boolean;
  /** 画布模式（agent.chat options.canvas_mode；缺省 manual） */
  canvasMode: "read" | "manual" | "auto";
}

const AGENT_IDE_PREFS_KEY = "agents.idePrefs";

function readAgentIdePrefs(agentId: string): AgentIdePrefs {
  const fallback: AgentIdePrefs = { mode: false, treeOpen: true, browserOpen: true, workflowOpen: true, canvasMode: "manual" };
  if (!agentId) return fallback;
  try {
    const raw = window.localStorage.getItem(AGENT_IDE_PREFS_KEY);
    if (!raw) return fallback;
    const map = JSON.parse(raw) as Record<string, Partial<AgentIdePrefs>>;
    const cur = map && typeof map === "object" ? map[agentId] : undefined;
    if (!cur || typeof cur !== "object") return fallback;
    const cm = cur.canvasMode;
    return {
      mode: cur.mode === true,
      treeOpen: cur.treeOpen !== false,
      browserOpen: cur.browserOpen !== false,
      workflowOpen: cur.workflowOpen !== false,
      canvasMode: cm === "read" || cm === "auto" ? cm : "manual",
    };
  } catch {
    return fallback;
  }
}

function writeAgentIdePrefs(agentId: string, prefs: AgentIdePrefs) {
  if (!agentId) return;
  try {
    const raw = window.localStorage.getItem(AGENT_IDE_PREFS_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, AgentIdePrefs>) : {};
    const next = { ...(map && typeof map === "object" ? map : {}), [agentId]: prefs };
    window.localStorage.setItem(AGENT_IDE_PREFS_KEY, JSON.stringify(next));
  } catch {
    /* 隐私模式下 localStorage 不可用，忽略 */
  }
}

/** IDE 展示区 tab 状态：已打开文件（按打开顺序）+ 浏览器 / 工作流 tab（受图标栏按钮②③控制，渲染固定在左端） */
interface IdeTabsState {
  files: string[];
  /** 激活 tab："browser" | "workflow" | 文件相对路径 | ""（空态） */
  active: string;
  browserOpen: boolean;
  /** 「工作流」tab 开关（图标栏按钮③） */
  workflowOpen: boolean;
  /** 最近激活的文件 tab（关闭浏览器/工作流 tab 时回退用） */
  lastFile: string;
  /** 正在被 Agent 写入的相对路径（"" = 无） */
  writingPath: string;
  /** 写入完成等触发预览重新读取的计数器 */
  reloadTick: number;
}

/** 把工具参数里的路径归一化为工作区相对路径；不在工作区根下/非法路径返回 "" */
function normalizeWorkspaceRelPath(raw: string, rootAbs: string): string {
  let p = raw.trim().replace(/\\/g, "/");
  if (!p) return "";
  if (p.startsWith("./")) p = p.slice(2);
  const normRoot = rootAbs.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const isAbs = /^[A-Za-z]:\//.test(p) || p.startsWith("/");
  if (isAbs) {
    if (!normRoot) return "";
    const pLower = p.toLowerCase();
    const rootLower = normRoot.toLowerCase();
    if (!pLower.startsWith(rootLower + "/")) return "";
    p = p.slice(normRoot.length + 1);
  }
  p = p.replace(/^\/+/, "");
  if (!p || p.split("/").includes("..")) return "";
  return p;
}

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

  // 会话默认 main：节点调试也进主会话（与直接聊天、节点运行共用同一上下文）；
  // 浮窗（?float=1）经 float.create 透传的 ?session= 跟随主窗口活跃会话，首帧即显示主窗口正在看的对话
  const [sessionId, setSessionId] = useState(() => (isFloatWindow ? (query.get("session") ?? "main") : "main"));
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

  // ---- 工作流绑定（设置区两层选择器数据源）：详情页挂载时拉一次 workflow.group.list + workflow.list ----
  const [wfBindings, setWfBindings] = useState<{
    groups: Array<{ id: string; name: string; color: string }>;
    workflows: Array<{ id: string; name: string; folder_id: string }>;
  } | null>(null);
  const [wfBindingsError, setWfBindingsError] = useState("");
  useEffect(() => {
    let canceled = false;
    void (async () => {
      try {
        const [r, gr] = await Promise.all([
          sendCommand("workflow.list", {}),
          sendCommand("workflow.group.list", {}),
        ]);
        if (canceled) return;
        const workflows = (Array.isArray(r.workflows) ? r.workflows : [])
          .filter((w) => !!w && typeof w === "object")
          .map((w) => {
            const o = w as Record<string, unknown>;
            return { id: String(o.id ?? ""), name: String(o.name ?? ""), folder_id: String(o.folder_id ?? "") };
          })
          .filter((w) => w.id !== "");
        const groups = (Array.isArray(gr.groups) ? gr.groups : [])
          .filter((g) => !!g && typeof g === "object")
          .map((g) => {
            const o = g as Record<string, unknown>;
            return { id: String(o.id ?? ""), name: String(o.name ?? ""), color: String(o.color ?? "") };
          })
          .filter((g) => g.id !== "");
        setWfBindings({ workflows, groups });
      } catch (e) {
        if (!canceled) setWfBindingsError(errText(e));
      }
    })();
    return () => { canceled = true; };
  }, []);

  useEffect(() => {
    // 调试模式也统一到主会话（main）：切换调试目标时回到 main，让上下文连续
    setSessionId("main");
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
  // 是否有鼠标/触摸按键按住（文本拖选中）：按住期间目录刻度「让路」——
  // 不响应 hover 展开，避免拖选途中划过刻度点弹出摘要浮层盖住正在确认的内容
  const outlinePressedRef = useRef(false);
  useEffect(() => {
    const down = () => { outlinePressedRef.current = true; };
    const up = () => { outlinePressedRef.current = false; };
    window.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, []);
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
  // 审批模式按 Agent 持久化在档案 JSON（changeChatMode 里 patch({mode})）；
  // 进入/切换 Agent 时用档案保存值初始化一次（每个 Agent 只种子一次，
  // 之后本会话内的用户切换不会被档案旧值覆盖）
  const modeSeedAgentRef = useRef<string | null>(null);
  useEffect(() => {
    if (!doc || modeSeedAgentRef.current === doc.id) return;
    modeSeedAgentRef.current = doc.id;
    setChatMode(doc.mode || "manual");
  }, [doc]);
  // 首次切到自动审批/自动执行时的轻确认气泡（确认标记存 localStorage，之后直接生效）
  const [modeConfirmOpen, setModeConfirmOpen] = useState(false);
  // 正在走轻确认的目标模式（manual 不确认）
  const [modeConfirmTarget, setModeConfirmTarget] = useState<ChatMode | null>(null);
  // 模式上拉选择菜单（三档：手动审批 / 自动审批 / 自动执行）
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [resolvingApproval, setResolvingApproval] = useState("");
  // ---- Agent 反问（ask_user）聚合：与 approvals 同策略（发送清空 / 快照还原 / done 收尾过滤）----
  const [questions, setQuestions] = useState<LiveQuestion[]>([]);
  const [resolvingQuestion, setResolvingQuestion] = useState("");
  // ---- Agent 任意步骤暂停（interrupt）聚合：与 approvals 同策略（发送清空 / 快照还原 / done 收尾过滤）----
  const [interrupts, setInterrupts] = useState<LiveInterrupt[]>([]);
  const [resolvingInterrupt, setResolvingInterrupt] = useState("");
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
  const [plusQuery, setPlusQuery] = useState("");
  const [plusMcpBusy, setPlusMcpBusy] = useState("");
  const plusSearchRef = useRef<HTMLInputElement | null>(null);
  const plusWrapRef = useRef<HTMLDivElement | null>(null);
  // 胶囊下拉的当前页：根页（模型 / 推理等级 两行）→ 模型列表 / 推理等级列表
  const [menuView, setMenuView] = useState<"root" | "model" | "effort">("root");
  // 已处理审批的聚合行是否展开（默认收起，只显示单行摘要）
  const [approvalsExpanded, setApprovalsExpanded] = useState(false);
  // 已处理反问的聚合行是否展开（默认收起）
  const [questionsExpanded, setQuestionsExpanded] = useState(false);
  // 多选题已勾选项（按 pending_id 分组）+ 自由输入文本
  const [questionPicked, setQuestionPicked] = useState<Record<string, Set<string>>>({});
  const [questionInputs, setQuestionInputs] = useState<Record<string, string>>({});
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
  // ---- 发送队列（多槽 FIFO，会话级不落盘）：运行中再按发送时追加入队（上限 _MAX_QUEUED），本轮结束逐条自动发送 ----
  type QueuedMessage = {
    content: string;
    attachments: AgentUploadFile[];
    skills: string[];
    files: string[];
  };
  const [queuedMsgs, setQueuedMsgs] = useState<QueuedMessage[]>([]);
  // ref 镜像：收尾分流在 finally 之后读队列，避免闭包拿不到最新 state
  const queuedMsgsRef = useRef<QueuedMessage[]>([]);
  const [wsEntries, setWsEntries] = useState<WorkspaceEntry[]>([]);
  const [wsLoading, setWsLoading] = useState(false);
  const [wsError, setWsError] = useState("");
  const wsRootRef = useRef("");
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
  // ---- IDE 模式（图标栏 | 文件树 | 展示区 | 对话区）：模式/开关按 Agent 记忆 ----
  const initialIdePrefs = useMemo(() => readAgentIdePrefs(id), [id]);
  const [ideMode, setIdeMode] = useState(initialIdePrefs.mode);
  const [ideTreeOpen, setIdeTreeOpen] = useState(initialIdePrefs.treeOpen);
  const [ideTreeWidth, setIdeTreeWidth] = useState(() => {
    const saved = Number(window.localStorage.getItem("agents.ideTreeWidth"));
    return Number.isFinite(saved) && saved >= 180 ? saved : 260;
  });
  const [ideChatWidth, setIdeChatWidth] = useState(() => {
    const saved = Number(window.localStorage.getItem("agents.ideChatWidth"));
    return Number.isFinite(saved) && saved >= 360 ? saved : 440;
  });
  const [ideTabs, setIdeTabs] = useState<IdeTabsState>(() => ({
    files: [],
    active: initialIdePrefs.browserOpen ? "browser" : "",
    browserOpen: initialIdePrefs.browserOpen,
    workflowOpen: initialIdePrefs.workflowOpen,
    lastFile: "",
    writingPath: "",
    reloadTick: 0,
  }));
  // 画布模式（canvas_mode）：存 idePrefs，随 agent.chat options 下发；缺省 manual
  const [ideCanvasMode, setIdeCanvasMode] = useState<"read" | "manual" | "auto">(initialIdePrefs.canvasMode);
  const [ideResizing, setIdeResizing] = useState(false);
  const [ideRootAbs, setIdeRootAbs] = useState("");
  const ideRootAbsRef = useRef("");
  ideRootAbsRef.current = ideRootAbs;
  const ideResizeDragRef = useRef<{ startX: number; startWidth: number } | null>(null);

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

  useEffect(() => {
    try {
      window.localStorage.setItem("agents.ideTreeWidth", String(Math.round(ideTreeWidth)));
    } catch {
      /* 隐私模式下 localStorage 不可用，忽略 */
    }
  }, [ideTreeWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem("agents.ideChatWidth", String(Math.round(ideChatWidth)));
    } catch {
      /* 隐私模式下 localStorage 不可用，忽略 */
    }
  }, [ideChatWidth]);

  // IDE 模式偏好按 Agent 落盘（mode / treeOpen / browserOpen / workflowOpen / canvasMode）
  useEffect(() => {
    writeAgentIdePrefs(id, {
      mode: ideMode,
      treeOpen: ideTreeOpen,
      browserOpen: ideTabs.browserOpen,
      workflowOpen: ideTabs.workflowOpen,
      canvasMode: ideCanvasMode,
    });
  }, [id, ideMode, ideTreeOpen, ideTabs.browserOpen, ideTabs.workflowOpen, ideCanvasMode]);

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

  // 悬浮按钮：调既有 detach 链路弹出原生子窗口（kind=agent, target=id, 默认 640x480）；
  // 主窗口该 Agent 路由自动进入 AgentDetailGate「已脱离」占位，子窗口关闭后恢复完整详情页。
  // 子窗口位置/大小由 detachStore（detached["agent::id"].{x,y,w,h}）记忆，不再走 agents.floatMode / floatRect
  const agentFloatKey = `agent::${id}`;
  const isFloatDetached = useDetachStore((s) => agentFloatKey !== "" && agentFloatKey in s.detached);

  /**
   * 主窗口 + 该 Agent 已 detach 为子窗口（isFloatDetached）→「工作区全铺 + 让位」形态：
   * 不渲染设置列/分隔条/对话列（子窗口独占档案编辑与对话，避免双写），工作区全铺并保留原生浏览器；
   * 顶部提示条提供「收回主窗口」入口。子窗口内（isFloatWindow）不受此影响，仍渲染全量页面。
   */
  const isDetachedHost = isFloatDetached && !isFloatWindow;
  // IDE 模式仅在主窗口完整详情页生效：浮窗内禁用、detached host 无对话区
  const ideActive = ideMode && !isFloatWindow && !isDetachedHost;

  async function openFloatWindow() {
    const vw = window.innerWidth;
    const x = Math.round(vw * 0.5); // 主窗口视口中心附近
    const y = 100;
    // 仅当对话空闲（未发送/未停止/无进行中流式）才透传「干净」会话快照；流式中则不传，
    // 让新浮窗走常规加载 + liveRun 续接，避免把半成品流式消息原样搬到浮窗。
    const live = useLiveRun.getState().byAgent(id);
    const canHandoff = !sending && !stopping && !live?.streaming;
    const ok = await detachToFloat({
      key: agentFloatKey,
      label: doc?.name || "Agent",
      kind: "agent",
      menu: "",
      nav: "",
      x, y,
      width: 640,
      height: 480,
      target: id,
      // 当前活跃会话随窗透传（?session=）：无快照时（流式中）浮窗也落在与主窗口相同的会话
      session: sessionId,
      // 把主窗口已加载的会话快照交给新浮窗（独立 JS 实例），浮窗首帧直接复用，
      // 不再重复拉一次 agent.session 的前 10 条；无快照时浮窗回退常规加载。
      handoff: canHandoff
        ? {
            session_id: sessionId,
            messages,
            total: histTotal,
            fetched: histFetched,
            title: sessionTitle,
          }
        : null,
    });
    if (!ok) toast.err("原生子窗口不可用（非窗口模式）");
  }

  // ---- IDE 模式操作 ----
  function toggleIdeMode() {
    if (isFloatWindow) return;
    const next = !ideActive;
    // 进入 IDE 模式时设置区默认折叠（保留对话区顶栏箭头可展开）
    if (next) setConfigCollapsed(true);
    setIdeMode(next);
    if (next) {
      setIdeTabs((cur) => (cur.active === "" && cur.browserOpen ? { ...cur, active: "browser" } : cur));
    }
  }

  const ideOpenFile = useCallback((rel: string) => {
    setIdeTabs((cur) => ({
      ...cur,
      files: cur.files.includes(rel) ? cur.files : [...cur.files, rel],
      active: rel,
      lastFile: rel,
    }));
  }, []);

  const ideSelectTab = useCallback((tab: string) => {
    setIdeTabs((cur) => ({
      ...cur,
      active: tab,
      lastFile: tab !== "browser" && tab !== "workflow" ? tab : cur.lastFile,
    }));
  }, []);

  const ideCloseFile = useCallback((rel: string) => {
    setIdeTabs((cur) => {
      const idx = cur.files.indexOf(rel);
      if (idx === -1) return cur;
      const nextFiles = cur.files.filter((p) => p !== rel);
      let nextActive = cur.active;
      if (cur.active === rel) {
        nextActive = nextFiles[idx] ?? nextFiles[idx - 1] ?? (cur.browserOpen ? "browser" : cur.workflowOpen ? "workflow" : "");
      }
      let nextLast = cur.lastFile;
      if (nextActive !== "browser" && nextActive !== "") nextLast = nextActive;
      else if (!nextFiles.includes(nextLast)) nextLast = nextFiles[nextFiles.length - 1] ?? "";
      return { ...cur, files: nextFiles, active: nextActive, lastFile: nextLast };
    });
  }, []);

  /** 批量关闭文件 tab（右键菜单）：只作用于文件 tab，浏览器/工作流 tab（图标栏开关）不参与；
   *  激活回退链与 ideCloseFile 一致：原位的下一个/上一个剩余文件 → 浏览器 → 工作流 → 空态 */
  const ideCloseMany = useCallback((paths: string[]) => {
    const closing = new Set(paths.filter(Boolean));
    if (closing.size === 0) return;
    setIdeTabs((cur) => {
      const nextFiles = cur.files.filter((p) => !closing.has(p));
      if (nextFiles.length === cur.files.length) return cur;
      let nextActive = cur.active;
      if (closing.has(cur.active)) {
        const idx = cur.files.indexOf(cur.active);
        let fallback = "";
        for (let i = idx + 1; i < cur.files.length; i += 1) {
          if (!closing.has(cur.files[i])) { fallback = cur.files[i]; break; }
        }
        if (!fallback) {
          for (let i = idx - 1; i >= 0; i -= 1) {
            if (!closing.has(cur.files[i])) { fallback = cur.files[i]; break; }
          }
        }
        if (!fallback) fallback = cur.browserOpen ? "browser" : cur.workflowOpen ? "workflow" : "";
        nextActive = fallback;
      }
      let nextLast = cur.lastFile;
      if (nextActive !== "browser" && nextActive !== "workflow" && nextActive !== "") nextLast = nextActive;
      else if (!nextFiles.includes(nextLast)) nextLast = nextFiles[nextFiles.length - 1] ?? "";
      return { ...cur, files: nextFiles, active: nextActive, lastFile: nextLast };
    });
  }, []);

  const ideToggleBrowser = useCallback(() => {
    setIdeTabs((cur) => {
      if (cur.browserOpen) {
        // 关闭「浏览器」tab：若它正处于激活，回退到最近激活的文件 tab，其次工作流 tab，否则空态
        let nextActive = cur.active;
        if (cur.active === "browser") {
          nextActive = cur.files.includes(cur.lastFile) ? cur.lastFile
            : (cur.files[cur.files.length - 1] ?? (cur.workflowOpen ? "workflow" : ""));
        }
        return { ...cur, browserOpen: false, active: nextActive };
      }
      return { ...cur, browserOpen: true, active: "browser" };
    });
  }, []);

  const ideToggleWorkflow = useCallback(() => {
    setIdeTabs((cur) => {
      if (cur.workflowOpen) {
        // 关闭「工作流」tab：若它正处于激活，回退到最近激活的文件 tab，其次浏览器 tab，否则空态
        let nextActive = cur.active;
        if (cur.active === "workflow") {
          nextActive = cur.files.includes(cur.lastFile) ? cur.lastFile
            : (cur.files[cur.files.length - 1] ?? (cur.browserOpen ? "browser" : ""));
        }
        return { ...cur, workflowOpen: false, active: nextActive };
      }
      return { ...cur, workflowOpen: true, active: "workflow" };
    });
  }, []);

  /** 工作流视图空态「去绑定」：展开设置区并提示在「工作流绑定」区块绑定 */
  const openWorkflowBinding = useCallback(() => {
    setConfigCollapsed(false);
    toast.ok("请在左侧设置区「工作流绑定」中选择要绑定的工作流");
  }, [toast]);

  // IDE 展示区 ↔ 对话区：向左拖对话区变宽、向右拖变窄
  function onIdeChatDividerDown(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    ideResizeDragRef.current = { startX: e.clientX, startWidth: ideChatWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add("agents-resizing");
    setIdeResizing(true);
  }

  function onIdeChatDividerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = ideResizeDragRef.current;
    if (!drag) return;
    const max = Math.max(380, Math.min(760, window.innerWidth * 0.6));
    const next = drag.startWidth - (e.clientX - drag.startX);
    setIdeChatWidth(Math.max(360, Math.min(max, next)));
  }

  function onIdeChatDividerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (!ideResizeDragRef.current) return;
    ideResizeDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    document.body.classList.remove("agents-resizing");
    setIdeResizing(false);
  }

  // 设置/对话列之间的分隔条：子窗口（.float-shell__body--page）内无既有 .agents-detail__divider，
  // 用 startFloatDividerDrag 直接读容器宽做 clamp；主窗口走 onDividerDown/Move/Up（Pointer Events + 既有 body.agents-resizing）
  function startFloatDividerDrag(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const container =
      document.querySelector(".float-shell__body--page") ??
      document.querySelector(".agents-detail__body");
    const panelW = container ? container.getBoundingClientRect().width : 1200;
    const maxCfg = Math.max(200, panelW - 320);
    const startW = configWidth;
    document.body.classList.add("agents-resizing");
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
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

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
  // 全局 Agent 引用（agentref:）：选已有全局 Agent 作为子 Agent，以其自身会话/工作区执行
  const [globalAgents, setGlobalAgents] = useState<Array<{ id: string; name?: string; description?: string }>>([]);
  const [globalAgentsLoaded, setGlobalAgentsLoaded] = useState(false);
  // 「管理」按钮统一进工作台设置对应标签页
  const openSettingsModal = useSettingsModal((s) => s.openModal);
  // 插件工具参数覆盖的展开状态（token -> open）
  const [paramOpen, setParamOpen] = useState<Record<string, boolean>>({});
  // MCP 服务工具列表展开状态（服务 id -> open），默认收起
  const [mcpOpen, setMcpOpen] = useState<Record<string, boolean>>({});
  // 工具白名单分组收起状态（分组 key -> closed），默认全展开，记忆到 localStorage
  const [toolGroupsClosed, setToolGroupsClosed] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem("agents.toolGroupsClosed");
      const arr = raw ? (JSON.parse(raw) as unknown) : null;
      return new Set(Array.isArray(arr) ? arr.filter((k): k is string => typeof k === "string") : []);
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        "agents.toolGroupsClosed",
        JSON.stringify([...toolGroupsClosed]),
      );
    } catch { /* 隐私模式等写入失败时不记忆 */ }
  }, [toolGroupsClosed]);
  const toggleToolGroup = (key: string) => {
    setToolGroupsClosed((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  useEffect(() => {
    void loadSkills();
    void loadKb();
    void loadPlugins();
    void loadMcp();
    void loadSubagents();
  }, [loadSkills, loadKb, loadPlugins, loadMcp, loadSubagents]);

  // 全局 Agent 候选列表：挂载时后台加载一次；失败静默（chips 降级显示 id）
  useEffect(() => {
    let alive = true;
    sendCommand("agent.list", {})
      .then((r) => {
        if (!alive) return;
        const list = Array.isArray(r.agents) ? r.agents : [];
        const agents: Array<{ id: string; name?: string; description?: string }> = [];
        for (const raw of list) {
          const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
          const id = String(item.id ?? "");
          if (!id) continue;
          agents.push({ id, name: String(item.name ?? ""), description: String(item.description ?? "") });
        }
        setGlobalAgents(agents);
      })
      .catch(() => { /* 静默：候选列表为空时按降级态展示 */ })
      .finally(() => { if (alive) setGlobalAgentsLoaded(true); });
    return () => { alive = false; };
  }, []);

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

  // 每次打开 @ 文件菜单都重新拉取工作区条目（同 AgentSidebar 的 workspace.list）：
  // 旧实现用 wsLoaded 只拉一次并永久缓存，会话中新建文件或切换工作区后一直显示「没有匹配」
  const mentionOpenForFile = mention?.trigger === "@";
  useEffect(() => {
    if (!mentionOpenForFile) return;
    let alive = true;
    setWsLoading(true);
    setWsError("");
    const root = doc?.workspace?.trim() || `data/workspaces/agents/${id}`;
    if (wsRootRef.current !== root) {
      // 切换了工作文件夹：先清掉旧目录的条目，避免下拉里短暂出现上一个工作区的文件
      wsRootRef.current = root;
      setWsEntries([]);
    }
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
      })
      .catch((e) => { if (alive) setWsError(errText(e)); })
      .finally(() => { if (alive) setWsLoading(false); });
    return () => { alive = false; };
  }, [mentionOpenForFile, doc?.workspace, id]);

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
  // ---- 历史分页（后端 agent.session limit/before 按需取批）：首屏只拉最近 10 条，
  // 滚到顶再向后端要更早 10 条——传输量随可视量增长（旧版一次性拉全量 ~800KB），
  // 首帧不再被大 JSON 传输阻塞；摘要块恒置顶（isHistorySummary），不参与分页 ----
  const HISTORY_PAGE_SIZE = 10;
  const [histFetched, setHistFetched] = useState(0); // 已取的「最近端」落盘消息条数
  // 与 histFetched 同步的 ref：供 loadAgent 后台校准判断用户是否已向上翻页
  const histFetchedRef = useRef(0);
  const [histTotal, setHistTotal] = useState(0);     // 会话文件消息总数（RPC total）
  const histLoadingRef = useRef(false);
  const prependingRef = useRef(false);
  const pendingJumpRef = useRef("");
  const prevLayoutRef = useRef({ top: 0, h: 0 });
  const isSummary = (m: ChatMessage) => m.role === "assistant" && !!m.isHistorySummary;
  const summaryMsgs = messages.filter(isSummary);
  const normalMsgs = messages.filter((m) => !isSummary(m));
  const hasEarlier = histTotal > histFetched;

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
    // 滚到顶部且还有更早批次 → 向后端请求更早 10 条（滚动锚定由 prependingRef 的 layout effect 完成）
    if (el.scrollTop < 80 && hasEarlier && !histLoadingRef.current) {
      void loadEarlierMessages();
    }
  }

  /** 向前加载更早的一批历史消息（10 条/批，后端 agent.session limit/before 分页）：
   *  prepend 前记录布局，layout effect 恢复视口；失败静默（下次滚动可重试） */
  async function loadEarlierMessages() {
    if (histLoadingRef.current || !hasEarlier || !id) return;
    const el = listRef.current;
    if (!el) return;
    histLoadingRef.current = true;
    prependingRef.current = true;
    prevLayoutRef.current = { top: el.scrollTop, h: el.scrollHeight };
    const before = histFetched;
    try {
      const s = await sendCommand("agent.session", {
        id, session_id: sessionId, limit: HISTORY_PAGE_SIZE, before,
      });
      const older = Array.isArray(s.messages)
        ? (s.messages as Array<Record<string, unknown>>)
          .filter((m) => m && (m.role === "user" || m.role === "assistant"))
          .map((m, mi) => mapHistoryMessage(m, before + mi, sessionId))
        : [];
      if (older.length) setMessages((prev) => [...older, ...prev]);
      setHistFetched(before + HISTORY_PAGE_SIZE);
      histFetchedRef.current = before + HISTORY_PAGE_SIZE;
      if (typeof s.total === "number") setHistTotal(s.total);
    } catch {
      /* 请求失败：撤销锚定标记，保持可重试 */
      prependingRef.current = false;
    } finally {
      histLoadingRef.current = false;
    }
  }

  // prepend 渲染完成后：滚动锚定（保持视口不动）+ 目录重算 + 延迟的目录跳转
  useLayoutEffect(() => {
    if (!prependingRef.current) return;
    prependingRef.current = false;
    const el = listRef.current;
    if (!el) return;
    const delta = el.scrollHeight - prevLayoutRef.current.h;
    el.scrollTop = prevLayoutRef.current.top + delta;
    // 程序化 scrollTop 调整会再触发一次 scroll 事件：同步跟随判定基准，避免误判用户意图
    prevScrollTopRef.current = el.scrollTop;
    prevScrollHeightRef.current = el.scrollHeight;
    scheduleOutlineActive();
    if (pendingJumpRef.current) {
      const mid = pendingJumpRef.current;
      const target = el.querySelector<HTMLElement>(`[data-mid="${mid}"]`);
      if (target) {
        pendingJumpRef.current = "";
        const top = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
        el.scrollTo({ top: Math.max(0, top - 12), behavior: "smooth" });
      }
      // 未找到：保留 pending，下一次更早批次加载完成后重试（批次耗尽则静默放弃）
    }
  }, [histFetched]);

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
    // 存在非空文本选区 = 复制刚完成（松手落在刻度上）：让路不跳转，保留选区
    if (window.getSelection()?.toString().trim()) return;
    const box = listRef.current;
    // 目标尚未取回（在更早的未加载批次）→ 挂起跳转并逐批向后端加载，
    // layout effect 渲染完成后定位
    if (!normalMsgs.some((m) => m.id === mid)) {
      nearBottomRef.current = false;
      setAtBottom(false);
      pendingJumpRef.current = mid;
      if (hasEarlier) {
        prependingRef.current = true;
        void loadEarlierMessages();
      }
      return;
    }
    const target = box?.querySelector<HTMLElement>(`[data-mid="${mid}"]`);
    if (!box || !target) return;
    nearBottomRef.current = false;
    setAtBottom(false);
    const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    box.scrollTo({ top: Math.max(0, top - 12), behavior: "smooth" });
  }

  // 悬停展开/收起：留 120ms 关闭延迟，鼠标从刻度移入浮层不会闪断
  function openOutline() {
    // 按住鼠标拖选文本期间不展开（选区守卫在 jumpToMessage）
    if (outlinePressedRef.current) return;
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

  // 思考块 / 历史摘要块内层滚动器（max-height:180px）滚到边界时，把手动滚动链
  // 转交给外层对话区：否则滚轮被内层小视口「截胡」，思考内容长时用户滑到底部
  // 就无法继续向下看后续对话内容（视觉上「卡在输出框底部」）
  useEffect(() => {
    const box = listRef.current;
    if (!box) return;
    box.querySelectorAll<HTMLElement>(".agents-thinking__body").forEach((el) => {
      if (el.dataset.wheelBridge === "1") return;
      el.dataset.wheelBridge = "1";
      el.addEventListener("wheel", (e: WheelEvent) => {
        const list = listRef.current;
        if (!list) return;
        const atTop = el.scrollTop <= 0;
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
        // 已在顶继续上滚 / 已在底继续下滚 → 内层不再消费，剩余量给外层对话区
        if ((atTop && e.deltaY < 0) || (atBottom && e.deltaY > 0)) {
          e.preventDefault();
          list.scrollTop += e.deltaY;
        }
      }, { passive: false });
    });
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

  // + 菜单：点击外部 / Esc 关闭；打开时清空搜索词并聚焦搜索框
  useEffect(() => {
    if (!plusOpen) {
      setPlusQuery("");
      return;
    }
    const timer = window.setTimeout(() => plusSearchRef.current?.focus(), 0);
    const onDown = (e: MouseEvent) => {
      if (!plusWrapRef.current?.contains(e.target as Node)) setPlusOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPlusOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [plusOpen]);

  // 模式菜单：点击外部 / Esc 关闭（点胶囊本身不关，交由 click 切换）
  useEffect(() => {
    if (!modeMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!modeWrapRef.current?.contains(target) && !modeMenuRef.current?.contains(target)) {
        setModeMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModeMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [modeMenuOpen]);

  /** + 菜单：插入 / 唤起技能选择 */
  function startSkillMention() {
    setPlusOpen(false);
    inputRef.current?.focus();
    inputRef.current?.insertText("/");
  }

  /** + 菜单：点击已挂载技能 → 光标处插入技能胶囊 */
  function pickPlusSkill(skill: { id: string; name: string }) {
    setPlusOpen(false);
    inputRef.current?.insertSkillAtCaret({ id: skill.id, name: skill.name });
  }

  /** + 菜单：勾选/取消 MCP 服务（启用其全部工具 / 移除全部工具），菜单保持打开可连续勾选 */
  async function togglePlusMcp(server: McpServer, checked: boolean) {
    if (plusMcpBusy) return;
    setPlusMcpBusy(server.id);
    try {
      await toggleMcpServer(server, checked);
    } finally {
      setPlusMcpBusy("");
    }
  }

  function changeChatMode(next: ChatMode) {
    setChatMode(next);
    setModelOpen(false);
    // 同步到档案 JSON（mode），按 Agent 分别持久化，重启/切换后可恢复
    patch({ mode: next });
  }

  /** localStorage 不可用时跳过确认，避免挡住切换 */
  function modeConfirmed(target: ChatMode): boolean {
    try {
      const key = target === "full" ? FULL_MODE_CONFIRM_KEY : AUTO_MODE_CONFIRM_KEY;
      return window.localStorage.getItem(key) === "1";
    } catch {
      return true;
    }
  }

  /** 胶囊 / 菜单选中：首次切 auto / full 先弹轻确认；切手动直接生效 */
  function selectChatMode(next: ChatMode) {
    if (next === chatMode) {
      setModeMenuOpen(false);
      return;
    }
    if (next !== "manual" && !modeConfirmed(next)) {
      setModeMenuOpen(false);
      setModeConfirmTarget(next);
      setModeConfirmOpen(true);
      return;
    }
    changeChatMode(next);
    setModeMenuOpen(false);
  }

  function confirmMode() {
    const target = modeConfirmTarget;
    setModeConfirmOpen(false);
    setModeConfirmTarget(null);
    if (target === null) return;
    try {
      window.localStorage.setItem(
        target === "full" ? FULL_MODE_CONFIRM_KEY : AUTO_MODE_CONFIRM_KEY,
        "1",
      );
    } catch {
      // 标记持久化失败不影响本次切换
    }
    changeChatMode(target);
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
    // 仅把状态从 pending 翻成 approved/rejected，不再做单卡 2.6s 自动移除：
    // 已处理项统一折叠进输入框上方的聚合行（approvalsExpanded 展开看明细）。
    // 旧实现既做 2.6s 移除、又被 liveRun 快照回放整体覆盖，卡片会「移除后复活」并满屏滞留
    setApprovals((cur) => cur.map((a) => (
      a.pending_id === pendingId
        ? { ...a, status: approved ? "approved" : "rejected" }
        : a
    )));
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

  // ---- Agent 反问（ask_user）作答：提交文本 = 已勾选选项（换行分隔）+ 自由输入（追加末行）----
  /** 多选题：切换某选项的勾选状态 */
  function toggleQuestionPicked(pendingId: string, opt: string) {
    setQuestionPicked((cur) => {
      const curSet = cur[pendingId] ?? new Set<string>();
      const next = new Set(curSet);
      if (next.has(opt)) next.delete(opt);
      else next.add(opt);
      return { ...cur, [pendingId]: next };
    });
  }

  /** 组合提交：勾选选项（换行分隔）+ 自由输入（追加末行；都没勾选时就是输入文本） */
  async function submitQuestionCombo(
    item: LiveQuestion,
    picked: string[],
    freeText: string,
  ) {
    const base = picked.length > 0 ? picked.join("\n") : "";
    const trimmed = freeText.trim();
    const answer = base ? (trimmed ? `${base}\n${trimmed}` : base) : trimmed;
    if (!answer) return; // 无勾选也无输入：不可提交（避免空 answer 打后端）
    // 组合提交只带 answer；纯选项点选（单选即提交）由 resolveQuestion 带 chosen_option
    void resolveQuestion(item, answer);
  }

  async function resolveQuestion(item: LiveQuestion, answer: string, chosenOption?: string) {
    if (resolvingQuestion || item.status !== "pending") return;
    setResolvingQuestion(item.pending_id);
    try {
      await sendCommand("agent.ask_user.resolve", {
        pending_id: item.pending_id,
        answer,
        ...(chosenOption ? { chosen_option: chosenOption } : {}),
      }, 10000);
      // 提交成功后本地翻状态（防双点：提交中置灰；resolved 事件到达再补 answer）
      setQuestions((cur) => cur.map((q) => (
        q.pending_id === item.pending_id
          ? { ...q, status: "answered", answer, chosen_option: chosenOption }
          : q
      )));
    } catch (e) {
      setChatError(errText(e));
    } finally {
      setResolvingQuestion("");
    }
  }

  /** Agent 任意步骤暂停确认：chosen_option 传 __stop__ 表示放弃；其余视为继续 */
  async function resolveInterrupt(item: LiveInterrupt, chosenOption: string, answer?: string) {
    if (resolvingInterrupt || item.status !== "pending") return;
    setResolvingInterrupt(item.pending_id);
    try {
      await sendCommand("agent.chat.interrupt.resolve", {
        pending_id: item.pending_id,
        request_id: item.request_id,
        chosen_option: chosenOption,
        ...(answer ? { answer } : {}),
      }, 10000);
      // 提交成功后本地翻状态（防双点；resolved 事件到达再补 answer）
      setInterrupts((cur) => cur.map((x) => (
        x.pending_id === item.pending_id
          ? {
              ...x,
              status: chosenOption === "__stop__" ? "stopped" : "resumed",
              chosen_option: chosenOption,
              answer,
            }
          : x
      )));
    } catch (e) {
      setChatError(errText(e));
    } finally {
      setResolvingInterrupt("");
    }
  }

  // 审批 / 反问列表清空（运行结束 / 切换 Agent）时收起聚合行，避免残留展开态
  useEffect(() => {
    if (approvals.length === 0) setApprovalsExpanded(false);
  }, [approvals.length]);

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

  /** 后端落盘消息 → 前端 ChatMessage（附件解析 + work.detail 映射为默认折叠时间线）。
   *  globalIdx 为消息在会话文件中的全局下标，保证跨批次（后端分页）key 不碰撞 */
  function mapHistoryMessage(m: Record<string, unknown>, globalIdx: number, sid: string): ChatMessage {
    const role = m.role as "user" | "assistant";
    // 用户气泡的附件由缩略图 / 文件名呈现，正文里的 "[附件：...]" 标记不展示
    const raw = String(m.content ?? "");
    const { text: content, names: markNames } = role === "user"
      ? splitAttachmentMark(raw)
      : { text: raw, names: [] };
    const base: ChatMessage = {
      id: `history-${sid}-${globalIdx}`,
      role,
      content,
    };
    const ts = m.ts ? String(m.ts) : undefined;
    if (ts) base.sentAt = ts;
    // 报错轮标记：后端把 error_code 落盘在助手消息上，供「继续」恢复入口渲染
    const ec = m.error_code ? String(m.error_code) : undefined;
    if (ec && role === "assistant") base.errorCode = ec;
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
              && ["thinking", "tool", "text", "question"].includes(String(d.kind)),
          )
        : undefined;
      if (detail && detail.length > 0) {
        const timeline: TimelineItem[] = [];
        for (let i = 0; i < detail.length; i++) {
          const d = detail[i]!;
          const key = `h-${sid}-${globalIdx}-${i}`;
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
          } else if (d.kind === "question") {
            // 反问明细：历史回看产出的问答折叠块（选项 / 用户答案 / 状态）
            const qStatus = d.status === "answered" || d.status === "timeout"
              || d.status === "cancelled"
              ? d.status : "running";
            timeline.push({
              kind: "question", key, round,
              prompt: d.prompt ?? "",
              options: Array.isArray(d.options)
                ? d.options.map((o) => String(o)).filter(Boolean)
                : undefined,
              multi: d.multi,
              status: qStatus,
              answer: d.answer,
              chosen_option: d.chosen_option,
              durationMs: d.duration_ms,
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
  }

  /** 历史消息 + 进行中运行快照的实时消息（冷加载与热缓存命中复用）：
   *  该 Agent 有进行中的对话时，既保留之前轮次，又接回离开期间流过的那一轮 */
  function withLiveMessages(historyMsgs: ChatMessage[], agentId: string, sid: string): ChatMessage[] {
    const live = useLiveRun.getState().byAgent(agentId);
    // 工作流驱动的运行：历史 + 快照里的实时正文/思考/工具时间线（结束后不再拼接，
    // 改由落盘历史渲染，避免与已保存的同一轮重复）
    const wf = useLiveRun.getState().wfByAgent(agentId);
    const wfLive = wf && !wf.ended
      && (wf.session_id ? wf.session_id === sid : sid === "main")
      ? wf : null;
    if (!live || !live.streaming) {
      return wfLive ? [...historyMsgs, {
        id: `stream-${wfLive.request_id}`,
        role: "assistant" as const,
        content: wfLive.content,
        streaming: true,
        status: wfLive.status || undefined,
        timeline: wfLive.timeline,
        expanded: wfLive.expanded,
      }] : historyMsgs;
    }
    const uid = `user-${live.request_id}`;
    const aid = `stream-${live.request_id}`;
    return [...historyMsgs, {
      id: uid, role: "user" as const, content: live.user_message,
      sentAt: live.sent_at, attachmentNames: live.attachment_names,
      attachPaths: live.attachment_paths,
    }, {
      id: aid, role: "assistant" as const, content: live.content,
      streaming: live.streaming, status: live.status || undefined,
      timeline: live.timeline, expanded: live.expanded,
    }];
  }

  /** 当前会话是否有进行中的运行（页面发送或工作流驱动，未结束） */
  function hasActiveRun(agentId: string, sid: string): boolean {
    const st = useLiveRun.getState();
    const pageRun = st.byAgent(agentId);
    if (pageRun && !pageRun.ended) return true;
    const wf = st.wfByAgent(agentId);
    return !!(wf && !wf.ended && (wf.session_id ? wf.session_id === sid : sid === "main"));
  }

  // 请求序号守卫：快速切换会话或重复触发 loadAgent 时，旧响应不得覆盖新状态
  const loadSeqRef = useRef(0);

  const loadAgent = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    // 刚结束的一轮（liveRun 快照 ended 但尚未 remove）触发的重载：不能用旧缓存先渲染，
    // 否则会话会短暂回退到上一轮；这种情况等 agent.session 拉取最新历史。
    const liveState = useLiveRun.getState();
    const pageEnded = !!liveState.byAgent(id)?.ended;
    const wfSnap = liveState.wfByAgent(id);
    const wfEnded = !!(wfSnap && wfSnap.ended
      && (wfSnap.session_id ? wfSnap.session_id === sessionId : sessionId === "main"));
    // 热缓存命中：立即用缓存历史秒显（消息骨架不再出现），随后后台静默校准
    const cached = (pageEnded || wfEnded) ? null : getAgentSessionCache(id, sessionId);
    if (cached) {
      setHistTotal(cached.total);
      setHistFetched(cached.fetched);
      histFetchedRef.current = cached.fetched;
      setSessionTitle(cached.title);
      forceScrollRef.current = true;
      setMessages(withLiveMessages(cached.messages as unknown as ChatMessage[], id, sessionId));
    }
    // A3：浮窗里把 handoff 快照取数与 agent.get / agent.usage 并行发起（互不依赖），
    // 命中时尽早结束骨架，新浮窗的「正在载入对话」观感趋近于零
    const handoffPromise: Promise<Record<string, unknown> | null> = isFloatWindow
      ? (async () => {
        try {
          const hr = await sendCommand("float.handoff", { key: agentFloatKey }, 3000);
          const h = (hr as { handoff?: unknown } | null)?.handoff;
          if (h && typeof h === "object" && Array.isArray((h as { messages?: unknown }).messages)) {
            return h as Record<string, unknown>;
          }
        } catch { /* 桥接未就绪 / 快照已取出或 TTL 过期 → 走常规加载 */ }
        return null;
      })()
      : Promise.resolve(null);
    // 首屏只取最近 HISTORY_PAGE_SIZE 条（后端分页），传输量从全量降到一窗，
    // 更早消息滚到顶时经 loadEarlierMessages 按需拉取；与 agent.get 并行发起缩短首帧，
    // 先挂 catch 防止浮窗 handoff 提前 return 时出现未处理拒绝
    const sessionPromise = sendCommand("agent.session", {
      id, session_id: sessionId, limit: HISTORY_PAGE_SIZE,
    });
    sessionPromise.catch(() => {});
    try {
      const r = await sendCommand("agent.get", { id });
      if (seq !== loadSeqRef.current) return;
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
      // agent.usage（扫描全部工作流 JSON）移出阻塞首帧的 await 链：后台异步加载引用统计，
      // 失败静默（references 保持空/旧值），不影响页面与 loading
      void sendCommand("agent.usage", { id }).then((u) => {
        if (seq !== loadSeqRef.current) return;
        setReferences(Array.isArray(u.references)
          ? (u.references as AgentReference[]).filter((x) => x && x.workflow_id)
          : []);
      }).catch(() => {});
      // 浮窗快路径（A2）：浮窗 sessionId 已按 ?session= 初始化为主窗口活跃会话，
      // handoff 快照会话命中即直接复用，跳过冗余的 agent.session 首屏拉取（独立 JS 实例
      // 无需再拉同一份最近 10 条），且非 main 会话不再被静默丢弃、两窗会话天然一致
      if (isFloatWindow) {
        const raw = await handoffPromise;
        if (seq !== loadSeqRef.current) return;
        if (raw) {
          const handoff = raw as {
            session_id?: string; messages?: ChatMessage[];
            total?: number; fetched?: number; title?: string;
          };
          if ((handoff.session_id ?? "main") === sessionId) {
            const msgs = handoff.messages ?? [];
            const hFetched = typeof handoff.fetched === "number" ? handoff.fetched : msgs.length;
            forceScrollRef.current = true;
            setSessionTitle(typeof handoff.title === "string" ? handoff.title : "");
            setHistTotal(typeof handoff.total === "number" ? handoff.total : msgs.length);
            setHistFetched(hFetched);
            histFetchedRef.current = hFetched;
            setMessages(msgs);
            return; // finally 收尾 setLoading(false)
          }
        }
      }
      let s: Record<string, unknown>;
      try {
        s = await sessionPromise;
      } catch (e) {
        if (seq !== loadSeqRef.current) return;
        // 命中缓存时后台校准失败静默：保留已渲染的缓存内容，不报错
        if (cached) return;
        throw e;
      }
      if (seq !== loadSeqRef.current) return;
      // 热缓存命中的后台校准：用户已向上翻页（fetched > 10）或正在发送/流式 → 丢弃本次结果，
      // 避免覆盖已加载的更早消息或打断运行态
      if (cached && (histFetchedRef.current > HISTORY_PAGE_SIZE || hasActiveRun(id, sessionId))) return;
      // 面板左上角标题与会话列表同源：命名/首条消息标题，空则回落固定文案
      setSessionTitle(typeof s.title === "string" ? s.title : "");
      // 冷加载/载入历史会话时强制跟随到底；热缓存后台校准保持当前滚动位置（不强制滚底）
      if (!cached) forceScrollRef.current = true;
      const total = typeof s.total === "number"
        ? s.total
        : (Array.isArray(s.messages) ? s.messages.length : 0);
      // 首屏批次覆盖 [total - 首屏条数, total)：全局下标据此保证 key 稳定唯一
      const startIdx = total - Math.min(HISTORY_PAGE_SIZE, total);
      const historyMsgs = Array.isArray(s.messages)
        ? (s.messages as Array<Record<string, unknown>>)
          .filter((m) => m && (m.role === "user" || m.role === "assistant"))
          .map((m, mi) => mapHistoryMessage(m, startIdx + mi, sessionId))
        : [];
      // 已取（最近端）条数与总数：驱动「向上加载更早」的可用性与占位条；
      // 载入（新）会话时回到最小批次，向上滚动经后端分页逐批加载更早消息
      setHistFetched(historyMsgs.length);
      histFetchedRef.current = historyMsgs.length;
      setHistTotal(total);
      // 压缩摘要：历史过长时后端会把早期对话压成摘要，置顶渲染为可折叠块
      const sSummary = String((s as Record<string, unknown>).summary ?? "").trim();
      if (sSummary) {
        historyMsgs.unshift({
          id: "history-summary", role: "assistant",
          content: sSummary, isHistorySummary: true,
        });
      }
      // 历史 + 应用级快照里的实时消息一起渲染（合并逻辑见 withLiveMessages）
      setMessages(withLiveMessages(historyMsgs, id, sessionId));
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(`读取 Agent 失败：${errText(e)}`);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [id, sessionId, isFloatWindow, agentFloatKey]);

  useEffect(() => { void loadAgent(); }, [loadAgent]);
  // 供常驻事件处理器调用最新版 loadAgent（避免把不稳定的回调塞进 effect 依赖）
  const loadAgentRef = useRef(loadAgent);
  loadAgentRef.current = loadAgent;

  // A1：会话快照缓存——对话空闲时按 agentId 写入，标签栏拖出 Agent（DetachableTab）等
  // 任意脱离入口据此附加 handoff/session；一旦出现进行中流式立即清掉，
  // 避免把"流式前"的旧消息搬进新浮窗（流式中一律让浮窗走常规加载 + liveRun 续接）
  const agentStreaming = useLiveRun((s) =>
    Object.values(s.runs).some((r) => r.agent_id === id && r.streaming && !r.ended));
  useEffect(() => {
    if (!id) return;
    if (loading || !doc || sending || stopping || agentStreaming) {
      clearAgentSessionSnapshot(id);
      return;
    }
    setAgentSessionSnapshot({
      agent_id: id,
      session_id: sessionId,
      messages: messages as unknown as Record<string, unknown>[],
      total: histTotal,
      fetched: histFetched,
      title: sessionTitle,
    });
  }, [id, doc, loading, sending, stopping, agentStreaming, sessionId, messages, histTotal, histFetched, sessionTitle]);

  // 会话热缓存回写：空闲态（非加载/非发送/非停止/无进行中流式）持续回写，供再次进入秒显；
  // 只存历史消息（过滤 streaming 占位）；条件不满足时直接 return，不清空已有缓存
  useEffect(() => {
    if (!id || !doc || loading || sending || stopping || agentStreaming) return;
    const historyOnly = messages.filter((m) => !m.streaming);
    setAgentSessionCache({
      agent_id: id,
      session_id: sessionId,
      messages: historyOnly as unknown as Record<string, unknown>[],
      total: histTotal,
      fetched: histFetched,
      title: sessionTitle,
    });
  }, [id, doc, loading, sending, stopping, agentStreaming, sessionId, messages, histTotal, histFetched, sessionTitle]);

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
        // 当前 Agent 没有运行时快照：清掉可能残留的发送/停止/审批/反问状态，
        // 否则另一个 Agent 的运行会让本页误显示「正在调用工具并生成回复…」
        setSending(false);
        setStopping(false);
        setApprovals([]);
        setQuestions([]);
        setInterrupts([]);
        setQuestionsExpanded(false);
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
        setApprovals([]);
        setQuestions([]);
        setInterrupts([]);
        setQuestionsExpanded(false);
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
        // 还原反问聚合（liveRun 快照按 pending_id 去重 upsert，此处整体覆盖即可）
        setQuestions(r.questions.map((q) => ({
          pending_id: q.pending_id,
          request_id: rid,
          tool_call_id: q.tool_call_id,
          question: {
            prompt: q.question.prompt,
            options: q.question.options,
            multi: q.question.multi,
            allow_input: q.question.allow_input,
          },
          status: q.status,
          answer: q.answer,
          chosen_option: q.chosen_option,
          ts: q.ts,
        })));
        // 还原暂停聚合（liveRun 快照按 pending_id 去重 upsert，此处整体覆盖即可）
        setInterrupts(r.interrupts.map((x) => ({
          pending_id: x.pending_id,
          request_id: rid,
          tool_call_id: x.tool_call_id,
          reason: x.reason,
          options: x.options,
          status: x.status,
          answer: x.answer,
          chosen_option: x.chosen_option,
          ts: x.ts,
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
    // 与后端 agent_chat_service.agent_browser_tab 同规则：绑定私有 profile 时标签键带 ·<profile> 后缀
    const profileSuffix = (doc?.browser_profile_id && doc.browser_profile_id !== "shared") ? doc.browser_profile_id : "";
    const agentTabName = `Agent-${id.slice(0, 8)}`;
    const agentTabId = profileSuffix ? `浏览器::${agentTabName}·${profileSuffix}` : `浏览器::${agentTabName}`;
    let stopped = false;
    let timer: number | null = null;

    const ensureTab = (url?: string) => {
      const st = useBrowserStore.getState();
      if (url && url !== "about:blank" && !/chrome-error|error/i.test(url)) {
        // 后台创建/同步 Agent 专属标签，不抢全局 activeId：
        // 顶栏「浏览器」入口跟随 activeId，不能被 Agent 页改写，否则用户回来会落到 Agent 标签
        st.ensureTab("浏览器", agentTabName, url, profileSuffix || undefined);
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
  }, [id, doc?.browser_profile_id]);

  // IDE 联动：Agent 调用 browser_* → 自动打开/激活浏览器 tab；
  // read_file / write_file → 自动打开/激活对应文件 tab；write_file 完成后刷新预览
  useEffect(() => {
    if (!id || !ideActive) return;
    const onStep = (p: Record<string, unknown>) => {
      if (String(p.agent_id ?? "") !== id) return;
      const ev = String(p.event ?? "");
      if (ev !== "tool_start" && ev !== "tool_end") return;
      const name = String(p.name ?? "");
      const base = name.includes(":") ? name.split(":").pop()! : name;
      if (base.startsWith("browser_")) {
        // browser_close 是收尾动作，不该反过来把浏览器面板拉到前台
        if (ev === "tool_start" && base !== "browser_close") {
          setIdeTabs((cur) => ({ ...cur, browserOpen: true, active: "browser" }));
        }
        return;
      }
      if (base !== "read_file" && base !== "write_file") return;
      const args = (p.args && typeof p.args === "object" ? p.args : {}) as Record<string, unknown>;
      const rel = normalizeWorkspaceRelPath(typeof args.path === "string" ? args.path : "", ideRootAbsRef.current);
      if (!rel) return;
      if (ev === "tool_start") {
        setIdeTabs((cur) => ({
          ...cur,
          files: cur.files.includes(rel) ? cur.files : [...cur.files, rel],
          active: rel,
          lastFile: rel,
          writingPath: base === "write_file" ? rel : cur.writingPath,
        }));
        return;
      }
      if (base === "write_file") {
        if (p.error || p.denied) {
          setIdeTabs((cur) => (cur.writingPath === rel ? { ...cur, writingPath: "" } : cur));
          return;
        }
        setIdeTabs((cur) => ({
          ...cur,
          writingPath: cur.writingPath === rel ? "" : cur.writingPath,
          reloadTick: cur.files.includes(rel) ? cur.reloadTick + 1 : cur.reloadTick,
        }));
      }
    };
    const unsubs = [subscribeEvent("agent.chat.step", onStep)];
    const clearWriting = (p: Record<string, unknown>) => {
      if (String(p.agent_id ?? "") !== id) return;
      setIdeTabs((cur) => (cur.writingPath ? { ...cur, writingPath: "" } : cur));
    };
    unsubs.push(subscribeEvent("agent.chat.done", clearWriting));
    unsubs.push(subscribeEvent("agent.chat.error", clearWriting));
    unsubs.push(subscribeEvent("agent.chat.cancelled", clearWriting));
    return () => { unsubs.forEach((fn) => fn()); };
  }, [id, ideActive]);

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
        const r = await sendCommand("llm.get", {});
        if (canceled) return;
        const cfg = (r.config && typeof r.config === "object"
          ? r.config
          : {}) as Record<string, unknown>;
        const realModel = String(cfg.model ?? "").trim();
        setModel(realModel);
        setModelDisplay(String(cfg.model_display ?? realModel).trim() || realModel);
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

  // 把队列快照写回输入区：输入非空时末尾加换行追加，恢复附件/技能/文件后聚焦编辑器
  function restoreQueued(q: QueuedMessage) {
    setInput((cur) => (cur ? `${cur}\n${q.content}` : q.content));
    if (q.attachments.length) setAttachments((cur) => [...cur, ...q.attachments]);
    if (q.skills.length) setPickedSkillIds((cur) => new Set([...cur, ...q.skills]));
    if (q.files.length) setPickedFiles((cur) => [...new Set([...cur, ...q.files])]);
    inputRef.current?.focus();
  }

  // 用户入口层：运行中按发送走入队（不发 RPC），空闲时交给 doSend 执行层
  async function send() {
    const content = input.trim();
    // 允许纯附件（如只发图片）：有文本或有附件即可发送
    if ((!content && attachments.length === 0) || uploading || !doc) return;
    if (sending || stopping) {
      if (content || attachments.length) {
        const q: QueuedMessage = {
          content,
          attachments: [...attachments],
          skills: [...pickedSkillIds],
          files: [...pickedFiles],
        };
        const next = [...queuedMsgsRef.current, q];
        if (next.length > _MAX_QUEUED) {
          // 队列已满：本条不入队并提示，内容保留在输入区不丢失
          toast.info(`队列已满（最多 ${_MAX_QUEUED} 条），这条未入队`);
          return;
        }
        queuedMsgsRef.current = next;
        setQueuedMsgs(next);
        // 清空输入区（RichComposer 以 value 变化重写 DOM）
        setInput("");
        setAttachments([]);
        setPickedFiles([]);
        setPickedSkillIds(new Set());
        setMention(null);
        setMentionIndex(0);
      }
      return;
    }
    void doSend(content, {
      attachments,
      skills: [...pickedSkillIds],
      files: pickedFiles,
    });
  }

  // 执行层（无条件发 RPC，不走入队分支）：快照直接传参，避免闭包读到过期 state
  async function doSend(
    content: string,
    ctx: { attachments: AgentUploadFile[]; skills: string[]; files: string[] },
    resume = false,
  ) {
    if (!doc) return;
    // 同步互斥：防止同一渲染周期内二次调用（Enter 双击 / IME 确认等）
    if (sendingLockRef.current) return;
    sendingLockRef.current = true;
    setApprovals([]);
    setQuestions([]);
    setInterrupts([]);
    setQuestionsExpanded(false);
    const sentAttachments = ctx.attachments;
    // 技能胶囊已在输入框里，发送时把其 id 走请求级 skills 通道（后端仅本轮并入挂载集）；
    // 正文里的「【技能：名称】」由 RichComposer 序列化而来，随消息进入对话
    const sentSkills = ctx.skills;
    const sentFiles = ctx.files;
    const requestId = genId();
    stopRidRef.current = requestId;
    // 登记到应用级 in-flight：切走再回来时可据此接回（features/agent/liveAgentRun）
    useLiveAgentRun.getState().mark(id, requestId);
    // 同时在应用级快照里开一条运行：AppShell 常驻把 agent.chat.* 聚合进去，
    // 即使本页卸载，切走期间的内容也不会丢（features/agent/liveRun）
    useLiveRun.getState().start({
      agent_id: id,
      request_id: requestId,
      // 续跑轮不新增用户气泡：用户提问在检查点里，这里只挂一条运行中的助手消息
      user_message: resume ? "" : content,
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
      // 续跑轮不追加用户气泡（提问已在历史里），只挂占位助手消息
      const userBubble = resume
        ? []
        : [{
            id: `user-${requestId}`,
            role: "user" as const,
            content,
            sentAt: new Date().toISOString(),
            attachmentNames: sentAttachments.length
              ? sentAttachments.map((a) => a.name)
              : undefined,
            attachPaths: sentAttachments.length
              ? sentAttachments.map((a) => a.path)
              : undefined,
          }];
      return [...rest, ...userBubble, {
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
            // 与该 Agent 的 native 会话键保持一致（浏览器::Agent-<aid 前 8 位>[·profile]），按 Agent 隔离
            const agentProfile = doc?.browser_profile_id && doc.browser_profile_id !== "shared" ? doc.browser_profile_id : "";
            st.ensureTab("浏览器", `Agent-${id.slice(0, 8)}`, url, agentProfile || undefined);
            st.syncTabUrl(agentBrowserTabId(id, agentProfile), url);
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
          // Agent 主动关闭页面：宿主已由 browser_close 释放，这里同步收起工作区里
          // 那个已失效的 Agent 浏览器标签（只清前端标签，不再发 browser.close）
          const closeBase = toolName.includes(":") ? toolName.split(":").pop()! : toolName;
          if (closeBase === "browser_close" && !p.error && !p.denied) {
            const agentProfile = doc?.browser_profile_id && doc.browser_profile_id !== "shared" ? doc.browser_profile_id : "";
            useBrowserStore.getState().closeTab(agentBrowserTabId(id, agentProfile));
          }
        } else if (event === "model_retry") {
          // 模型调用瞬态错误自动重试：把转圈提示换成「正在重试」，让用户知情而非干等
          const attempt = Number(p.attempt ?? 1);
          const reason = p.reason ? String(p.reason) : "";
          streamStatusRef.current = reason
            ? `连接中断，正在重试（第 ${attempt} 次）：${reason}`
            : `连接中断，正在重试（第 ${attempt} 次）…`;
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
      // Agent 反问（ask_user）：镜像 approvals 的事件订阅（仅接本次发送）
      subscribeEvent("agent.chat.ask_user_request", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        const pendingId = String(p.pending_id ?? "");
        if (!pendingId) return;
        const qRaw = p.question && typeof p.question === "object" ? p.question : {};
        const q = qRaw as Record<string, unknown>;
        setQuestions((cur) => [...cur.filter((x) => x.pending_id !== pendingId), {
          pending_id: pendingId,
          request_id: requestId,
          tool_call_id: p.tool_call_id ? String(p.tool_call_id) : undefined,
          question: {
            prompt: String(q.prompt ?? ""),
            options: Array.isArray(q.options)
              ? q.options.map((o) => String(o)).filter(Boolean)
              : [],
            multi: Boolean(q.multi),
            allow_input: q.allow_input !== false,
          },
          status: "pending",
          ts: p.ts ? String(p.ts) : undefined,
        }]);
        streamStatusRef.current = "等待你回答 Agent 的反问…";
        scheduleFlush();
      }),
      subscribeEvent("agent.chat.ask_user_resolved", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        const pendingId = String(p.pending_id ?? "");
        const qStatus = p.status === "answered" || p.status === "timeout"
          ? p.status : "cancelled";
        // 补翻状态与答案（本地提交时已先行翻为 answered，此处以事件为准合并）
        setQuestions((cur) => cur.map((x) => (
          x.pending_id === pendingId
            ? {
                ...x,
                status: qStatus,
                answer: p.answer ? String(p.answer) : x.answer,
                chosen_option: p.chosen_option ? String(p.chosen_option) : x.chosen_option,
              }
            : x
        )));
      }),
      // Agent 任意步骤暂停（interrupt）：镜像 approvals 的事件订阅（仅接本次发送）
      subscribeEvent("agent.chat.interrupt_request", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        const pendingId = String(p.pending_id ?? "");
        if (!pendingId) return;
        setInterrupts((cur) => [...cur.filter((x) => x.pending_id !== pendingId), {
          pending_id: pendingId,
          request_id: requestId,
          tool_call_id: p.tool_call_id ? String(p.tool_call_id) : undefined,
          reason: String(p.reason ?? ""),
          options: Array.isArray(p.options)
            ? p.options.map((o: unknown) => String(o)).filter(Boolean)
            : [],
          status: "pending",
          ts: p.ts ? String(p.ts) : undefined,
        }]);
        const waiting = findRunningTool("builtin:interrupt");
        if (waiting && waiting.tool.status === "running") {
          waiting.tool.status = "waiting";
        }
        streamStatusRef.current = "Agent 请求在任意步骤暂停，等待你确认…";
        scheduleFlush();
      }),
      subscribeEvent("agent.chat.interrupt_resolved", (p) => {
        if (String(p.request_id ?? "") !== requestId) return;
        const pendingId = String(p.pending_id ?? "");
        const iStatus = p.status === "resumed" || p.status === "stopped"
          || p.status === "timeout" || p.status === "cancelled"
          ? p.status : "cancelled";
        // 补翻状态与答案（本地提交时已先行翻为 resumed/stopped，此处以事件为准合并）
        setInterrupts((cur) => cur.map((x) => (
          x.pending_id === pendingId
            ? {
                ...x,
                status: iStatus,
                answer: p.answer ? String(p.answer) : x.answer,
                chosen_option: p.chosen_option ? String(p.chosen_option) : x.chosen_option,
              }
            : x
        )));
        const decided = findRunningTool("builtin:interrupt");
        if (decided && decided.tool.status === "waiting") {
          decided.tool.status = iStatus === "resumed" ? "running" : "denied";
        }
        streamStatusRef.current = iStatus === "resumed"
          ? "已确认继续，正在执行…" : "已确认暂停/放弃，正在收尾…";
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

    // 队列分流标志：收尾时区分「成功 / 取消 / RPC 抛错」三条路径
    let wasCancelled = false;
    let rpcFailed = false;
    try {
      const r = resume
        ? await sendCommand("agent.chat.resume", {
            id,
            request_id: requestId,
            session_id: sessionId,
          }, rpcTimeoutMs)
        : await sendCommand("agent.chat", {
            id,
            request_id: requestId,
            session_id: sessionId,
            message: content,
            options: {
              mode: chatMode,
              model: chatModel,
              reasoning_effort: chatEffort,
              // 画布模式（未绑定工作流/未勾 canvas 工具时后端自行忽略）
              canvas_mode: ideCanvasMode,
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
      wasCancelled = Boolean((r as { cancelled?: unknown }).cancelled);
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
      rpcFailed = true;
      timelineRef.current.forEach((item) => {
        if (item.kind === "tool" && (item.tool.status === "running" || item.tool.status === "waiting")) {
          item.tool.status = "error";
          item.tool.error = "已中止";
        }
        if (item.kind === "thinking" && !item.finished) item.finished = true;
      });
      flushStream();
      const msg = errText(e);
      const errCode = e instanceof BridgeCommandError ? e.code : "";
      // 报错回填 errorCode → 该消息渲染「继续」恢复入口；
      // 纯前端超时（后端状态未知，可能仍在跑）不回填，避免与残留任务并发
      if (msg === "cmd agent.chat timeout" || errCode === "COMMAND_TIMEOUT") {
        patchStream({ streaming: false });
      } else {
        patchStream({ streaming: false, errorCode: errCode || "AGENT_CHAT_FAILED" });
      }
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
      // 请求异常/取消时后端会清理等待中的审批与反问，前端同步移除失效卡片
      setApprovals((cur) => cur.filter((a) => (
        a.request_id !== requestId || a.status !== "pending"
      )));
      setQuestions((cur) => cur.filter((q) => (
        q.request_id !== requestId || q.status !== "pending"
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
    // 一轮 run 只在收尾处理一次队列：先清 ref 与 state 再分流，防止递归 doSend 里重复取到
    const list = queuedMsgsRef.current;
    if (list.length) {
      const head = list[0];
      const rest = list.slice(1);
      queuedMsgsRef.current = rest;
      setQueuedMsgs(rest);
      if (rpcFailed || wasCancelled) {
        // 出错 / 取消：不自动发，全部按序写回输入区把控制权交还用户（报错沿用 catch 里的 setChatError）
        for (const q of [head, ...rest]) restoreQueued(q);
      } else {
        // 成功结束：自动发队首，rest 留待下一轮收尾再发（doSend 是无条件执行层，不会再走入队分支）
        void doSend(head.content, head);
      }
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
      clearAgentSessionCache(id, sessionId); // 新对话：清掉当前会话热缓存，避免再次进入闪现旧消息
      setMessages([]);
      setHistFetched(0);
      histFetchedRef.current = 0;
      setHistTotal(0); // 会话文件已删，重新从最小批次开始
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
  // 全局 Agent 引用：agentref:<id> 把已有全局 Agent 作为子 Agent（独立会话/工作区）
  const agentRefTokens = doc.tools.filter((t) => t.startsWith("agentref:"));
  const selectedAgentRefIds = new Set(
    agentRefTokens.map((t) => t.slice("agentref:".length)).filter(Boolean),
  );
  // ---- + 菜单：搜索过滤（功能 / 已挂载技能 / MCP 服务 / 知识库） ----
  const plusQ = plusQuery.trim().toLowerCase();
  const plusMatch = (...fields: Array<string | undefined>) =>
    !plusQ || fields.some((f) => (f || "").toLowerCase().includes(plusQ));
  const plusActions: Array<{
    key: string; icon: ReactNode; name: string; desc: string; run: () => void; disabled?: boolean;
  }> = [
    {
      key: "文件", icon: <Paperclip size={13} />, name: "文件",
      desc: "添加图片或文档到本条消息",
      run: () => fileRef.current?.click(),
      disabled: sending || uploading,
    },
    {
      key: "技能", icon: <Wrench size={13} />, name: "技能",
      desc: "插入已挂载的技能",
      run: startSkillMention,
    },
    {
      key: "模型", icon: <Bot size={13} />, name: "模型",
      desc: "选择本会话使用的模型",
      run: () => { setMenuView("root"); setModelOpen(true); },
    },
    {
      key: "推理等级", icon: <Brain size={13} />, name: "推理等级",
      desc: "设置模型的思考深度",
      run: () => { setMenuView("effort"); setModelOpen(true); },
    },
    {
      key: "权限", icon: <ShieldCheck size={13} />, name: "权限",
      desc: `选择审批模式（当前：${currentChatMode.label}）`,
      run: () => {
        setPlusOpen(false);
        if (!modeMenuOpen) setModeMenuOpen(true);
      },
    },
    {
      key: "优化", icon: <Sparkles size={13} />, name: "AI 优化",
      desc: "优化当前提示词",
      run: () => setTaskOptimizeOpen(true),
      disabled: !input.trim() || sending,
    },
    {
      key: "历史", icon: <History size={13} />, name: "历史对话",
      desc: "查看并恢复历史会话",
      run: () => setHistoryOpen(true),
    },
    {
      key: "用量", icon: <Activity size={13} />, name: "用量",
      desc: "查看 Token 消耗统计",
      run: () => setUsageOpen(true),
    },
  ].filter((a) => plusMatch(a.name, a.desc, a.key));
  const plusSkills = skills
    .filter((s) => selectedSkills.has(s.id) && plusMatch(s.name, s.description, s.category, s.id))
    .slice(0, 30);
  const plusMcps = mcpServers.filter((s) => plusMatch(s.name, s.description, s.transport, s.id));
  const plusKbs = kbBases.filter((b) => plusMatch(b.name, b.path, b.id));
  const plusNoMatch = Boolean(plusQ)
    && plusActions.length === 0 && plusSkills.length === 0 && plusMcps.length === 0 && plusKbs.length === 0;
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

  /** 单条消息渲染（摘要块置顶与分页批次共用；key 由调用方 map 传入，index 随 map 传入） */
  const renderMsg = (msg: ChatMessage, idx?: number) => {
    // 报错轮且是该会话最后一条、当前空闲 → 展示「继续」断点恢复入口
    const showContinue = (
      msg.role === "assistant"
      && Boolean(msg.errorCode)
      && !msg.streaming
      && !sending && !stopping
      && idx === normalMsgs.length - 1
    );
    return (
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
            {showContinue ? (
              <button
                type="button"
                className="agents-chat__continue"
                title="从断点继续执行本轮任务"
                onClick={() => void doSend("", { attachments: [], skills: [], files: [] }, true)}
              >
                <Play size={12} /> 继续
              </button>
            ) : null}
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
    );
  };

  return (
    <div className="wf-page agents-detail">
      {/* 子窗口（?float=1）为 Agent 专属窗口：标签栏无导航价值，直接以「设置+对话」开顶 */}
      {isFloatWindow ? null : <AgentTabBar />}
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
      <div className={"agents-detail__body" + (ideActive ? " agents-detail__body--ide" : "")}>
        {isDetachedHost ? null : configCollapsed ? null : (
        <div className="agents-detail__config" style={{ width: configWidth }}>
          {debugMode ? (
            <div className="agents-debug-banner">
              正在调试工作流「{debugWorkflowName || "未命名工作流"}」的 Agent 节点，消息进入该 Agent 主会话；节点运行时复用同一上下文。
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
              默认「手动审批」：命令、写文件与浏览器写操作需确认，读取/查询直接执行；「自动审批」全部直接运行，「自动执行」不弹审批、不再提问，任务直接执行到底。
            </div>
            <div className="wf-agent-tools">
              <div className="wf-agent-tools__group">
                <div
                  className={"wf-agent-tools__title wf-agent-tools__title--toggle" + (toolGroupsClosed.has("builtin") ? " is-closed" : "")}
                  role="button"
                  aria-expanded={!toolGroupsClosed.has("builtin")}
                  onClick={() => toggleToolGroup("builtin")}
                >
                  {toolGroupsClosed.has("builtin") ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  内置工具
                </div>
                {toolGroupsClosed.has("builtin") ? null : BUILTIN_TOOLS.map((tool) => {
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
                <div
                  className={"wf-agent-tools__title wf-agent-tools__title--toggle" + (toolGroupsClosed.has("browser") ? " is-closed" : "")}
                  role="button"
                  aria-expanded={!toolGroupsClosed.has("browser")}
                  onClick={() => toggleToolGroup("browser")}
                >
                  {toolGroupsClosed.has("browser") ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  浏览器工具
                </div>
                {toolGroupsClosed.has("browser") ? null : BROWSER_TOOLS.map((tool) => {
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
              <div className="wf-agent-tools__group">
                <div
                  className={"wf-agent-tools__title wf-agent-tools__title--toggle" + (toolGroupsClosed.has("computer") ? " is-closed" : "")}
                  role="button"
                  aria-expanded={!toolGroupsClosed.has("computer")}
                  onClick={() => toggleToolGroup("computer")}
                >
                  {toolGroupsClosed.has("computer") ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  桌面操作工具
                </div>
                {toolGroupsClosed.has("computer") ? null : (
                  <>
                    <div className="wf-field__hint">桌面操作需在工作台设置中开启；写动作默认逐次确认</div>
                    {COMPUTER_TOOLS.map((tool) => {
                      const token = `computer:${tool.name}`;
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
                  </>
                )}
              </div>
              {/* 画布工具：绑定到工作流画布时授予该 Agent（只读模式剥离写工具），与内置工具同款勾选 */}
              <div className="wf-agent-tools__group">
                <div
                  className={"wf-agent-tools__title wf-agent-tools__title--toggle" + (toolGroupsClosed.has("canvas") ? " is-closed" : "")}
                  role="button"
                  aria-expanded={!toolGroupsClosed.has("canvas")}
                  onClick={() => toggleToolGroup("canvas")}
                >
                  {toolGroupsClosed.has("canvas") ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  画布工具
                </div>
                {toolGroupsClosed.has("canvas") ? null : CANVAS_CONTEXT_TOOLS.map((tool) => {
                  const token = `canvas:${tool.name}`;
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
                  <div
                    className={"wf-agent-tools__title wf-agent-tools__title--toggle" + (toolGroupsClosed.has("plugin") ? " is-closed" : "")}
                    role="button"
                    aria-expanded={!toolGroupsClosed.has("plugin")}
                    onClick={() => toggleToolGroup("plugin")}
                  >
                    {toolGroupsClosed.has("plugin") ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    插件工具
                  </div>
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
                {toolGroupsClosed.has("plugin") ? null : (pluginRows.length === 0 ? (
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
                }))}
              </div>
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
              ) : (
                <div className="wf-agent-tools__group">
                {doc.skills.map((sid) => {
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
              )}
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
              ) : (
                <div className="wf-agent-tools__group">
                {[...selectedMcpServerIds].map((sid) => {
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
              )}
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
              ) : (
                <div className="wf-agent-tools__group">
                {doc.knowledge_bases.map((bid) => {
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
              )}
            </div>
          </section>

          {/* 子 Agent / 全局 Agent 引用：主 Agent 通过工具委派任务，结果只回传摘要 */}
          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">子 Agent · 已选 {selectedSubagentIds.size + selectedAgentRefIds.size}</div>
              <div className="wf-agent-tools__headactions">
                <AgentSubagentPicker
                  subagents={subagents}
                  selected={selectedSubagentIds}
                  loading={subagentsLoading}
                  onToggle={(id, checked) => toggleTool(`subagent:${id}`, checked)}
                  agents={globalAgents}
                  selectedAgents={selectedAgentRefIds}
                  onToggleAgent={(id, checked) => toggleTool(`agentref:${id}`, checked)}
                  excludeAgentId={doc.id}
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
              也可勾选「全局 Agent」作为子 Agent：以该 Agent 的独立会话与工作区执行，对话记录进入其历史会话，超时按其档案 timeout，全自动执行（不弹审批 / 反问）。
            </div>
            <div className="wf-agent-tools">
              {selectedSubagentIds.size + selectedAgentRefIds.size === 0 ? (
                <div className="wf-agent-tools__empty">尚未添加子 Agent</div>
              ) : (
                <div className="wf-agent-tools__group">
                  {[...selectedSubagentIds].map((id) => {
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
                  {[...selectedAgentRefIds].map((aid) => {
                    const refAgent = globalAgents.find((a) => a.id === aid);
                    const missing = globalAgentsLoaded && !refAgent;
                    return (
                      <div
                        key={aid}
                        className={"wf-agent-tool wf-agent-tool--selected wf-agent-tool--entry" + (missing ? " is-missing" : "")}
                        title={aid}
                      >
                        <span className="wf-agent-tool__name">
                          {refAgent?.name ? `${refAgent.name}（全局 Agent）` : `全局 Agent 已失效（${aid}）`}
                        </span>
                        <span className="wf-agent-tool__desc">
                          {missing
                            ? "该全局 Agent 已不存在，请移除或重新选择"
                            : (refAgent?.description || "全局 Agent · 独立会话与工作区")}
                        </span>
                        <button
                          type="button"
                          className="wf-agent-tool__del"
                          title="移除"
                          onClick={() => toggleTool(`agentref:${aid}`, false)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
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

          {/* 工作流绑定：Agent 对话时 canvas 工具作用域；两层选择器（分组 → 组内工作流），
              选择即写档案 workflow_id（走自动保存通道） */}
          <section className="wf-ai-section">
            <div className="wf-ai-section__head">工作流绑定</div>
            <div className="wf-field__hint">
              该 Agent 对话时可用 canvas 工具操作此工作流画布；需在工具白名单勾选画布工具，并在工作区「工作流」视图确认建议。
            </div>
            <WorkflowBindingPicker
              workflows={wfBindings?.workflows ?? []}
              groups={wfBindings?.groups ?? []}
              boundId={doc.workflow_id}
              loading={wfBindings === null && wfBindingsError === ""}
              error={wfBindingsError}
              onPick={(wid) => patch({ workflow_id: wid })}
            />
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
        {isDetachedHost ? null : configCollapsed ? null : (
        <div
          className="agents-detail__divider"
          role="separator"
          aria-orientation="vertical"
          title="拖拽调整左右宽度，双击复位"
          onPointerDown={isFloatWindow ? startFloatDividerDrag : onDividerDown}
          onPointerMove={isFloatWindow ? undefined : onDividerMove}
          onPointerUp={isFloatWindow ? undefined : onDividerUp}
          onPointerCancel={isFloatWindow ? undefined : onDividerUp}
          onDoubleClick={() => setConfigWidth(430)}
        >
          <span className="agents-detail__divider-grip" />
        </div>
        )}

        {isDetachedHost ? null : ideActive ? (
          <>
            <AgentIdeWorkspace
              agentId={id}
              workspace={doc.workspace}
              browserProfileId={doc.browser_profile_id}
              treeOpen={ideTreeOpen}
              treeWidth={ideTreeWidth}
              onTreeWidthChange={setIdeTreeWidth}
              onTreeResizeStart={() => setIdeResizing(true)}
              onTreeResizeEnd={() => setIdeResizing(false)}
              browserOpen={ideTabs.browserOpen}
              workflowOpen={ideTabs.workflowOpen}
              workflowId={doc.workflow_id}
              canvasMode={ideCanvasMode}
              onToggleTree={() => setIdeTreeOpen((cur) => !cur)}
              onToggleBrowser={ideToggleBrowser}
              onToggleWorkflow={ideToggleWorkflow}
              onCanvasModeChange={setIdeCanvasMode}
              onWorkflowBindClick={openWorkflowBinding}
              files={ideTabs.files}
              activeTab={ideTabs.active}
              onSelectTab={ideSelectTab}
              onOpenFile={ideOpenFile}
              onCloseFile={ideCloseFile}
              onCloseMany={ideCloseMany}
              writingPath={ideTabs.writingPath}
              reloadTick={ideTabs.reloadTick}
              suspended={historyOpen || usageOpen || ideResizing}
              onRootAbsChange={setIdeRootAbs}
            />
            <div
              className="agents-detail__divider"
              role="separator"
              aria-orientation="vertical"
              title="拖拽调整对话区宽度，双击复位"
              onPointerDown={onIdeChatDividerDown}
              onPointerMove={onIdeChatDividerMove}
              onPointerUp={onIdeChatDividerUp}
              onPointerCancel={onIdeChatDividerUp}
              onDoubleClick={() => setIdeChatWidth(440)}
            >
              <span className="agents-detail__divider-grip" />
            </div>
          </>
        ) : null}

        {isDetachedHost ? null : (
        <div
          className={"agents-detail__chat" + (ideActive ? " agents-detail__chat--ide" : "")}
          style={ideActive ? { width: ideChatWidth, flex: "0 0 auto" } : undefined}
        >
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
                      setAgentSessionCacheTitle(id, sid, title); // 同步更新热缓存标题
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
                className={"wf-btn wf-btn--sm agents-ide-toggle" + (ideActive ? " is-active" : "")}
                onClick={toggleIdeMode}
                title={ideActive ? "切回 Agent 模式" : "切换到 IDE 模式"}
                aria-pressed={ideActive}
                disabled={isFloatWindow}
              >
                <Code size={12} />
              </button>
              <button
                type="button"
                className={"wf-btn wf-btn--sm agents-float-toggle" + (isFloatDetached ? " is-active" : "")}
                onClick={() => void openFloatWindow()}
                title="悬浮在工作区上方（工作区全铺）"
                aria-pressed={isFloatDetached}
              >
                <Layers size={12} />
              </button>
              <button
                className={"wf-btn wf-btn--sm agent-sidebar-toggle" + (sidebarOpen && !ideActive ? " is-active" : "")}
                onClick={() => setSidebarOpen((cur) => !cur)}
                title="侧边栏"
                aria-pressed={sidebarOpen && !ideActive}
                disabled={isFloatWindow || ideActive}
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
            {loading && normalMsgs.length === 0 ? (
              // 骨架占位：首屏会话批次（agent.session limit）返回前不再显示欢迎空态，
              // 避免「空白 → 内容弹出」的跳变观感
              <div className="agents-chat__skeleton" aria-busy="true">
                {[0, 1, 2].map((i) => (
                  <div className="agents-chat__skeleton-row" key={i}>
                    <span className="agents-chat__skeleton-avatar" />
                    <span className="agents-chat__skeleton-bars" />
                  </div>
                ))}
                <div className="agents-chat__skeleton-hint">
                  <Loader2 size={12} className="spin" /> 正在载入对话…
                </div>
              </div>
            ) : messages.length === 0 ? (
              <div className="agents-chat__welcome">
                <div className="agents-chat__hello">
                  <Sparkles size={18} />
                  <span>{debugMode ? "正在调试 Agent 节点" : `你好，我是 ${doc.name || "Agent"}`}</span>
                </div>
                <p>
                  {debugMode
                    ? "调试消息进入该 Agent 的主会话，会带上工作流与节点上下文；节点运行时复用同一上下文（同一 Agent 一条主会话）。"
                    : "配置会保存到 Agent 定义库，主会话跨页面保留；工作流 Agent 节点绑定后运行时复用同一套配置。"}
                </p>
              </div>
            ) : (
              <>
                {/* 摘要块恒置顶（不参与分页）：早期对话压缩产物，展开可看摘要全文 */}
                {summaryMsgs.map(renderMsg)}
                {/* 分页占位：还有更早批次（后端未取回）时提示向上滚动按需加载 */}
                {hasEarlier ? (
                  <div className="agents-chat__earlier">
                    向上滚动加载更早的 {Math.min(HISTORY_PAGE_SIZE, histTotal - histFetched)} 条消息
                  </div>
                ) : null}
                {/* 普通消息：渲染已取回的全部批次（首屏 10 条起，向上滚动逐批 prepend） */}
                {normalMsgs.map(renderMsg)}
              </>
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
            {queuedMsgs.length > 0 ? (
              <div className="agents-chat__queue">
                {queuedMsgs.map((q, i) => (
                  <div className="agents-chat__queue-chip" key={`${i}-${q.content.slice(0, 20)}`}>
                    <span className="agents-chat__queue-chip-text">
                      ⏳ {i + 1}. 已排队：「{q.content.slice(0, 40)}
                      {q.content.length > 40 ? "…" : ""}」（{q.attachments.length} 个附件）· {queuedMsgs.length > 1 ? "本轮结束后按顺序自动发送" : "本轮结束后自动发送"}
                    </span>
                    <button
                      type="button"
                      className="agents-chat__queue-chip-x"
                      title="取消排队并写回输入框"
                      onClick={() => {
                        restoreQueued(q);
                        const next = queuedMsgsRef.current.filter((_, idx) => idx !== i);
                        queuedMsgsRef.current = next;
                        setQueuedMsgs(next);
                      }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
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
            {(() => {
              const pending = approvals.filter((a) => a.status === "pending");
              const resolved = approvals.filter((a) => a.status !== "pending");
              const approvedCount = resolved.filter((a) => a.status === "approved").length;
              const rejectedCount = resolved.length - approvedCount;
              const lastResolved = resolved.length > 0 ? resolved[resolved.length - 1] : null;
              const summaryParts: string[] = [];
              if (approvedCount > 0) summaryParts.push(`允许 ${approvedCount}`);
              if (rejectedCount > 0) summaryParts.push(`拒绝 ${rejectedCount}`);
              const summaryDetail = summaryParts.length > 0 ? `（${summaryParts.join("，")}）` : "";
              // ---- Agent 反问（ask_user）聚合：pending 全尺寸卡 + 已解决折叠行（镜像 approvals 策略）----
              const qPending = questions.filter((x) => x.status === "pending");
              const qResolvedRaw = questions.filter((x) => x.status !== "pending");
              const qAnsweredCount = qResolvedRaw.filter((x) => x.status === "answered").length;
              const qTimeoutCount = qResolvedRaw.filter((x) => x.status === "timeout").length;
              const qCancelledCount = qResolvedRaw.filter((x) => x.status === "cancelled").length;
              const qSummaryParts: string[] = [];
              if (qAnsweredCount > 0) qSummaryParts.push(`作答 ${qAnsweredCount}`);
              if (qTimeoutCount > 0) qSummaryParts.push(`超时 ${qTimeoutCount}`);
              if (qCancelledCount > 0) qSummaryParts.push(`取消 ${qCancelledCount}`);
              const qSummaryDetail = qSummaryParts.length > 0
                ? `（${qSummaryParts.join("，")}）` : "";
              return (
                <>
                  {/* 已处理审批折叠为单行聚合（默认收起），展开可逐条查看；避免满屏滞留 */}
                  {resolved.length > 0 ? (
                    <div className="agents-approval agents-approval--resolved">
                      <button
                        type="button"
                        className="agents-approval-resolved__head"
                        aria-expanded={approvalsExpanded}
                        onClick={() => setApprovalsExpanded((v) => !v)}
                      >
                        <span className="agents-approval-resolved__icon">
                          {rejectedCount > 0 ? <XCircle size={14} /> : <CheckCircle2 size={14} />}
                        </span>
                        <span className="agents-approval-resolved__text">
                          已处理 {resolved.length} 条命令{summaryDetail}
                        </span>
                        {lastResolved ? (
                          <span
                            className="agents-approval-resolved__last"
                            title={approvalSummary(lastResolved.tool, lastResolved.args)}
                          >最近：{toolLabel(lastResolved.tool)}</span>
                        ) : null}
                        <ChevronDown
                          size={13}
                          className={"agents-approval-resolved__chevron" + (approvalsExpanded ? " is-open" : "")}
                        />
                      </button>
                      {approvalsExpanded ? (
                        <div className="agents-approval-resolved__list">
                          {resolved.map((item) => (
                            <div
                              key={item.pending_id}
                              className={
                                "agents-approval-resolved__row"
                                + (item.status === "approved" ? " is-approved" : " is-rejected")
                              }
                            >
                              <span className="agents-approval-resolved__row-status">
                                {item.status === "approved" ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                              </span>
                              <span className="agents-approval-resolved__row-tool">{toolLabel(item.tool)}</span>
                              <code
                                className="agents-approval-resolved__row-detail"
                                title={approvalSummary(item.tool, item.args)}
                              >{approvalSummary(item.tool, item.args)}</code>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {/* 待确认审批保持全尺寸（带按钮），按到达顺序排列 */}
                  {pending.map((item) => (
                    <div className="agents-approval" key={item.pending_id}>
                      <div className="agents-approval__head">
                        <span className="agents-approval__icon"><ShieldCheck size={15} /></span>
                        <div className="agents-approval__title">
                          <strong>{toolLabel(item.tool)}</strong>
                          <span>Agent 请求执行此操作，是否允许？</span>
                        </div>
                        <span className="agents-approval__wait">等待确认</span>
                      </div>
                      <pre className="agents-approval__detail" title={approvalSummary(item.tool, item.args)}>
                        {approvalSummary(item.tool, item.args)}
                      </pre>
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
                    </div>
                  ))}
                  {/* Agent 任意步骤暂停（interrupt）：pending 全尺寸卡 + 已解决折叠行 */}
                  {interrupts.filter((x) => x.status === "pending").map((item) => (
                    <div className="agents-approval" key={item.pending_id}>
                      <div className="agents-approval__head">
                        <span className="agents-approval__icon"><ShieldCheck size={15} /></span>
                        <div className="agents-approval__title">
                          <strong>Agent 请求暂停</strong>
                          <span>{item.reason || "Agent 希望在你确认后再继续"}</span>
                        </div>
                        <span className="agents-approval__wait">等待确认</span>
                      </div>
                      <div className="agents-approval__actions">
                        {item.options.length > 0 ? item.options.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            className="agents-approval__btn agents-approval__btn--allow"
                            disabled={Boolean(resolvingInterrupt)}
                            onClick={() => void resolveInterrupt(item, opt)}
                          >
                            {resolvingInterrupt === item.pending_id
                              ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                            {opt}
                          </button>
                        )) : null}
                        {item.options.length === 0 ? (
                          <button
                            type="button"
                            className="agents-approval__btn agents-approval__btn--allow"
                            disabled={Boolean(resolvingInterrupt)}
                            onClick={() => void resolveInterrupt(item, "")}
                          >
                            {resolvingInterrupt === item.pending_id
                              ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                            继续执行
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="agents-approval__btn agents-approval__btn--deny"
                          disabled={Boolean(resolvingInterrupt)}
                          onClick={() => void resolveInterrupt(item, "__stop__")}
                        >放弃 / 停止</button>
                      </div>
                    </div>
                  ))}
                  {interrupts.filter((x) => x.status !== "pending").length > 0 ? (
                    <div className="agents-approval agents-approval--resolved">
                      <div className="agents-approval-resolved__head">
                        <span className="agents-approval-resolved__icon">
                          {interrupts.some((x) => x.status === "stopped" || x.status === "cancelled" || x.status === "timeout")
                            ? <XCircle size={14} /> : <CheckCircle2 size={14} />}
                        </span>
                        <span className="agents-approval-resolved__text">
                          已处理 {interrupts.filter((x) => x.status !== "pending").length} 条暂停
                          （继续 {interrupts.filter((x) => x.status === "resumed").length}
                          / 放弃 {interrupts.filter((x) => x.status === "stopped" || x.status === "cancelled" || x.status === "timeout").length}）
                        </span>
                      </div>
                    </div>
                  ) : null}
                  {/* 已处理反问折叠为单行聚合（默认收起），展开可逐条查看；镜像审批卡聚合行 */}
                  {qResolvedRaw.length > 0 ? (
                    <div className="agents-question agents-question--resolved">
                      <button
                        type="button"
                        className="agents-question-resolved__head"
                        aria-expanded={questionsExpanded}
                        onClick={() => setQuestionsExpanded((v) => !v)}
                      >
                        <span className="agents-question-resolved__icon">
                          {qTimeoutCount > 0 ? <Clock size={14} />
                            : qCancelledCount > 0 ? <XCircle size={14} />
                            : <CheckCircle2 size={14} />}
                        </span>
                        <span className="agents-question-resolved__text">
                          已处理 {qResolvedRaw.length} 条反问{qSummaryDetail}
                        </span>
                        <ChevronDown
                          size={13}
                          className={"agents-question-resolved__chevron" + (questionsExpanded ? " is-open" : "")}
                        />
                      </button>
                      {questionsExpanded ? (
                        <div className="agents-question-resolved__list">
                          {qResolvedRaw.map((item) => {
                            const statusLabel = item.status === "answered"
                              ? `答：${(item.answer ?? "").trim() || "（空）"}`
                              : item.status === "timeout" ? "超时未答" : "已取消";
                            return (
                              <div
                                key={item.pending_id}
                                className={
                                  "agents-question-resolved__row"
                                  + (item.status === "answered" ? " is-answered" : "")
                                  + (item.status === "timeout" ? " is-timeout" : "")
                                  + (item.status === "cancelled" ? " is-cancelled" : "")
                                }
                              >
                                <span className="agents-question-resolved__row-status">
                                  {item.status === "answered" ? <Check size={12} />
                                    : item.status === "timeout" ? <Clock size={12} />
                                    : <XCircle size={12} />}
                                </span>
                                <span
                                  className="agents-question-resolved__row-q"
                                  title={item.question.prompt}
                                >{item.question.prompt}</span>
                                <code className="agents-question-resolved__row-detail">{statusLabel}</code>
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {/* 待作答反问保持全尺寸（选项 chips + 自由输入），按到达顺序排列 */}
                  {qPending.map((item) => {
                    const q = item.question;
                    const options = q.options.filter(Boolean);
                    const busy = resolvingQuestion === item.pending_id;
                    const single = !q.multi;
                    const picked = questionPicked[item.pending_id] ?? new Set<string>();
                    const freeInput = questionInputs[item.pending_id] ?? "";
                    return (
                      <div key={item.pending_id} className="agents-question">
                        <div className="agents-question__head">
                          <span className="agents-question__icon"><MessageCircle size={15} /></span>
                          <div className="agents-question__title">
                            <strong>Agent 反问：{q.prompt}</strong>
                            <span>{q.multi ? "可多选，自由输入会追加到末行" : "点选选项即提交"}</span>
                          </div>
                          <span className="agents-question__wait">等待作答</span>
                        </div>
                        {options.length > 0 ? (
                          <div className="agents-question__chips">
                            {options.map((opt) => {
                              const checked = picked.has(opt);
                              return (
                                <button
                                  key={opt}
                                  type="button"
                                  disabled={busy}
                                  className={
                                    "agents-question__chip"
                                    + (single ? " agents-question__chip--single" : "")
                                    + (checked ? " is-checked" : "")
                                  }
                                  title={single
                                    ? `点击立即提交「${opt}」`
                                    : (checked ? "已选，点击取消" : "点击选中")}
                                  onClick={() => {
                                    if (single) {
                                      // 单选：点击 chip 立即提交（answer = chosen_option = 该选项）
                                      void resolveQuestion(item, opt, opt);
                                    } else {
                                      toggleQuestionPicked(item.pending_id, opt);
                                    }
                                  }}
                                >
                                  {checked ? <Check size={10} /> : null}
                                  <span className="agents-question__chip-label">{opt}</span>
                                </button>
                              );
                            })}
                          </div>
                        ) : null}
                        {q.allow_input ? (
                          <div className="agents-question__input-row">
                            <input
                              className="wf-input agents-question__input"
                              placeholder={single ? "或直接输入后回车提交" : "补充说明（回车提交）"}
                              disabled={busy}
                              value={freeInput}
                              onChange={(e) => setQuestionInputs((cur) => ({
                                ...cur, [item.pending_id]: e.target.value,
                              }))}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !busy) {
                                  e.preventDefault();
                                  void submitQuestionCombo(item, [...picked], freeInput);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="wf-btn wf-btn--sm agents-question__submit"
                              disabled={busy}
                              onClick={() => void submitQuestionCombo(item, [...picked], freeInput)}
                            >
                              {busy ? <Loader2 size={11} className="spin" /> : <Check size={11} />}
                              提交
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </>
              );
            })()}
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
                    // 不抢输入框焦点：mousedown 不放行会把焦点（与 IME 会话）从编辑器偷走，
                    // 点完「+」再打拼音的第一个字符易被吞；click 仍正常触发
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setModelOpen(false);
                      setPlusOpen((v) => !v);
                    }}
                  >
                    <Plus size={15} />
                  </button>
                  {plusOpen ? (
                    <div className="agents-chat__plus-menu" role="menu">
                      <div className="agents-chat__plus-search">
                        <Search size={13} />
                        <input
                          ref={plusSearchRef}
                          className="agents-chat__plus-search-input"
                          value={plusQuery}
                          placeholder="搜索功能、技能、MCP 服务、知识库…"
                          spellCheck={false}
                          onChange={(e) => setPlusQuery(e.target.value)}
                        />
                        {plusQuery ? (
                          <button
                            type="button"
                            className="agents-chat__plus-search-clear"
                            title="清空搜索"
                            onClick={() => {
                              setPlusQuery("");
                              plusSearchRef.current?.focus();
                            }}
                          >
                            <X size={11} />
                          </button>
                        ) : null}
                      </div>
                      <div
                        className="agents-chat__plus-scroll"
                        // 菜单行点击不抢输入框焦点（技能/知识/MCP 行全是 button，click 不受影响）：
                        // 选中技能后立即打拼音时，焦点/IME 会话不断，避免第一个拼音被吞
                        onMouseDown={(e) => e.preventDefault()}
                      >
                        {plusActions.length > 0 ? (
                          <div className="agents-chat__plus-section">
                            <div className="agents-chat__plus-section-title">功能</div>
                            <div className="agents-chat__plus-grid">
                              {plusActions.map((a) => (
                                <button
                                  key={a.key}
                                  type="button"
                                  role="menuitem"
                                  className="agents-chat__plus-action"
                                  disabled={a.disabled}
                                  title={a.desc}
                                  onClick={() => {
                                    setPlusOpen(false);
                                    a.run();
                                  }}
                                >
                                  <span className="agents-chat__plus-action-icon">{a.icon}</span>
                                  <span className="agents-chat__plus-action-text">
                                    <span className="agents-chat__plus-action-name">{a.name}</span>
                                    <span className="agents-chat__plus-action-desc">{a.desc}</span>
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}

                        {plusSkills.length > 0 || (!plusQ && (doc?.skills.length ?? 0) === 0) ? (
                          <div className="agents-chat__plus-section">
                            <div className="agents-chat__plus-section-title">
                              技能 · 已挂载 {doc?.skills.length ?? 0}
                            </div>
                            {plusSkills.length > 0 ? (
                              <div className="agents-chat__plus-list">
                                {plusSkills.map((s) => (
                                  <button
                                    key={s.id}
                                    type="button"
                                    role="menuitem"
                                    className="agents-chat__plus-row"
                                    title={s.description || s.name}
                                    onClick={() => pickPlusSkill(s)}
                                  >
                                    <span className="agents-chat__plus-row-icon"><Wrench size={12} /></span>
                                    <span className="agents-chat__plus-row-name">{s.name}</span>
                                    <span className="agents-chat__plus-row-sub">
                                      {s.description || s.category || s.id}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            ) : (
                              <div className="agents-chat__plus-hint">
                                尚未挂载 Skill，可在左侧「Skill → 管理」挂载
                              </div>
                            )}
                          </div>
                        ) : null}

                        {plusMcps.length > 0 || (!plusQ && mcpServers.length === 0) ? (
                          <div className="agents-chat__plus-section">
                            <div className="agents-chat__plus-section-title">
                              MCP 服务 · 已选 {selectedMcpServerIds.size}
                            </div>
                            {plusMcps.length > 0 ? (
                              <div className="agents-chat__plus-list">
                                {plusMcps.map((server) => {
                                  const checked = selectedMcpServerIds.has(server.id);
                                  const busy = plusMcpBusy === server.id;
                                  return (
                                    <button
                                      key={server.id}
                                      type="button"
                                      role="menuitemcheckbox"
                                      aria-checked={checked}
                                      className={
                                        "agents-chat__plus-row agents-chat__plus-row--toggle"
                                        + (checked ? " is-checked" : "")
                                      }
                                      title={server.description || server.name}
                                      disabled={Boolean(plusMcpBusy)}
                                      onClick={() => void togglePlusMcp(server, !checked)}
                                    >
                                      <span className="agents-chat__plus-check">
                                        {busy
                                          ? <Loader2 size={12} className="spin" />
                                          : checked ? <Check size={12} /> : null}
                                      </span>
                                      <span className="agents-chat__plus-row-name">{server.name}</span>
                                      {server.transport ? (
                                        <span className="agents-chat__plus-tag">{server.transport}</span>
                                      ) : null}
                                      <span className="agents-chat__plus-row-sub">
                                        {server.description || ""}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            ) : (
                              <div className="agents-chat__plus-hint">
                                {mcpServersLoading
                                  ? "加载 MCP 服务中…"
                                  : "暂无 MCP 服务，可在左侧「MCP 服务 → 管理」添加"}
                              </div>
                            )}
                          </div>
                        ) : null}

                        {plusKbs.length > 0 || (!plusQ && kbBases.length === 0) ? (
                          <div className="agents-chat__plus-section">
                            <div className="agents-chat__plus-section-title">
                              知识库 · 已挂载 {doc?.knowledge_bases.length ?? 0}
                            </div>
                            {plusKbs.length > 0 ? (
                              <div className="agents-chat__plus-list">
                                {plusKbs.map((base) => {
                                  const checked = selectedKnowledge.has(base.id);
                                  return (
                                    <button
                                      key={base.id}
                                      type="button"
                                      role="menuitemcheckbox"
                                      aria-checked={checked}
                                      className={
                                        "agents-chat__plus-row agents-chat__plus-row--toggle"
                                        + (checked ? " is-checked" : "")
                                      }
                                      title={base.path}
                                      onClick={() => toggleKnowledge(base.id, !checked)}
                                    >
                                      <span className="agents-chat__plus-check">
                                        {checked ? <Check size={12} /> : null}
                                      </span>
                                      <span className="agents-chat__plus-row-name">{base.name}</span>
                                      <span className="agents-chat__plus-row-sub">{base.path}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            ) : (
                              <div className="agents-chat__plus-hint">
                                {kbLoading
                                  ? "加载知识库中…"
                                  : "暂无知识库，可在左侧「知识库 → 管理」添加"}
                              </div>
                            )}
                          </div>
                        ) : null}

                        {plusNoMatch ? (
                          <div className="agents-chat__plus-empty">
                            {skillsLoading || mcpServersLoading || kbLoading
                              ? "加载中…"
                              : `没有找到与「${plusQuery.trim()}」匹配的功能`}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="agents-chat__mode-wrap" ref={modeWrapRef}>
                  <button
                    type="button"
                    className={
                      "agents-chat__mode"
                      + (chatMode === "manual" ? " is-manual" : " is-warn")
                      + (chatMode === "full" ? " is-full" : "")
                    }
                    title={`当前：${currentChatMode.label}，点击选择审批模式`}
                    aria-haspopup="menu"
                    aria-expanded={modeMenuOpen}
                    onClick={() => setModeMenuOpen((v) => !v)}
                  >
                    <CurrentModeIcon size={12} />
                    <span className="agents-chat__mode-label">{currentChatMode.label}</span>
                    <ChevronDown
                      size={11}
                      className={"agents-chat__mode-caret" + (modeMenuOpen ? " is-open" : "")}
                    />
                  </button>
                  {modeConfirmOpen ? (
                    <div
                      className="agents-chat__mode-confirm"
                      role="alertdialog"
                      aria-label={`确认切换为「${modeConfirmTarget === "full" ? "自动执行" : "自动审批"}」`}
                    >
                      <p>
                        {modeConfirmTarget === "full"
                          ? "切换为「自动执行」后，执行中不弹审批、不再向你提问，Agent 将自主把任务执行到底。"
                          : "切换为「自动审批」后，已启用工具校验通过即直接运行，危险操作不再逐次确认，Agent 关键处可反问。"}
                      </p>
                      <div className="agents-chat__mode-confirm__actions">
                        <button
                          type="button"
                          className="agents-chat__mode-confirm__cancel"
                          onClick={() => {
                            setModeConfirmOpen(false);
                            setModeConfirmTarget(null);
                          }}
                        >
                          取消
                        </button>
                        <button type="button" className="agents-chat__mode-confirm__ok" onClick={confirmMode}>
                          确认切换
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {/* 审批模式菜单：放在胶囊容器内（wrap 为 relative），贴胶囊上缘向上展开；
                      放在外层兄弟节点会让包含块回落到 composer-box，悬在整张输入卡片上方 */}
                  {modeMenuOpen ? (
                    <div
                      className="agents-chat__mode-menu"
                      role="menu"
                      aria-label="选择审批模式"
                      ref={modeMenuRef}
                    >
                      {CHAT_MODES.map((entry) => {
                        const ModeIcon = entry.icon;
                        const active = chatMode === entry.value;
                        return (
                          <button
                            key={entry.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            className={
                              "agents-chat__mode-menu-item"
                              + (active ? " is-active" : "")
                              + (entry.warn ? " is-warn" : "")
                            }
                            onClick={() => selectChatMode(entry.value)}
                          >
                            <span className={"agents-chat__mode-menu-icon" + (entry.warn ? " is-warn" : "")}>
                              <ModeIcon size={14} />
                            </span>
                            <span className="agents-chat__mode-menu-body">
                              <span className="agents-chat__mode-menu-name">{entry.label}</span>
                              <span className="agents-chat__mode-menu-desc">{entry.desc}</span>
                            </span>
                            {active ? <Check size={14} /> : null}
                          </button>
                        );
                      })}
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
                  title={sending ? (stopping ? "正在停止…" : "停止（Enter 可排队）") : "发送"}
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
        )}

        {isDetachedHost ? (
          // detach 让位：主窗口只保留工作区全铺（AgentSidebar 宽 100%，原生浏览器正常 attach）
          <div className="agents-detail__workspace-full">
            <AgentSidebar
              width={99999}
              agentId={id}
              workspace={doc.workspace}
              browserProfileId={doc.browser_profile_id}
              workflowId={doc.workflow_id}
              canvasMode={ideCanvasMode}
              onCanvasModeChange={setIdeCanvasMode}
              onBindClick={openWorkflowBinding}
              suspended={historyOpen || usageOpen}
              onClose={() => {}}
            />
          </div>
        ) : null}

        {sidebarOpen && !isFloatWindow && !isDetachedHost && !ideActive ? (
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
              browserProfileId={doc.browser_profile_id}
              workflowId={doc.workflow_id}
              canvasMode={ideCanvasMode}
              onCanvasModeChange={setIdeCanvasMode}
              onBindClick={openWorkflowBinding}
              suspended={historyOpen || usageOpen || sidebarResizing}
              onClose={() => setSidebarOpen(false)}
            />
          </>
        ) : null}

      </div>
    </div>
  );
}
