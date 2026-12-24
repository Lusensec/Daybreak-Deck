import { create } from "zustand";
import { useMemo } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, XCircle, Info, X, ArrowRight } from "lucide-react";
import "./toast.css";

export type ToastKind = "ok" | "err" | "info";

interface ToastItem {
  id: number;
  kind: ToastKind;
  text: string;
  /** 可选动作按钮文案（如「查看」→ 跳 Agent 详情）；缺省不渲染按钮 */
  action?: string;
  onAction?: () => void;
}

interface ToastStore {
  items: ToastItem[];
  push: (kind: ToastKind, text: string, ttl?: number, opts?: { action?: string; onAction?: () => void }) => void;
  remove: (id: number) => void;
}

let _seq = 0;
const TOAST_TTL = 3600; // 自动消失毫秒

export const useToastStore = create<ToastStore>((set) => ({
  items: [],
  push: (kind, text, ttl, opts) => {
    const id = ++_seq;
    set((s) => ({ items: [...s.items.slice(-4), { id, kind, text, action: opts?.action, onAction: opts?.onAction }] })); // 最多堆叠 5 条
    setTimeout(() => set((s) => ({ items: s.items.filter((i) => i.id !== id) })), ttl ?? TOAST_TTL);
  },
  remove: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),
}));

/** 便捷 hook：toast.ok("模型已添加") / toast.err(...) / toast.info(...)
 *  v2.3.5：返回值必须稳定（useMemo），否则把它放进 useEffect 依赖的组件
 *  （如 BrowserPage 的 browser.attach 副作用）会在每次 render（包括地址栏每敲一个字）
 *  重跑，导致原生 WebView2 反复抢焦点、键盘输入落进网页。 */
export function useToast() {
  const push = useToastStore((s) => s.push);
  return useMemo(
    () => ({
      ok: (t: string) => push("ok", t),
      err: (t: string, ttl?: number) => push("err", t, ttl),
      info: (t: string) => push("info", t),
      // 带动作按钮的推送（Agent 状态指示点：完成/失败 toast +「查看」跳详情）
      push,
    }),
    [push],
  );
}

/** 渲染在 body 右上角的全局提示框堆栈（z-index 高于模态框） */
export function ToastHost() {
  const items = useToastStore((s) => s.items);
  const remove = useToastStore((s) => s.remove);
  if (items.length === 0) return null;
  return createPortal(
    <div className="toast-host">
      {items.map((t) => {
        const Icon = t.kind === "ok" ? CheckCircle2 : t.kind === "err" ? XCircle : Info;
        return (
          <div key={t.id} className={`toast toast--${t.kind}`} role="status">
            <Icon size={15} />
            <span className="toast__text">{t.text}</span>
            {t.action ? (
              <button
                className="toast__action"
                onClick={() => { t.onAction?.(); }}
              >
                {t.action}
                <ArrowRight size={12} aria-hidden />
              </button>
            ) : null}
            <button className="toast__close" onClick={() => remove(t.id)} title="关闭">
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}
