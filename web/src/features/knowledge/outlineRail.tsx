import type { CSSProperties } from "react";
import type { OutlineItem } from "./markdownOutline";

/**
 * 知识库 md 大纲列（纯展示）：文件树与编辑器之间的布局内常驻第三列；
 * 展开态 .wf-kbview__toc-col（顶栏「大纲」标题 + 按层级内缩的标签列表，
 * 点标签 → onJump(index)，宽度由 width 内联驱动（宿主拖拽分隔条持久化））；
 * 收起时不渲染任何占位元素（无竖条，编辑区/内容区占满；再展开由宿主
 * 底栏「大纲」List 键触发）。
 * 无标题（items 为空）时不渲染。
 * 层级缩进量（相对最浅层级）以 --toc-d 内联给出，样式在 WorkflowPage.css 的 .wf-kbview__toc* 组。
 */
export function MarkdownOutline({ items, activeIndex, collapsed, onJump, width }: {
  items: OutlineItem[];
  activeIndex: number;
  /** 收起态整列不渲染（再展开由宿主底栏「大纲」键触发，宿主直接持有状态） */
  collapsed: boolean;
  onJump: (index: number) => void;
  /** 展开态列宽（px），宿主拖拽分隔条控制并持久化；缺省用 CSS 基线 180px */
  width?: number;
}) {
  // 折叠态：不渲染（内容区全宽，无 16px 竖条占位）
  if (items.length === 0 || collapsed) return null;
  const minLevel = items.reduce((m, i) => Math.min(m, i.level), 6);
  const labelOf = (i: number) => items[i].text || "（无标题）";
  return (
    <div
      className="wf-kbview__toc-col"
      style={width ? { flex: `0 0 ${width}px`, width } : undefined}
    >
      <div className="wf-kbview__toc-col-head">
        <span className="wf-kbview__toc-col-title">大纲</span>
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
