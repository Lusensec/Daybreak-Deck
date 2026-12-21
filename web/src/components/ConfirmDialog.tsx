import { useEffect, useRef } from "react";
import { create } from "zustand";
import { AlertTriangle, Info, X } from "lucide-react";
import { useFocusTrap } from "../hooks/useFocusTrap";
import "./ConfirmDialog.css";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  /** 绿色第三按钮（如「保存跳转」）；仅在 confirmChoice 下会返回 "save" */
  saveText?: string;
  danger?: boolean;
  tone?: "warn" | "danger" | "info";
}

/** 三态结果：确认 / 取消（含 Esc、遮罩、×）/ 绿色附加动作 */
export type ConfirmChoice = "confirm" | "cancel" | "save";

type DialogKind = "confirm" | "alert";

interface DialogState {
  kind: DialogKind;
  options: ConfirmOptions;
  resolve: ((value: ConfirmChoice) => void) | null;
  open: (kind: DialogKind, options: ConfirmOptions) => Promise<ConfirmChoice>;
  close: (value: ConfirmChoice) => void;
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
    if (get().resolve) return Promise.resolve("cancel");
    return new Promise<ConfirmChoice>((resolveFn) => {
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
  return useDialogStore.getState().open("confirm", normalize(options)).then((v) => v === "confirm");
}

/** 自绘提示框：仅一个「知道了」按钮 */
export function alertOpen(options: string | ConfirmOptions): Promise<boolean> {
  return useDialogStore.getState().open("alert", normalize(options)).then((v) => v === "confirm");
}

/** 三态确认框：options.saveText 提供时多一个绿色按钮，点击返回 "save" */
export function confirmChoice(options: string | ConfirmOptions): Promise<ConfirmChoice> {
  return useDialogStore.getState().open("confirm", normalize(options));
}

/** AppShell 顶层挂载（与 PromptDialogHost 同级） */
export function ConfirmDialogHost() {
  const kind = useDialogStore((s) => s.kind);
  const options = useDialogStore((s) => s.options);
  const resolve = useDialogStore((s) => s.resolve);
  const close = useDialogStore((s) => s.close);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // 焦点陷阱：打开时聚焦主按钮，Tab 在弹框内循环，关闭后焦点归还原元素
  useFocusTrap(dialogRef, !!resolve, confirmRef);

  useEffect(() => {
    if (!resolve) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close("cancel");
      else if (e.key === "Enter") close("confirm");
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
      onMouseDown={(e) => { if (e.target === e.currentTarget) close("cancel"); }}
    >
      <div
        ref={dialogRef}
        className={"confirm-dialog" + (danger ? " is-danger" : "")}
        role="alertdialog"
        aria-modal="true"
        tabIndex={-1}
      >
        <div className="confirm-dialog__head">
          <span className="confirm-dialog__icon"><Icon size={18} /></span>
          <div className="confirm-dialog__title">{options.title}</div>
          <button className="confirm-dialog__close" title="关闭" aria-label="关闭" onClick={() => close("cancel")}>
            <X size={15} />
          </button>
        </div>
        {options.message ? <p className="confirm-dialog__body">{options.message}</p> : null}
        <div className="confirm-dialog__actions">
          {kind === "confirm" ? (
            <button className="confirm-dialog__btn" onClick={() => close("cancel")}>{cancelText}</button>
          ) : null}
          <button
            ref={confirmRef}
            className={"confirm-dialog__btn " + (danger ? "danger" : "primary")}
            onClick={() => close("confirm")}
          >
            {confirmText}
          </button>
          {kind === "confirm" && options.saveText ? (
            <button className="confirm-dialog__btn save" onClick={() => close("save")}>
              {options.saveText}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
