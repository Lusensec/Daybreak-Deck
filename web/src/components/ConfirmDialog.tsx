import { useEffect, useRef } from "react";
import { create } from "zustand";
import { AlertTriangle, Info, X } from "lucide-react";
import "./ConfirmDialog.css";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  tone?: "warn" | "danger" | "info";
}

type DialogKind = "confirm" | "alert";

interface DialogState {
  kind: DialogKind;
  options: ConfirmOptions;
  resolve: ((value: boolean) => void) | null;
  open: (kind: DialogKind, options: ConfirmOptions) => Promise<boolean>;
  close: (value: boolean) => void;
}

function normalize(options: string | ConfirmOptions): ConfirmOptions {
  return typeof options === "string" ? { title: options } : options;
}

const useDialogStore = create<DialogState>((set, get) => ({
  kind: "confirm",
  options: { title: "" },
  resolve: null,

  open(kind, options) {
    // 已有弹框不叠加：后到的确认直接按取消处理
    if (get().resolve) return Promise.resolve(false);
    return new Promise<boolean>((resolveFn) => {
      set({ kind, options, resolve: resolveFn });
    });
  },

  close(value) {
    const resolveFn = get().resolve;
    if (!resolveFn) return;
    set({ resolve: null });
    resolveFn(value);
  },
}));

/** 自绘确认框：返回 true = 确认，false = 取消/关闭 */
export function confirmOpen(options: string | ConfirmOptions): Promise<boolean> {
  return useDialogStore.getState().open("confirm", normalize(options));
}

/** 自绘提示框：仅一个「知道了」按钮 */
export function alertOpen(options: string | ConfirmOptions): Promise<boolean> {
  return useDialogStore.getState().open("alert", normalize(options));
}

/** AppShell 顶层挂载（与 PromptDialogHost 同级） */
export function ConfirmDialogHost() {
  const kind = useDialogStore((s) => s.kind);
  const options = useDialogStore((s) => s.options);
  const resolve = useDialogStore((s) => s.resolve);
  const close = useDialogStore((s) => s.close);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!resolve) return;
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(false);
      else if (e.key === "Enter") close(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [resolve, close]);

  if (!resolve) return null;

  const danger = options.danger || options.tone === "danger";
  const Icon = danger || options.tone === "warn" ? AlertTriangle : Info;
  const confirmText = options.confirmText || (kind === "alert" ? "知道了" : "确定");
  const cancelText = options.cancelText || "取消";

  return (
    <div
      className="confirm-mask"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(false); }}
    >
      <div
        className={"confirm-dialog" + (danger ? " is-danger" : "")}
        role="alertdialog"
        aria-modal="true"
      >
        <div className="confirm-dialog__head">
          <span className="confirm-dialog__icon"><Icon size={18} /></span>
          <div className="confirm-dialog__title">{options.title}</div>
          <button className="confirm-dialog__close" title="关闭" onClick={() => close(false)}>
            <X size={15} />
          </button>
        </div>
        {options.message ? <p className="confirm-dialog__body">{options.message}</p> : null}
        <div className="confirm-dialog__actions">
          {kind === "confirm" ? (
            <button className="confirm-dialog__btn" onClick={() => close(false)}>{cancelText}</button>
          ) : null}
          <button
            ref={confirmRef}
            className={"confirm-dialog__btn " + (danger ? "danger" : "primary")}
            onClick={() => close(true)}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}
