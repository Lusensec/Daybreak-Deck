import { useMemo } from "react";
import { marked } from "marked";
import sanitizeHtml from "sanitize-html";
import "./Markdown.css";

/**
 * 共享 Markdown 渲染器（chat 气泡等场景复用）。
 * marked 负责 GFM 解析（表格/列表/代码块/链接），sanitize-html 清洗
 * 模型可能输出的原始 HTML，保留白名单标签、丢弃事件处理器与脚本。
 */
marked.setOptions({ gfm: true, breaks: true });

const SANITIZE_OPTIONS = {
  allowedTags: [
    "h1", "h2", "h3", "h4", "h5", "h6",
    "p", "br", "hr", "strong", "em", "s", "u",
    "ul", "ol", "li",
    "blockquote", "code", "pre", "kbd", "samp", "sub", "sup",
    "table", "thead", "tbody", "tr", "th", "td",
    "a", "img", "span", "div",
  ],
  allowedAttributes: {
    a: ["href", "title", "target", "rel"],
    img: ["src", "alt", "title"],
    // marked 给代码块加 language-* 类名，代码高亮/样式依赖它
    code: ["className"],
    pre: ["className"],
    span: ["className", "class"],
    td: ["colSpan", "rowSpan"],
    th: ["colSpan", "rowSpan"],
  },
  allowedSchemes: ["http", "https", "mailto", "data"],
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c] as string));
}

/**
 * 把消息正文里的「【技能：名称】」渲染成内联胶囊。
 * 跳过代码块与行内代码，避免把示例文本也替换掉。
 */
function withSkillChips(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 === 1
      ? part
      : part.replace(/【技能：([^】\n]+)】/g,
        (_, name: string) => `<span class="chat-skill-chip">${escapeHtml(name)}</span>`)))
    .join("");
}

export function Markdown({ children, className, skillChips }: {
  children: string;
  className?: string;
  /** 把「【技能：名称】」标记渲染为内联技能胶囊（Agent 对话气泡） */
  skillChips?: boolean;
}) {
  const html = useMemo(
    () => (children
      ? sanitizeHtml(
        marked.parse(skillChips ? withSkillChips(children) : children) as string,
        SANITIZE_OPTIONS,
      ).trim()
      : ""),
    [children, skillChips],
  );
  if (!html) return null;
  return (
    <div
      className={"chat-md" + (className ? ` ${className}` : "")}
      // sanitize-html 输出已清洗，仅含白名单标签
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
