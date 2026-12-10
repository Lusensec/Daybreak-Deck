import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, Loader2, RotateCcw, Sparkles, X } from "lucide-react";
import { sendCommand } from "../services/ws";
import "./PromptOptimizeDialog.css";

export type PromptOptimizeKind =
  | "agent_task"
  | "agent_system"
  | "agent_description"
  | "subagent_description"
  | "subagent_system"
  | "subagent_prefix"
  | "memory_global"
  | "memory_agent";

type Props = {
  kind: PromptOptimizeKind;
  title: string;
  original: string;
  context?: Record<string, unknown>;
  onClose: () => void;
  onApply: (text: string) => void;
};

type OptimizeResult = {
  optimized?: unknown;
  model?: unknown;
  warnings?: unknown;
  usage?: unknown;
};

function varTokens(text: string): string[] {
  const out: string[] = [];
  const re = /\$\{([^}]*[A-Za-z0-9_\u4e00-\u9fff][^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) out.push(`\${${match[1]}}`);
  return out;
}

function diffTokens(base: string[], changed: string[]) {
  const count = (items: string[]) => {
    const map = new Map<string, number>();
    for (const item of items) map.set(item, (map.get(item) || 0) + 1);
    return map;
  };
  const left = count(base);
  const right = count(changed);
  const missing: string[] = [];
  const added: string[] = [];
  for (const [token, n] of left) {
    const rest = n - (right.get(token) || 0);
    for (let i = 0; i < rest; i += 1) missing.push(token);
  }
  for (const [token, n] of right) {
    const rest = n - (left.get(token) || 0);
    for (let i = 0; i < rest; i += 1) added.push(token);
  }
  return { missing, added };
}

export function PromptOptimizeDialog({
  kind, title, original, context, onClose, onApply,
}: Props) {
  const [loading, setLoading] = useState(false);
  const [edited, setEdited] = useState("");
  const [model, setModel] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState("");
  const requestRef = useRef(0);

  async function run() {
    const id = requestRef.current + 1;
    requestRef.current = id;
    setLoading(true);
    setError("");
    try {
      const result = (await sendCommand("prompt.optimize", {
        kind,
        text: original,
        context: context ?? {},
      })) as OptimizeResult;
      if (id !== requestRef.current) return;
      const text = typeof result.optimized === "string" ? result.optimized : "";
      setEdited(text);
      setModel(typeof result.model === "string" ? result.model : "");
      setWarnings(Array.isArray(result.warnings) ? result.warnings.map(String) : []);
    } catch (e) {
      if (id !== requestRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (id === requestRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    void run();
    return () => { requestRef.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { missing, added } = useMemo(
    () => diffTokens(varTokens(original), varTokens(edited)),
    [original, edited],
  );
  const canApply = !loading && !!edited.trim()
    && missing.length === 0 && added.length === 0;
  const action = original.trim() ? "优化" : "生成";

  return createPortal(
    <div
      className="wf-promptopt-mask"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="wf-promptopt" role="dialog" aria-modal="true">
        <div className="wf-promptopt__head">
          <div className="wf-promptopt__title">
            <Sparkles size={15} /> {action}{title}
          </div>
          <div className="wf-promptopt__sub">
            {model ? `模型：${model}` : "使用设置页的全局 AI 模型"}
          </div>
          <button className="wf-promptopt__close" title="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="wf-promptopt__body">
          <label className="wf-promptopt__col">
            <span>原文</span>
            <textarea
              className="wf-promptopt__text"
              value={original}
              readOnly
              spellCheck={false}
              placeholder="（空，将根据上下文生成）"
            />
          </label>
          <label className="wf-promptopt__col">
            <span>优化结果（可直接编辑）</span>
            <textarea
              className="wf-promptopt__text"
              value={loading ? "" : edited}
              spellCheck={false}
              placeholder={loading ? "正在优化…" : ""}
              onChange={(e) => setEdited(e.target.value)}
            />
          </label>
        </div>

        <div className="wf-promptopt__status">
          {loading ? (
            <div className="wf-promptopt__loading">
              <Loader2 size={13} className="spin" /> 正在调用全局模型优化…
            </div>
          ) : null}
          {error ? (
            <div className="wf-promptopt__error">
              <AlertTriangle size={13} /> {error}
            </div>
          ) : null}
          {!loading && !error && warnings.length > 0 ? (
            <div className="wf-promptopt__warn">
              <AlertTriangle size={13} />
              <div>{warnings.map((w, i) => <div key={i}>{w}</div>)}</div>
            </div>
          ) : null}
          {missing.length > 0 ? (
            <div className="wf-promptopt__var">
              缺少变量：{missing.join("、")}。补回后才能应用。
            </div>
          ) : null}
          {added.length > 0 ? (
            <div className="wf-promptopt__var">
              新增变量：{added.join("、")}。删除或改正后才能应用。
            </div>
          ) : null}
        </div>

        <div className="wf-promptopt__foot">
          <button
            className="wf-promptopt__btn"
            disabled={loading}
            onClick={() => void run()}
          >
            <RotateCcw size={12} /> 重新优化
          </button>
          <div className="wf-promptopt__grow" />
          <button className="wf-promptopt__btn" onClick={onClose}>取消</button>
          <button
            className="wf-promptopt__btn is-primary"
            disabled={!canApply}
            onClick={() => { onApply(edited.trim()); onClose(); }}
          >
            <Check size={12} /> 使用优化版本
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
