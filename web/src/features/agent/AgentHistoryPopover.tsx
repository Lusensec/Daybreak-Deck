import { useEffect, useState } from "react";
import { Loader2, Pencil, Sparkles } from "lucide-react";
import { sendCommand } from "../../services/ws";
import { promptOpen } from "../../components/PromptDialog";
import { useToast } from "../../components/toast";
import "./AgentHistoryPopover.css";

interface AgentSessionSummary {
  session_id: string;
  kind: "main" | "debug";
  title: string;
  message_count: number;
  updated_at: string;
}

interface AgentHistoryPopoverProps {
  agentId: string;
  currentSessionId: string;
  onSelect: (sessionId: string) => void;
  onClose: () => void;
  /** 手动改名 / AI 命名生效后上报新标题（父级据此同步对话区左上角，仅当前会话需要） */
  onRenamed?: (sessionId: string, title: string) => void;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 历史会话时间：省略年份，列表里只看最近的时间点 */
function formatUpdatedAt(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function normalizeSessions(raw: unknown): AgentSessionSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
    .map((item) => ({
      session_id: String(item.session_id ?? ""),
      kind: item.kind === "debug" ? "debug" as const : "main" as const,
      title: String(item.title ?? ""),
      message_count: Number(item.message_count) || 0,
      updated_at: String(item.updated_at ?? ""),
    }))
    .filter((item) => item.session_id);
}

/** 对话区标题栏的历史会话浮层：由父级按钮控制显隐，点击外部或 Esc 关闭 */
export function AgentHistoryPopover({
  agentId,
  currentSessionId,
  onSelect,
  onRenamed,
  onClose,
}: AgentHistoryPopoverProps) {
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // 正在 AI 命名的会话（按钮转圈，防重复触发）
  const [namingId, setNamingId] = useState("");
  const toast = useToast();

  useEffect(() => {
    let canceled = false;
    void (async () => {
      setLoading(true);
      setError("");
      try {
        const r = await sendCommand("agent.sessions.list", { id: agentId });
        if (!canceled) setSessions(normalizeSessions(r.sessions));
      } catch (e) {
        if (!canceled) setError(`加载历史对话失败：${errText(e)}`);
      } finally {
        if (!canceled) setLoading(false);
      }
    })();
    return () => { canceled = true; };
  }, [agentId]);

  useEffect(() => {
    // 点击浮层外部关闭；触发按钮自身的开关交给父级处理，避免先关后开
    function onDocDown(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest(".agents-history")) return;
      if (target.closest("[data-agent-history-toggle]")) return;
      onClose();
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  // AI 命名：模型把会话压成简短名称（后端落盘 title），成功后刷新本地列表项
  async function autoName(item: AgentSessionSummary) {
    if (namingId) return;
    setNamingId(item.session_id);
    try {
      const r = await sendCommand("agent.session.autoname", {
        id: agentId, session_id: item.session_id,
      });
      const title = String(r.title ?? "");
      if (title) {
        setSessions((cur) => cur.map((s) =>
          s.session_id === item.session_id ? { ...s, title } : s));
        onRenamed?.(item.session_id, title);
      }
      toast.ok(`已命名为「${title}」`);
    } catch (e) {
      toast.err(`AI 命名失败：${errText(e)}`);
    } finally {
      setNamingId("");
    }
  }

  // 手动改名：弹输入框（取消/空值不动作）
  async function rename(item: AgentSessionSummary) {
    const t = await promptOpen("重命名对话", item.title || item.session_id);
    if (t === null || !t.trim()) return;
    try {
      const r = await sendCommand("agent.session.rename", {
        id: agentId, session_id: item.session_id, title: t.trim(),
      });
      const title = String(r.title ?? t.trim());
      setSessions((cur) => cur.map((s) =>
        s.session_id === item.session_id ? { ...s, title } : s));
      onRenamed?.(item.session_id, title);
      toast.ok(`已重命名为「${title}」`);
    } catch (e) {
      toast.err(`重命名失败：${errText(e)}`);
    }
  }

  return (
    <div className="agents-history" role="dialog" aria-label="历史对话">
      <div className="agents-history__head">历史对话</div>
      {loading ? (
        <div className="agents-history__state">
          <Loader2 size={13} className="spin" /> 加载中…
        </div>
      ) : error ? (
        <div className="agents-history__state agents-history__state--error">{error}</div>
      ) : sessions.length === 0 ? (
        <div className="agents-history__state">暂无历史对话</div>
      ) : (
        <div className="agents-history__list">
          {sessions.map((item) => {
            const active = item.session_id === currentSessionId;
            return (
              <button
                type="button"
                key={item.session_id}
                className={"agents-history__item" + (active ? " is-current" : "")}
                title={item.title || item.session_id}
                onClick={() => {
                  onSelect(item.session_id);
                  onClose();
                }}
              >
                <div className="agents-history__row">
                  <span className={`agents-history__kind agents-history__kind--${item.kind}`}>
                    {item.kind === "debug" ? "调试" : "主会话"}
                  </span>
                  <span className="agents-history__title">{item.title || item.session_id}</span>
                  <span className="agents-history__actions">
                    <span
                      className="agents-history__action"
                      title="AI 命名"
                      onClick={(e) => {
                        e.stopPropagation();
                        void autoName(item);
                      }}
                    >
                      {namingId === item.session_id
                        ? <Loader2 size={11} className="spin" />
                        : <Sparkles size={11} />}
                    </span>
                    <span
                      className="agents-history__action"
                      title="手动改名"
                      onClick={(e) => {
                        e.stopPropagation();
                        void rename(item);
                      }}
                    >
                      <Pencil size={11} />
                    </span>
                  </span>
                </div>
                <div className="agents-history__meta">
                  <span>{item.message_count} 条消息</span>
                  {formatUpdatedAt(item.updated_at) ? (
                    <span>{formatUpdatedAt(item.updated_at)}</span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
