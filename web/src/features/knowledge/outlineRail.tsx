import type { CSSProperties } from "react";
import { ChevronLeft, PanelRightClose } from "lucide-react";
import type { OutlineItem } from "./markdownOutline";

/**
 * 知识库 md 大纲列（纯展示）：文件树与编辑器之间的布局内常驻第三列；
 * 展开态 .wf-kbview__toc-col（顶栏「大纲」+ 折叠按钮 + 按层级内缩的标签列表，
 * 点标签 → onJump(index)，宽度由 width 内联驱动（宿主拖拽分隔条持久化））；
 * 折叠态 .wf-kbview__toc-col-rail（16px 竖条 + 竖排「大纲」文字，点击 →
 * onToggleCollapse(false) 展开）。
 * 无标题（items 为空）时不渲染。
 * 层级缩进量（相对最浅层级）以 --toc-d 内联给出，样式在 WorkflowPage.css 的 .wf-kbview__toc* 组。
 */
export function MarkdownOutline({ items, activeIndex, collapsed, onToggleCollapse, onJump, width }: {
  items: OutlineItem[];
  activeIndex: number;
  collapsed: boolean;
  onToggleCollapse: (collapsed: boolean) => void;
  onJump: (index: number) => void;
  /** 展开态列宽（px），宿主拖拽分隔条控制并持久化；缺省用 CSS 基线 180px */
  width?: number;
}) {
  if (items.length === 0) return null;
  const minLevel = items.reduce((m, i) => Math.min(m, i.level), 6);
  const labelOf = (i: number) => items[i].text || "（无标题）";
  if (collapsed) {
    return (
      <button
        type="button"
        className="wf-kbview__toc-col-rail"
        title="展开大纲"
        aria-label="展开大纲"
        onClick={() => onToggleCollapse(false)}
      >
        <ChevronLeft size={12} className="wf-kbview__toc-col-rail-icon" />
        <span className="wf-kbview__toc-col-rail-label">大纲</span>
      </button>
    );
  }
  return (
    <div
      className="wf-kbview__toc-col"
      style={width ? { flex: `0 0 ${width}px`, width } : undefined}
    >
      <div className="wf-kbview__toc-col-head">
        <span className="wf-kbview__toc-col-title">大纲</span>
        <button
          type="button"
          className="wf-kbview__toc-col-toggle"
          title="折叠大纲"
          aria-label="折叠大纲"
          onClick={() => onToggleCollapse(true)}
        >
          <PanelRightClose size={12} />
        </button>
      </div>
      <div className="wf-kbview__toc-col-list">
        {items.map((item, i) => (
          <button
            key={i}
            type="button"
            className={"wf-kbview__toc-item" + (activeIndex === i ? " is-active" : "")}
            title={labelOf(i)}
            style={{ "--toc-d": `${(item.level - minLevel) * 10 + 4}px` } as CSSProperties}
            onClick={() => onJump(i)}
          >
            {item.text || "（无标题）"}
          </button>
        ))}
      </div>
    </div>
  );
}
