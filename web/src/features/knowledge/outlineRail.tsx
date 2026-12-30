import type { CSSProperties } from "react";
import type { OutlineItem } from "./markdownOutline";

/**
 * 知识库 md 大纲导轨（纯展示）：预览区右缘竖轨 + 按层级内缩的圆点列 + 章节标签面板；
 * 点圆点 / 标签 → onJump(index)。无标题（items 为空）时不渲染。
 * 显隐由宿主（KnowledgeFileViewer 预览区右缘 hover 触发区）通过 open 受控；
 * 圆点缩进量（相对最浅层级）以 --toc-d 内联给出，样式在 WorkflowPage.css 的 .wf-kbview__toc* 组。
 */
export function MarkdownOutline({ items, activeIndex, open, onJump }: {
  items: OutlineItem[];
  activeIndex: number;
  open: boolean;
  onJump: (index: number) => void;
}) {
  if (items.length === 0) return null;
  const minLevel = items.reduce((m, i) => Math.min(m, i.level), 6);
  const labelOf = (i: number) => items[i].text || "（无标题）";
  return (
    <div className={"wf-kbview__toc" + (open ? " is-open" : "")}>
      <div className="wf-kbview__toc-rail">
        {items.map((item, i) => (
          <button
            key={i}
            type="button"
            className={"wf-kbview__toc-dot" + (activeIndex === i ? " is-active" : "")}
            title={labelOf(i)}
            aria-label={labelOf(i)}
            style={{ "--toc-d": `${(item.level - minLevel) * 10 + 4}px` } as CSSProperties}
            onClick={() => onJump(i)}
          />
        ))}
      </div>
      <div className="wf-kbview__toc-panel">
        <div className="wf-kbview__toc-labels">
          {items.map((item, i) => (
            <button
              key={i}
              type="button"
              className={"wf-kbview__toc-item" + (activeIndex === i ? " is-active" : "")}
              style={{ "--toc-d": `${(item.level - minLevel) * 10 + 4}px` } as CSSProperties}
              onClick={() => onJump(i)}
            >
              {item.text || "（无标题）"}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
