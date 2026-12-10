import { useEffect, useRef, useState } from "react";

/**
 * 锚定按钮的下拉菜单定位（实测高度钳位版）：
 * - left：菜单右缘与按钮右缘对齐，水平钳制在视口内；
 * - top：默认贴按钮下方；仅当"菜单实际高度"超出下方剩余空间时才上移
 *   到"底边贴视口下缘"，避免写死高度常数导致菜单短于假设值时
 *   与按钮之间出现空隙（旧 useAnchorFollow 各调用点按 340~380 假设）。
 *
 * 实际高度在浮层（portal 到 body）挂载后读取，并用 ResizeObserver 跟随
 * 内容变化（搜索过滤 / 列表加载）；首帧未测得时用 estimatedHeight 兜底。
 * 每帧 rAF 重算，宿主弹窗被拖拽 / 滚动时菜单跟随锚点。
 */
export function useAnchoredPicker(
  open: boolean,
  anchorRef: React.RefObject<HTMLElement | null>,
  menuRef: React.RefObject<HTMLElement | null>,
  width: number,
  estimatedHeight: number,
): { left: number; top: number } {
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const heightRef = useRef(0);

  useEffect(() => {
    if (!open) {
      heightRef.current = 0;
      return;
    }
    const el = menuRef.current;
    if (el) heightRef.current = el.offsetHeight;
    const ro = new ResizeObserver(() => {
      const m = menuRef.current;
      if (m) heightRef.current = m.offsetHeight;
    });
    if (el) ro.observe(el);

    let raf = 0;
    const tick = () => {
      const anchor = anchorRef.current;
      if (anchor) {
        const r = anchor.getBoundingClientRect();
        const h = heightRef.current || estimatedHeight;
        const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
        const top = Math.min(r.bottom + 4, Math.max(8, window.innerHeight - h - 8));
        setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [open, anchorRef, menuRef, width, estimatedHeight]);

  return pos;
}
