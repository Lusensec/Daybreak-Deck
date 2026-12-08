import {
  useEffect, useMemo, useRef, useState,
  type ComponentType, type PointerEvent as ReactPointerEvent, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  Loader2, ArrowUp, Bot, Brain, Check, ChevronDown, Eye, Paperclip, ShieldCheck,
  Sparkles, Trash2, Wand2, Workflow as WorkflowIcon, X, Zap,
} from "lucide-react";
import { sendCommand, uploadAgentFile, type AgentUploadFile } from "../../../services/ws";
import { normalizeWorkflow, useWorkflowStore, type Workflow } from "../store";
import { clampAgentWidth, readWorkflowUiPrefs, updateWorkflowUiPrefs } from "../uiPrefs";
import { useSkillStore } from "../skills";
import { useKnowledgeStore } from "../knowledge";
import { AgentProposalCard } from "./AgentProposalCard";
import { AgentSkillPicker } from "./pickers/AgentSkillPicker";
import { AgentKnowledgePicker } from "./pickers/AgentKnowledgePicker";
import type { AgentMode, AgentProposal, ChatMessage } from "./types";
import "./AgentChatPanel.css";

interface Suggestion {
  key: string;
  title: string;
  desc: string;
  prompt: string;
  icon: ComponentType<{ size?: number | string }>;
}

const SUGGESTIONS: Suggestion[] = [
  {
    key: "build",
    title: "搭建新流程",
    desc: "把想法拆成节点与连线",
    prompt: "我想搭建一个新流程，请先帮我梳理需要哪些节点、参数和连线，然后直接给出修改建议。",
    icon: WorkflowIcon,
  },
  {
    key: "check",
    title: "检查并修复参数",
    desc: "发现缺失配置和变量引用",
    prompt: "请检查当前工作流的节点参数、变量引用和连线，指出问题并生成修复建议。",
    icon: ShieldCheck,
  },
  {
    key: "debug",
    title: "排查运行失败",
    desc: "根据最近一次运行定位问题",
    prompt: "最近一次运行失败了，请根据运行记录定位原因，并生成具体的修复建议。",
    icon: Wand2,
  },
];

function newSessionId(): string {
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

const AGENT_PREFS_KEY = "daybreak.agent.prefs.v1";
const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "bmp",
  "pdf", "txt", "md", "json", "csv", "yaml", "yml",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx",
]);
const THINKING_OPTIONS = [
  { value: "none", label: "默认" },
  { value: "minimal", label: "最少" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "很高" },
  { value: "max", label: "最高" },
];

interface AgentModeOption {
  value: AgentMode;
  /** 头部 badge 文案 */
  badge: string;
  /** 触发器与提示里的模式名 */
  label: string;
  desc: string;
  icon: ComponentType<{ size?: number | string }>;
  warn?: boolean;
}

const AGENT_MODES: AgentModeOption[] = [
  { value: "read", label: "只读", badge: "只读", desc: "只分析，不修改画布", icon: Eye },
  { value: "manual", label: "手动审批", badge: "建议模式", desc: "生成建议，确认后应用", icon: ShieldCheck },
  { value: "auto", label: "自动执行", badge: "自动执行", desc: "校验通过后直接应用，可撤销", icon: Zap, warn: true },
];

function modeOption(mode: AgentMode): AgentModeOption {
  return AGENT_MODES.find((m) => m.value === mode) ?? AGENT_MODES[1];
}

function normalizeMode(value: unknown): AgentMode {
  return value === "read" || value === "auto" || value === "manual" ? value : "manual";
}

/**
 * 输入区下拉菜单：固定定位在整张输入卡片上方，跟随面板拖动，点击外部 / Esc 关闭。
 * 两个菜单共用同一套定位逻辑，避免一个贴着输入框、另一个跑到画布外。
 */
function useAnchoredMenu(
  open: boolean,
  buttonRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  width: number,
): { left: number; top: number } | null {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const button = buttonRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const panel = button.closest(".wf-agent")?.getBoundingClientRect();
      const card = button.closest(".wf-agent__composer-card")?.getBoundingClientRect();
      const height = menuRef.current?.offsetHeight || 160;
      const minLeft = (panel?.left ?? 0) + 6;
      const maxLeft = (panel?.right ?? window.innerWidth) - width - 6;
      const left = Math.max(minLeft, Math.min(rect.left, maxLeft));
      const anchorTop = card?.top ?? rect.top;
      const top = Math.max(8, anchorTop - height - 8);
      setPos((cur) => (cur && cur.left === left && cur.top === top ? cur : { left, top }));
    };
    // 首帧通过 rAF 定位，避免菜单以 (0,0) 闪一下
    let raf = requestAnimationFrame(function tick() {
      place();
      raf = requestAnimationFrame(tick);
    });
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (buttonRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, width, buttonRef, menuRef]);

  return pos;
}

/** 按工作流记忆的 Agent 输入偏好 */
interface AgentPrefs {
  thinking: string;
  mode: AgentMode;
  skills: string[];
  knowledge_bases: string[];
}

function emptyPrefs(): AgentPrefs {
  return { thinking: "none", mode: "manual", skills: [], knowledge_bases: [] };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

function readAgentPrefs(workflowId: string): AgentPrefs {
  try {
    const raw = localStorage.getItem(AGENT_PREFS_KEY);
    if (!raw) return emptyPrefs();
    const data = JSON.parse(raw) as Record<string, unknown> | null;
    const cur = data && typeof data === "object" ? data[workflowId] : null;
    if (!cur || typeof cur !== "object") return emptyPrefs();
    const pref = cur as Partial<AgentPrefs>;
    return {
      thinking: typeof pref.thinking === "string" && pref.thinking !== "" ? pref.thinking : "none",
      // 旧数据没有 mode 时补默认「手动审批」
      mode: normalizeMode(pref.mode),
      skills: stringList(pref.skills),
      knowledge_bases: stringList(pref.knowledge_bases),
    };
  } catch {
    return emptyPrefs();
  }
}

function writeAgentPrefs(workflowId: string, prefs: AgentPrefs): void {
  try {
    const raw = localStorage.getItem(AGENT_PREFS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    const map = (parsed && typeof parsed === "object")
      ? parsed as Record<string, AgentPrefs>
      : {};
    map[workflowId] = prefs;
    localStorage.setItem(AGENT_PREFS_KEY, JSON.stringify(map));
  } catch {
    /* 隐私模式或存储不可用时忽略 */
  }
}

function attachmentAllowed(file: File): boolean {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return ALLOWED_EXTENSIONS.has(ext);
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function AgentChatPanel({
  workflowId,
  workflowName,
  rightOffset = 10,
  onClose,
}: {
  workflowId: string;
  workflowName: string;
  /** 距离画布右边缘的基准距离；节点详情面板打开时由父级让位 */
  rightOffset?: number;
  onClose: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [busyProposal, setBusyProposal] = useState("");
  const [applied, setApplied] = useState<Record<string, { snapshotId: string }>>({});
  const [undone, setUndone] = useState<Set<string>>(() => new Set());
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [modeOpen, setModeOpen] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  /** 切换模式等短暂提示 */
  const [notice, setNotice] = useState("");
  const noticeTimer = useRef<number | null>(null);
  const modeBtnRef = useRef<HTMLButtonElement | null>(null);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const thinkingBtnRef = useRef<HTMLButtonElement | null>(null);
  const thinkingMenuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionRef = useRef<string>(newSessionId());
  const [width, setWidth] = useState(() => readWorkflowUiPrefs().agentWidth);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [attachments, setAttachments] = useState<AgentUploadFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachError, setAttachError] = useState("");
  const [model, setModel] = useState("");
  const [modelDisplay, setModelDisplay] = useState("");
  const [prefsState, setPrefsState] = useState<{ id: string; value: AgentPrefs }>(
    () => ({ id: workflowId, value: readAgentPrefs(workflowId) }),
  );
  /** 切换工作流时按新的 id 重新取记忆，避免旧工作流的偏好串到新画布 */
  const prefs = prefsState.id === workflowId
    ? prefsState.value
    : readAgentPrefs(workflowId);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const skills = useSkillStore((s) => s.skills);
  const skillsLoading = useSkillStore((s) => s.loading);
  const loadSkills = useSkillStore((s) => s.load);
  const kbBases = useKnowledgeStore((s) => s.bases);
  const kbLoading = useKnowledgeStore((s) => s.loading);
  const loadKb = useKnowledgeStore((s) => s.load);
  const selectedSkills = useMemo(() => new Set(prefs.skills), [prefs.skills]);
  const selectedKnowledge = useMemo(() => new Set(prefs.knowledge_bases), [prefs.knowledge_bases]);
  const dirty = useWorkflowStore((s) => s.dirty);
  const saving = useWorkflowStore((s) => s.saving);
  const currentRevision = useWorkflowStore((s) => s.current?.revision);
  const canApply = useMemo(() => !dirty && !saving, [dirty, saving]);
  const currentMode = modeOption(prefs.mode);
  const ModeIcon = currentMode.icon;
  const thinkingLabel = THINKING_OPTIONS.find((o) => o.value === prefs.thinking)?.label ?? "默认";
  const modePos = useAnchoredMenu(modeOpen, modeBtnRef, modeMenuRef, closeModeMenu, 240);
  const thinkingPos = useAnchoredMenu(thinkingOpen, thinkingBtnRef, thinkingMenuRef, closeThinkingMenu, 224);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending, error]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  /** 技能与知识库列表：store 已加载时直接复用，不会重复请求 */
  useEffect(() => {
    void loadSkills();
    void loadKb();
  }, [loadSkills, loadKb]);

  /** 只读展示全局模型名；失败时退回「全局模型」 */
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

  useEffect(() => () => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
  }, []);

  function flashNotice(text: string) {
    setNotice(text);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), 6000);
  }

  function closeModeMenu() {
    setModeOpen(false);
  }

  function closeThinkingMenu() {
    setThinkingOpen(false);
  }

  function changeMode(mode: AgentMode) {
    closeModeMenu();
    if (mode === prefs.mode) return;
    updatePrefs({ mode });
    // 旧建议按旧模式生成，切换后隐藏，避免在自动执行下被误用
    setDismissed((cur) => {
      const next = new Set(cur);
      for (const msg of messages) {
        const proposal = msg.proposal;
        if (proposal && !applied[proposal.id]) next.add(proposal.id);
      }
      return next;
    });
    flashNotice(`已切换为「${modeOption(mode).label}」；未应用的草稿修改将在下次发送时丢弃。`);
  }

  function updatePrefs(patch: Partial<AgentPrefs>) {
    const next = { ...prefs, ...patch };
    setPrefsState({ id: workflowId, value: next });
    writeAgentPrefs(workflowId, next);
  }

  function toggleSkill(id: string, checked: boolean) {
    const next = new Set(prefs.skills);
    if (checked) next.add(id); else next.delete(id);
    updatePrefs({ skills: [...next] });
  }

  function toggleKnowledge(id: string, checked: boolean) {
    const next = new Set(prefs.knowledge_bases);
    if (checked) next.add(id); else next.delete(id);
    updatePrefs({ knowledge_bases: [...next] });
  }

  /** 校验数量/大小/类型后逐个上传，失败只提示不回滚已成功的附件 */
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
          const msg = e instanceof Error ? e.message : String(e);
          setAttachError(`${file.name}：${msg}`);
        }
      }
    } finally {
      setUploading(false);
    }
    if (uploaded.length) setAttachments((cur) => [...cur, ...uploaded]);
  }

  /** 拖拽标题栏移动面板（限制在画布内） */
  function startMove(e: ReactPointerEvent<HTMLElement>) {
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

  /** 拖拽左侧边界调宽：向右拖变窄，向左拖变宽 */
  function startResize(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let finalW = startW;
    const onMove = (ev: PointerEvent) => {
      finalW = clampAgentWidth(startW + (startX - ev.clientX));
      setWidth(finalW);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("wf-resizing");
      if (finalW !== startW) updateWorkflowUiPrefs({ agentWidth: finalW });
    };
    document.body.classList.add("wf-resizing");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  async function send(text?: string) {
    const content = String(text ?? input).trim();
    if (!content || sending || uploading) return;
    // 自动执行会立即写盘；画布有未保存修改时必须先保存，避免自动写盘后被本地草稿覆盖
    if (prefs.mode === "auto" && useWorkflowStore.getState().dirty) {
      setError("自动执行前请先保存画布修改，避免覆盖未保存内容。");
      return;
    }
    const sentAttachments = attachments;
    setInput("");
    setError("");
    setAttachError("");
    setMessages((cur) => [...cur, {
      role: "user",
      content,
      attachmentNames: sentAttachments.length
        ? sentAttachments.map((a) => a.name)
        : undefined,
    }]);
    setSending(true);
    // 这些字段始终下发：清空选择时后端也要同步清空，而不是沿用会话里的旧值
    const options = {
      mode: prefs.mode,
      reasoning_effort: prefs.thinking,
      skills: [...prefs.skills],
      knowledge_bases: [...prefs.knowledge_bases],
    };
    try {
      const r = await sendCommand(
        "workflow.agent.chat",
        {
          // 后端新旧字段名并存：id 兼容当前实现，workflow_id 为新约定
          id: workflowId,
          workflow_id: workflowId,
          session_id: sessionRef.current,
          message: content,
          options,
          attachments: sentAttachments.map((a) => ({
            name: a.name,
            type: "file",
            value: a.path,
          })),
        },
        240000,
      );
      sessionRef.current = String(r.session_id || sessionRef.current);
      if (r.draft_reset) flashNotice("会话草稿已重置为最新画布");
      const rawProposal = r.proposal;
      const proposal = rawProposal && typeof rawProposal === "object"
        ? rawProposal as AgentProposal
        : undefined;
      // 自动执行成功：后端已写入画布，只需同步本地状态，不能再次调用 applyProposal
      if (proposal?.applied) {
        setApplied((cur) => ({
          ...cur,
          [proposal.id]: { snapshotId: String(r.snapshot_id ?? "") },
        }));
        setUndone((cur) => {
          if (!cur.has(proposal.id)) return cur;
          const next = new Set(cur);
          next.delete(proposal.id);
          return next;
        });
        if (r.workflow && typeof r.workflow === "object") {
          useWorkflowStore.getState().applyWorkflowDocument(
            normalizeWorkflow(r.workflow as Workflow),
          );
        }
      }
      const reply = String(r.reply ?? "").trim();
      const fallback = proposal?.applied
        ? "已自动应用本次修改，可随时撤销。"
        : proposal && prefs.mode !== "read"
          ? "我整理了一份修改建议，请确认后应用。"
          : "（模型没有返回内容，请重试）";
      setMessages((cur) => [...cur, {
        role: "assistant",
        content: reply || fallback,
        proposal,
      }]);
      if (sentAttachments.length) setAttachments([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }

  async function applyProposal(proposal: AgentProposal) {
    if (busyProposal || sending) return;
    setError("");
    await useWorkflowStore.getState().waitForSaveIdle();
    const store = useWorkflowStore.getState();
    if (!store.current || store.current.id !== workflowId) return;
    if (store.dirty) {
      setError("请先保存当前画布修改，再应用 Agent 建议。");
      return;
    }
    setBusyProposal(proposal.id);
    try {
      const r = await sendCommand("workflow.agent.apply", {
        id: workflowId,
        session_id: sessionRef.current,
        proposal_id: proposal.id,
        expected_revision: store.current.revision,
      }, 60000);
      const saved = normalizeWorkflow(r.workflow as Workflow);
      useWorkflowStore.getState().applyWorkflowDocument(saved);
      setApplied((cur) => ({
        ...cur,
        [proposal.id]: { snapshotId: String(r.snapshot_id ?? "") },
      }));
      setUndone((cur) => {
        if (!cur.has(proposal.id)) return cur;
        const next = new Set(cur);
        next.delete(proposal.id);
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyProposal("");
    }
  }

  async function undoProposal(proposal: AgentProposal) {
    if (busyProposal || sending) return;
    setError("");
    await useWorkflowStore.getState().waitForSaveIdle();
    const store = useWorkflowStore.getState();
    if (!store.current || store.current.id !== workflowId) return;
    if (store.dirty) {
      setError("请先保存当前画布修改，再撤销 Agent 修改。");
      return;
    }
    setBusyProposal(proposal.id);
    try {
      const r = await sendCommand("workflow.agent.undo", {
        id: workflowId,
        session_id: sessionRef.current,
        expected_revision: store.current.revision,
      }, 60000);
      const saved = normalizeWorkflow(r.workflow as Workflow);
      useWorkflowStore.getState().applyWorkflowDocument(saved);
      setApplied((cur) => {
        const next = { ...cur };
        delete next[proposal.id];
        return next;
      });
      setUndone((cur) => new Set(cur).add(proposal.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyProposal("");
    }
  }

  return (
    <aside
      className="wf-agent"
      style={{
        width,
        right: rightOffset,
        maxWidth: `calc(100% - ${rightOffset + 12}px)`,
        transform: `translate(${offset.x}px, ${offset.y}px)`,
      }}
      aria-label="画布 Agent"
    >
      <div
        className="wf-agent__resizer"
        title="拖动调整宽度"
        onPointerDown={startResize}
      >
        <span className="wf-agent__grip" />
      </div>
      <header className="wf-agent__head" title="拖动移动面板" onPointerDown={startMove}>
        <div className="wf-agent__title">
          <span className="wf-agent__logo"><Sparkles size={14} /></span>
          <strong>画布 Agent</strong>
          <span className={
            "wf-agent__badge"
            + (prefs.mode === "read" ? " wf-agent__badge--read" : "")
            + (prefs.mode === "auto" ? " wf-agent__badge--auto" : "")
          }>
            {modeOption(prefs.mode).badge}
          </span>
        </div>
        <div className="wf-agent__actions">
          <button
            className="wf-agent__icon"
            title="清空对话"
            disabled={messages.length === 0 || sending}
            onClick={() => {
              setMessages([]);
              setError("");
              setApplied({});
              setUndone(new Set());
              setDismissed(new Set());
              setNotice("");
              closeModeMenu();
              sessionRef.current = newSessionId();
            }}
          >
            <Trash2 size={14} />
          </button>
          <button className="wf-agent__icon" title="收起" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
      </header>

      {notice ? (
        <div className={`wf-agent__notice${prefs.mode === "auto" ? " is-warn" : ""}`}>{notice}</div>
      ) : null}

      <div className="wf-agent__body" ref={listRef}>
        {messages.length === 0 ? (
          <div className="wf-agent__welcome">
            <div className="wf-agent__hello">
              <span className="wf-agent__hello-icon"><Sparkles size={18} /></span>
              <span>你好，我是画布 Agent</span>
            </div>
            <h2 className="wf-agent__hero">从一个想法开始</h2>
            <p className="wf-agent__desc">
              {prefs.mode === "read"
                ? <>读取当前画布「{workflowName}」并回答问题、分析问题，不会修改画布。</>
                : prefs.mode === "auto"
                  ? <>读取当前画布「{workflowName}」，生成并自动应用通过校验的修改，每次修改都可撤销。</>
                  : <>描述你想搭建或修改的流程，我会读取当前画布「{workflowName}」，
                      生成节点、参数与连线建议，确认后才会写入画布。</>}
            </p>

            <div className="wf-agent__suggestions">
              {SUGGESTIONS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    className="wf-agent__suggestion"
                    onClick={() => void send(item.prompt)}
                  >
                    <span className="wf-agent__suggestion-icon"><Icon size={15} /></span>
                    <span className="wf-agent__suggestion-text">
                      <strong>{item.title}</strong>
                      <span>{item.desc}</span>
                    </span>
                    <span className="wf-agent__suggestion-arrow">↗</span>
                  </button>
                );
              })}
            </div>

            <p className="wf-agent__hint">
              {prefs.mode === "read"
                ? "只读模式只会读取画布；切换为手动审批或自动执行后可生成修改。"
                : prefs.mode === "auto"
                  ? "自动执行会直接应用通过校验的修改，并自动保留快照以便撤销。"
                  : "Agent 只修改会话内的草稿；点击「应用修改」后才会写入工作流，并自动保留快照。"}
            </p>
          </div>
        ) : (
          <div className="wf-agent__messages">
            {messages.map((msg, index) => (
              <div
                key={`${msg.role}-${index}`}
                className={`wf-agent__msg wf-agent__msg--${msg.role}`}
              >
                {msg.role === "assistant" ? (
                  <span className="wf-agent__avatar"><Sparkles size={12} /></span>
                ) : null}
                <div className="wf-agent__msg-body">
                  <div className="wf-agent__bubble">{msg.content}</div>
                  {msg.role === "user" && msg.attachmentNames?.length ? (
                    <div className="wf-agent__msg-attachments">
                      {msg.attachmentNames.map((name, i) => (
                        <span className="wf-agent__msg-attachment" key={`${name}-${i}`} title={name}>
                          <Paperclip size={10} />
                          <span className="wf-agent__msg-attachment-name">{name}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {msg.proposal && !dismissed.has(msg.proposal.id) ? (
                    <AgentProposalCard
                      proposal={msg.proposal}
                      busy={busyProposal === msg.proposal.id}
                      canApply={canApply}
                      applied={Boolean(applied[msg.proposal.id])}
                      undone={undone.has(msg.proposal.id)}
                      currentRevision={currentRevision}
                      onApply={() => void applyProposal(msg.proposal!)}
                      onUndo={() => void undoProposal(msg.proposal!)}
                      onDismiss={() => setDismissed((cur) => new Set(cur).add(msg.proposal!.id))}
                    />
                  ) : null}
                </div>
              </div>
            ))}
            {sending ? (
              <div className="wf-agent__msg wf-agent__msg--assistant">
                <span className="wf-agent__avatar"><Sparkles size={12} /></span>
                <div className="wf-agent__bubble wf-agent__bubble--thinking">
                  <Loader2 size={13} className="spin" />{" "}
                  {prefs.mode === "read"
                    ? "正在分析画布…"
                    : prefs.mode === "auto"
                      ? "正在分析并执行修改…"
                      : "正在分析画布并生成建议…"}
                </div>
              </div>
            ) : null}
            {error ? <div className="wf-agent__error">{error}</div> : null}
          </div>
        )}
      </div>

      <div className="wf-agent__composer">
        <div className="wf-agent__composer-card">
          {attachments.length > 0 ? (
            <div className="wf-agent__attachments">
              {attachments.map((a) => (
                <span className="wf-agent__attachment" key={a.id || `${a.name}-${a.path}`}>
                  <Paperclip size={11} />
                  <span className="wf-agent__attachment-name" title={a.name}>{a.name}</span>
                  {formatSize(a.size) ? (
                    <span className="wf-agent__attachment-size">{formatSize(a.size)}</span>
                  ) : null}
                  <button
                    type="button"
                    className="wf-agent__attachment-del"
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
          {attachError ? <div className="wf-agent__attach-error">{attachError}</div> : null}
          <textarea
            ref={inputRef}
            className="wf-agent__input"
            value={input}
            rows={2}
            placeholder={prefs.mode === "read"
              ? "提问或分析当前流程…（Enter 发送，Shift + Enter 换行）"
              : "描述你想搭建或修改的流程…（Enter 发送，Shift + Enter 换行）"}
            spellCheck={false}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="wf-agent__composer-bar">
            <div className="wf-agent__composer-left">
              <span
                className="wf-agent__model"
                title={model ? `上游模型：${model}` : "当前全局模型，可在设置 → 模型管理中修改"}
              >
                <Bot size={13} />
                <span className="wf-agent__model-name">{modelDisplay || model || "全局模型"}</span>
                <span className="wf-agent__model-badge">全局</span>
              </span>
              <span className="wf-agent__model-sep">·</span>
              <button
                ref={thinkingBtnRef}
                type="button"
                className="wf-agent__mode wf-agent__thinking-btn"
                title="思考等级"
                aria-haspopup="menu"
                aria-expanded={thinkingOpen}
                disabled={sending}
                onClick={() => {
                  if (thinkingOpen) closeThinkingMenu();
                  else {
                    closeModeMenu();
                    setThinkingOpen(true);
                  }
                }}
              >
                <Brain size={13} />
                <span className="wf-agent__mode-label">{thinkingLabel}</span>
                <ChevronDown size={12} className="wf-agent__mode-caret" />
              </button>
              {thinkingOpen ? createPortal(
                <div
                  ref={thinkingMenuRef}
                  className="wf-agent-mode-menu wf-agent-thinking-menu"
                  role="menu"
                  style={{
                    left: thinkingPos?.left ?? 0,
                    top: thinkingPos?.top ?? 0,
                    visibility: thinkingPos ? "visible" : "hidden",
                  }}
                >
                  <div className="wf-agent-thinking-menu__grid">
                    {THINKING_OPTIONS.map((option) => {
                      const active = prefs.thinking === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={
                            "wf-agent-thinking-menu__item"
                            + (active ? " is-active" : "")
                          }
                          onClick={() => {
                            updatePrefs({ thinking: option.value });
                            closeThinkingMenu();
                          }}
                        >
                          <span>{option.label}</span>
                          {active ? <Check size={12} /> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>,
                document.body,
              ) : null}
              <button
                ref={modeBtnRef}
                type="button"
                className={
                  "wf-agent__mode"
                  + (prefs.mode === "auto" ? " is-warn" : "")
                }
                title={"Agent 模式：" + currentMode.label}
                aria-haspopup="menu"
                aria-expanded={modeOpen}
                disabled={sending}
                onClick={() => {
                  if (modeOpen) closeModeMenu();
                  else {
                    closeThinkingMenu();
                    setModeOpen(true);
                  }
                }}
              >
                <ModeIcon size={13} />
                <span className="wf-agent__mode-label">{currentMode.label}</span>
                <ChevronDown size={12} className="wf-agent__mode-caret" />
              </button>
              {modeOpen ? createPortal(
                <div
                  ref={modeMenuRef}
                  className="wf-agent-mode-menu"
                  role="menu"
                  style={{
                    left: modePos?.left ?? 0,
                    top: modePos?.top ?? 0,
                    visibility: modePos ? "visible" : "hidden",
                  }}
                >
                  {AGENT_MODES.map((option) => {
                    const Icon = option.icon;
                    const active = prefs.mode === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={
                          "wf-agent-mode-menu__item"
                          + (active ? " is-active" : "")
                          + (option.warn ? " is-warn" : "")
                        }
                        onClick={() => changeMode(option.value)}
                      >
                        <span className="wf-agent-mode-menu__icon"><Icon size={13} /></span>
                        <span className="wf-agent-mode-menu__text">
                          <strong>{option.label}</strong>
                          <span>{option.desc}</span>
                        </span>
                        <span className="wf-agent-mode-menu__check">
                          {active ? <Check size={13} /> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>,
                document.body,
              ) : null}
            </div>
            <div className="wf-agent__composer-right">
              <input
                ref={fileRef}
                className="wf-agent__file"
                type="file"
                multiple
                accept=".png,.jpg,.jpeg,.webp,.gif,.bmp,.pdf,.txt,.md,.json,.csv,.yaml,.yml,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  void addFiles(files);
                }}
              />
              <button
                type="button"
                className="wf-agent__tool"
                title="添加附件"
                disabled={sending || uploading}
                onClick={() => fileRef.current?.click()}
              >
                {uploading ? <Loader2 size={14} className="spin" /> : <Paperclip size={15} />}
              </button>
              <AgentSkillPicker
                compact
                skills={skills}
                selected={selectedSkills}
                loading={skillsLoading}
                onToggle={toggleSkill}
              />
              <AgentKnowledgePicker
                compact
                bases={kbBases}
                selected={selectedKnowledge}
                loading={kbLoading}
                onToggle={toggleKnowledge}
              />
              <button
                className="wf-agent__send"
                title="发送"
                disabled={sending || uploading || !input.trim() || (prefs.mode === "auto" && dirty)}
                onClick={() => void send()}
              >
                {sending ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} />}
              </button>
            </div>
          </div>
          <div className="wf-agent__composer-hint">
            {dirty
              ? prefs.mode === "auto"
                ? "有未保存修改 · 请先保存再自动执行"
                : prefs.mode === "read"
                  ? "有未保存修改 · 当前分析的是已保存版本"
                  : "有未保存修改 · 请先保存再应用"
              : prefs.mode === "read"
                ? "只读模式 · 仅分析，不写入画布"
                : prefs.mode === "auto"
                  ? "自动执行 · 校验通过后直接应用，可撤销"
                  : "建议模式 · 改动需确认后应用"}
          </div>
        </div>
      </div>
    </aside>
  );
}
