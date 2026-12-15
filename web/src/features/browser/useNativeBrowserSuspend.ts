import { useEffect, useRef, useState } from "react";

/**
 * 原生浏览器（WinForms 子窗口）的浮层联动共享 hook。
 *
 * 原生浏览器控件是挂到主窗体的 WinForms 子窗口，绘制在所有 HTML 之上；
 * 全局浮层（工作台设置 / 确认框 / 提示词弹层 / 选择器等）只是应用 HTML 遮罩，
 * 遮不住原生控件——每个 attach 组件必须在浮层出现时主动发 browser.hide。
 * 本 hook 用 MutationObserver 统一监视下方 mask 节点的出现/消失，
 * 无需依赖各弹窗的 store 状态：新增浮层只要复用这些 mask 类名即自动生效。
 *
 * 返回当前是否有浮层打开（调用方可据此挂起 ResizeObserver 的 set_rect 同步）。
 */
export const NATIVE_BROWSER_OVERLAY_SELECTOR = [
  ".settings-mask",
  ".confirm-mask",
  ".prompt-mask",
  ".wf-picker-mask",
  ".wf-workflowpick-mask",
  ".wf-subflow-mask",
  ".wf-varmodal-mask",
  // 浏览器页 Profile 下拉菜单（portal 挂 body，定位在原生浏览器视口上方区域，不隐藏会被原生窗口盖住）
  ".browser-page__profile-menu",
  // 浏览器页扩展下拉菜单（同 profile 菜单机制）
  ".browser-page__ext-menu",
  // 浏览器页扩展管理 / Profile 管理弹窗（portal 挂 body，不登记会被原生窗口盖住）
  ".ext-mgr__mask",
  ".profile-mgr__mask",
].join(", ");

export function useNativeBrowserSuspend(
  enabled: boolean,
  onHide: () => void,
  onShow: () => void,
): boolean {
  const hideRef = useRef(onHide);
  const showRef = useRef(onShow);
  useEffect(() => {
    hideRef.current = onHide;
    showRef.current = onShow;
  });

  const [overlayOpen, setOverlayOpen] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setOverlayOpen(false);
      return;
    }
    let open = false;
    const update = () => {
      const nowOpen = !!document.querySelector(NATIVE_BROWSER_OVERLAY_SELECTOR);
      if (nowOpen === open) return;
      open = nowOpen;
      setOverlayOpen(open);
      if (open) hideRef.current();
      else showRef.current();
    };
    const obs = new MutationObserver(update);
    obs.observe(document.body, { childList: true, subtree: true });
    update(); // 挂载时浮层已打开 → 立即隐藏原生控件
    return () => obs.disconnect();
  }, [enabled]);

  return overlayOpen;
}
