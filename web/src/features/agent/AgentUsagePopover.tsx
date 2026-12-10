import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { sendCommand } from "../../services/ws";
import "./AgentUsagePopover.css";

interface UsageStats {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  rounds: number;
  session_count: number;
}

/** token 数紧凑化：万位以上转 K/M */
function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

/** Agent 累计 token 用量浮层：由对话区头部「用量」按钮触发，
 *  数据源为 agent.usage.stats（聚合各会话落盘的 work.usage）。 */
export function AgentUsagePopover({ agentId, onClose }: {
  agentId: string;
  onClose: () => void;
}) {
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let canceled = false;
    void (async () => {
      try {
        const r = await sendCommand("agent.usage.stats", { id: agentId });
        if (canceled) return;
        setStats({
          prompt_tokens: Number(r.prompt_tokens ?? 0),
          completion_tokens: Number(r.completion_tokens ?? 0),
          total_tokens: Number(r.total_tokens ?? 0),
          rounds: Number(r.rounds ?? 0),
          session_count: Number(r.session_count ?? 0),
        });
      } catch (e) {
        if (!canceled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { canceled = true; };
  }, [agentId]);

  useEffect(() => {
    // 点击浮层外部关闭；触发按钮自身的开关交给父级处理，避免先关后开
    function onDocDown(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest(".agent-usage-pop")) return;
      if (target.closest("[data-agent-usage-toggle]")) return;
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

  return (
    <div className="agent-usage-pop" role="dialog" aria-label="Token 用量">
      <div className="agent-usage-pop__head">Token 用量（累计）</div>
      {error ? (
        <div className="agent-usage-pop__state agent-usage-pop__state--error">
          加载失败：{error}
        </div>
      ) : !stats ? (
        <div className="agent-usage-pop__state">
          <Loader2 size={13} className="spin" /> 加载中…
        </div>
      ) : (
        <>
          <div className="agent-usage-pop__total">
            <span className="agent-usage-pop__num">{fmt(stats.total_tokens)}</span>
            <span>tokens</span>
          </div>
          <div className="agent-usage-pop__rows">
            <div className="agent-usage-pop__row">
              <span>提示词</span><b>{fmt(stats.prompt_tokens)}</b>
            </div>
            <div className="agent-usage-pop__row">
              <span>生成</span><b>{fmt(stats.completion_tokens)}</b>
            </div>
            <div className="agent-usage-pop__row">
              <span>对话轮次</span><b>{stats.rounds} 轮</b>
            </div>
            <div className="agent-usage-pop__row">
              <span>有量会话</span><b>{stats.session_count} 个</b>
            </div>
          </div>
          <div className="agent-usage-pop__hint">
            统计该 Agent 所有会话落盘的 token 用量；重置会话会移除对应记录。
          </div>
        </>
      )}
    </div>
  );
}
