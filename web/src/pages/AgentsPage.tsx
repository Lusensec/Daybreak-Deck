import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ChangeEvent, type PointerEvent as ReactPointerEvent,
} from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import {
  ArrowLeft, ArrowUp, Bot, Check, ChevronLeft, ChevronRight, Copy, FolderOpen, History,
  Loader2, PanelRight, Paperclip, Pencil, Plus, RefreshCw, Shield, Sparkles, Trash2,
  Workflow as WorkflowIcon, X,
} from "lucide-react";
import { sendCommand, uploadAgentFile, type AgentUploadFile } from "../services/ws";
import { useToast } from "../components/toast";
import { confirmOpen } from "../components/ConfirmDialog";
import { promptOpen } from "../components/PromptDialog";
import { AgentHistoryPopover } from "../features/agent/AgentHistoryPopover";
import { AgentSidebar } from "../features/agent/AgentSidebar";
import { AgentTabBar } from "../features/agent/AgentTabBar";
import { useAgentTabs } from "../features/agent/tabs";
import { AgentSkillPicker } from "../features/workflow/agent/pickers/AgentSkillPicker";
import { AgentKnowledgePicker } from "../features/workflow/agent/pickers/AgentKnowledgePicker";
import { useSkillStore } from "../features/workflow/skills";
import { useKnowledgeStore } from "../features/workflow/knowledge";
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
  max_steps: number;
  timeout: number;
  tools: string[];
  tool_params: Record<string, Record<string, unknown>>;
  knowledge: string[];
  knowledge_bases: string[];
  skills: string[];
  workspace: string;
  created_at?: string;
  updated_at?: string;
}

interface AgentReference {
  workflow_id: string;
  workflow_name: string;
  node_id: string;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  attachmentNames?: string[];
}

const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "bmp",
  "pdf", "txt", "md", "json", "csv", "yaml", "yml",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx",
]);

const BUILTIN_TOOLS = [
  { name: "run_command", label: "执行命令", desc: "在工作区执行 shell 命令（只读模式下禁用）" },
  { name: "read_file", label: "读取文件", desc: "读取工作区内的文本文件" },
  { name: "write_file", label: "写入文件", desc: "写入工作区内的文本文件（只读模式下禁用）" },
  { name: "list_files", label: "列出文件", desc: "列出工作区目录内容" },
  { name: "http_request", label: "HTTP 请求", desc: "发起 HTTP/HTTPS 请求" },
];

const BROWSER_TOOLS = [
  { name: "browser_open", label: "打开网页", desc: "browser_open" },
  { name: "browser_wait", label: "等待元素", desc: "browser_wait" },
  { name: "browser_click", label: "点击元素", desc: "browser_click（只读模式下禁用）" },
  { name: "browser_input", label: "输入文本", desc: "browser_input（只读模式下禁用）" },
  { name: "browser_extract", label: "提取内容", desc: "browser_extract" },
  { name: "browser_js", label: "执行 JS", desc: "browser_js（只读模式下禁用）" },
  { name: "browser_screenshot", label: "页面截图", desc: "browser_screenshot" },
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
    max_steps: Number(data.max_steps ?? 20),
    timeout: Number(data.timeout ?? 300),
    tools: list(data.tools),
    tool_params: (data.tool_params && typeof data.tool_params === "object"
      ? data.tool_params as Record<string, Record<string, unknown>>
      : {}),
    knowledge: list(data.knowledge),
    knowledge_bases: list(data.knowledge_bases),
    skills: list(data.skills),
    workspace: String(data.workspace ?? ""),
    created_at: String(data.created_at ?? ""),
    updated_at: String(data.updated_at ?? ""),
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

  async function createAgent() {
    if (busy) return;
    setBusy(true);
    try {
      const r = await sendCommand("agent.create", { name: "未命名 Agent" });
      const agent = normalizeDoc(r.agent);
      useAgentTabs.getState().ensure(agent.id, agent.name);
      toast.ok(`已创建 Agent「${agent.name}」`);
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
      <AgentTabBar />
      <div className="wf-topbar">
        <span className="wf-topbar__title"><Bot size={15} /> Agent</span>
        <div className="wf-topbar__spacer" />
        <button className="wf-btn" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} className={loading ? "spin" : ""} /> 刷新
        </button>
        <button className="wf-btn primary" onClick={() => void createAgent()} disabled={busy}>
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
    </div>
  );
}

/** ============================ Agent 详情页 ============================ */
export function AgentDetailPage() {
  const { id = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const query = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const debugWorkflow = query.get("workflow") ?? "";
  const debugNode = query.get("node") ?? "";
  const debugMode = Boolean(debugWorkflow && debugNode);

  // 会话 ID 由 URL 调试参数决定默认值，切换历史会话时直接覆盖
  const [sessionId, setSessionId] = useState(
    () => (debugWorkflow && debugNode ? `debug-${debugWorkflow}-${debugNode}` : "main"),
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);

  useEffect(() => {
    setSessionId(debugWorkflow && debugNode ? `debug-${debugWorkflow}-${debugNode}` : "main");
  }, [debugWorkflow, debugNode]);

  const [doc, setDoc] = useState<AgentDoc | null>(null);
  const [debugWorkflowName, setDebugWorkflowName] = useState("");
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [references, setReferences] = useState<AgentReference[]>([]);
  const [model, setModel] = useState("");

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState("");
  const [readonly, setReadonly] = useState(false);
  const [attachments, setAttachments] = useState<AgentUploadFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachError, setAttachError] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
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

  const skills = useSkillStore((s) => s.skills);
  const skillsLoading = useSkillStore((s) => s.loading);
  const loadSkills = useSkillStore((s) => s.load);
  const kbBases = useKnowledgeStore((s) => s.bases);
  const kbLoading = useKnowledgeStore((s) => s.loading);
  const loadKb = useKnowledgeStore((s) => s.load);

  useEffect(() => {
    void loadSkills();
    void loadKb();
  }, [loadSkills, loadKb]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending, chatError]);

  const loadAgent = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const r = await sendCommand("agent.get", { id });
      const agentDoc = normalizeDoc(r.agent);
      setDoc(agentDoc);
      // 直接访问 /agents/:id 时也把该 Agent 登记为顶部标签
      useAgentTabs.getState().ensure(agentDoc.id, agentDoc.name);
      setDirty(false);
      const u = await sendCommand("agent.usage", { id });
      setReferences(Array.isArray(u.references)
        ? (u.references as AgentReference[]).filter((x) => x && x.workflow_id)
        : []);
      const s = await sendCommand("agent.session", { id, session_id: sessionId });
      setMessages(Array.isArray(s.messages)
        ? (s.messages as Array<Record<string, unknown>>)
          .filter((m) => m && (m.role === "user" || m.role === "assistant"))
          .map((m) => ({
            role: m.role as "user" | "assistant",
            content: String(m.content ?? ""),
          }))
        : []);
    } catch (e) {
      setError(`读取 Agent 失败：${errText(e)}`);
    } finally {
      setLoading(false);
    }
  }, [id, sessionId]);

  useEffect(() => { void loadAgent(); }, [loadAgent]);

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
        if (!canceled) setModel(String(r.model ?? "").trim());
      } catch {
        if (!canceled) setModel("");
      }
    })();
    return () => { canceled = true; };
  }, []);

  function patch(patchData: Partial<AgentDoc>) {
    setDoc((cur) => (cur ? { ...cur, ...patchData } : cur));
    setDirty(true);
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

  async function pickWorkspace() {
    try {
      const r = await sendCommand("dialog.pick_folder", { title: "选择 Agent 工作区" }, 600000);
      const path = String(r.path ?? "").trim();
      if (path) patch({ workspace: path });
    } catch (e) {
      toast.err(`选择工作区失败：${errText(e)}`);
    }
  }

  async function saveAgent() {
    if (!doc || saving) return;
    setSaving(true);
    try {
      const r = await sendCommand("agent.save", {
        agent: doc,
        expected_revision: doc.revision,
      });
      const saved = normalizeDoc(r.agent);
      setDoc(saved);
      useAgentTabs.getState().rename(saved.id, saved.name);
      setDirty(false);
      toast.ok("已保存 Agent 配置");
    } catch (e) {
      toast.err(`保存失败：${errText(e)}`);
    } finally {
      setSaving(false);
    }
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
    if (!content || sending || uploading || !doc) return;
    const sentAttachments = attachments;
    setInput("");
    setChatError("");
    setAttachError("");
    setMessages((cur) => [...cur, {
      role: "user",
      content,
      attachmentNames: sentAttachments.length
        ? sentAttachments.map((a) => a.name)
        : undefined,
    }]);
    setSending(true);
    try {
      const r = await sendCommand("agent.chat", {
        id,
        session_id: sessionId,
        message: content,
        options: { readonly },
        attachments: sentAttachments.map((a) => ({
          name: a.name,
          type: "file",
          value: a.path,
        })),
        context: debugMode
          ? { workflow_id: debugWorkflow, node_id: debugNode }
          : undefined,
      }, 600000);
      const reply = String(r.reply ?? "").trim() || "（模型没有返回内容，请重试）";
      setMessages((cur) => [...cur, { role: "assistant", content: reply }]);
      if (sentAttachments.length) setAttachments([]);
    } catch (e) {
      setChatError(errText(e));
    } finally {
      setSending(false);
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

  return (
    <div className="wf-page agents-detail">
      <AgentTabBar />
      <div className="wf-topbar">
        <button className="wf-btn" onClick={() => navigate("/agents")}>
          <ArrowLeft size={14} /> 全部 Agent
        </button>
        <span className="wf-topbar__title">
          <Bot size={15} /> {doc.name || "未命名 Agent"}
        </span>
        <span className="agents-detail__rev">v{doc.revision}</span>
        <div className="wf-topbar__spacer" />
        {debugMode ? (
          <Link className="wf-btn" to={`/workflows/${encodeURIComponent(debugWorkflow)}`}>
            <WorkflowIcon size={13} /> 返回工作流
          </Link>
        ) : null}
        <button className="wf-btn primary" onClick={() => void saveAgent()} disabled={saving || !dirty}>
          {saving ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
          {dirty ? "保存配置" : "已保存"}
        </button>
      </div>

      <div className="agents-detail__body">
        {configCollapsed ? null : (
        <div className="agents-detail__config" style={{ width: configWidth }}>
          {debugMode ? (
            <div className="agents-debug-banner">
              正在调试工作流「{debugWorkflowName || "未命名工作流"}」的 Agent 节点，使用独立调试会话；消息不会写入主会话。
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
                <input
                  className="wf-input"
                  value={doc.description}
                  onChange={(e) => patch({ description: e.target.value })}
                  placeholder="一句话说明这个 Agent 的职责"
                />
              </label>
              <label className="wf-field">
                <span className="wf-field__label">系统提示词</span>
                <textarea
                  className="wf-input agents-textarea"
                  rows={5}
                  value={doc.system_prompt}
                  onChange={(e) => patch({ system_prompt: e.target.value })}
                  placeholder="定义 Agent 的角色、能力与输出要求"
                  spellCheck={false}
                />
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
              工具默认自动执行；对话面板的「只读」开关会临时过滤命令、写文件与浏览器写操作。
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
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">Skill · 已挂载 {doc.skills.length}</div>
              <AgentSkillPicker
                skills={skills}
                selected={selectedSkills}
                loading={skillsLoading}
                onToggle={toggleSkill}
              />
            </div>
            <div className="wf-field__hint">
              选中的技能会注入系统提示词概要，Agent 通过 skill_load 按需读取正文。
            </div>
          </section>

          <section className="wf-ai-section">
            <div className="wf-agent-tools__head">
              <div className="wf-ai-section__head">
                知识库 · 已挂载 {doc.knowledge_bases.length + doc.knowledge.length}
              </div>
              <AgentKnowledgePicker
                bases={kbBases}
                selected={selectedKnowledge}
                loading={kbLoading}
                onToggle={toggleKnowledge}
              />
            </div>
            <div className="wf-field__hint">
              选中的知识库会自动暴露 knowledge_search 工具，只检索已勾选的资料。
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
            <span className="agents-chat__title">
              <Sparkles size={14} /> {debugMode ? "节点调试对话" : "对话"}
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
                    onClose={closeHistory}
                  />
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
                className={"wf-btn wf-btn--sm agent-sidebar-toggle" + (sidebarOpen ? " is-active" : "")}
                onClick={() => setSidebarOpen((cur) => !cur)}
                title="侧边栏"
                aria-pressed={sidebarOpen}
              >
                <PanelRight size={12} />
              </button>
            </div>
          </div>

          <div className="agents-chat__body" ref={listRef}>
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
              messages.map((msg, index) => (
                <div className={`agents-chat__msg agents-chat__msg--${msg.role}`} key={`${msg.role}-${index}`}>
                  {msg.role === "assistant" ? (
                    <span className="agents-chat__avatar"><Sparkles size={12} /></span>
                  ) : null}
                  <div className="agents-chat__bubble">{msg.content}</div>
                </div>
              ))
            )}
            {sending ? (
              <div className="agents-chat__msg agents-chat__msg--assistant">
                <span className="agents-chat__avatar"><Sparkles size={12} /></span>
                <div className="agents-chat__bubble agents-chat__bubble--thinking">
                  <Loader2 size={13} className="spin" /> 正在调用工具并生成回复…
                </div>
              </div>
            ) : null}
            {chatError ? <div className="agents-chat__error">{chatError}</div> : null}
          </div>

          <div className="agents-chat__composer">
            {attachments.length > 0 ? (
              <div className="agents-chat__attachments">
                {attachments.map((a) => (
                  <span className="agents-chat__attachment" key={a.id || `${a.name}-${a.path}`}>
                    <Paperclip size={11} />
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
            <div className="agents-chat__composer-box">
              <textarea
                className="agents-chat__input"
                rows={2}
                value={input}
                spellCheck={false}
                placeholder="给 Agent 发消息…（Enter 发送，Shift + Enter 换行）"
                onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void send();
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
                <span className="agents-chat__model-chip" title="运行时使用设置中的全局模型">
                  <Bot size={12} />
                  <span className="agents-chat__model-name">{model || "全局模型"}</span>
                  <span className="agents-chat__badge">全局</span>
                </span>
                <button
                  type="button"
                  className={"agents-chat__mode" + (readonly ? " is-on" : "")}
                  onClick={() => setReadonly((cur) => !cur)}
                  title="只读模式会过滤命令、写文件与浏览器写操作"
                >
                  <Shield size={12} /> {readonly ? "只读" : "自动执行"}
                </button>
                <div className="agents-chat__bar-spacer" />
                <button
                  type="button"
                  className="agents-chat__icon-btn"
                  onClick={() => fileRef.current?.click()}
                  disabled={sending || uploading}
                  title="添加附件"
                >
                  {uploading ? <Loader2 size={14} className="spin" /> : <Paperclip size={15} />}
                </button>
                <button
                  className="agents-chat__send"
                  onClick={() => void send()}
                  disabled={sending || uploading || !input.trim()}
                  title="发送"
                >
                  {sending ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} />}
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
              suspended={historyOpen || sidebarResizing}
              onClose={() => setSidebarOpen(false)}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}
