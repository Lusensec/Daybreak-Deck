/**
 * Markdown 大纲提取（知识库「大纲导轨」用）。
 *
 * 规则：
 * - 只认 ATX 标题：行首 1-6 个 `#` 后跟空格（或行尾）；Setext 下划线标题不计入
 * - 围栏代码块（``` 与 ~~~ 围栏，含带语言标注的围栏行）内的 `#` 行跳过；
 *   围栏未闭合时后续行都算块内
 * - `<!-- -->` 注释块（可跨行）内的 `#` 行跳过
 * - 允许行尾 `#` 闭合（`## T ##` → text "T"）；空文本记 text: ""
 *
 * 提取顺序与渲染 DOM 中 h1-h6 的顺序一致（围栏内的 `#` 行不会渲染出标题），
 * 可直接用索引在预览 pane 内 querySelectorAll("h1..h6") 定位跳转。
 * 每项同时记录 0 起行号与行首字符偏移，供源码 textarea 定位跳转。
 *
 * 标签文本会剥掉 markdown 转义反斜杠（WYSIWYG 序列化器会把文本中的 `~` 等
 * 写成 `\~` 防删除线误解析；渲染层会自动反转义，但源文本里带反斜杠，
 * 大纲标签直接取源文本会显示 `9\~10 月`）：`\X`（X 为 markdown 转义字符）→ X。
 */
export interface OutlineItem {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  line: number;
  offset: number;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const ATX_RE = /^(#{1,6})([ \t]+(.*))?$/;

export function extractHeadings(md: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  let fence: string | null = null; // 当前围栏标记（"```" / "~~~"…），null = 块外
  let inComment = false;
  let line = 0;
  let offset = 0;
  for (const raw of md.split("\n")) {
    const lineOffset = offset;
    offset += raw.length + 1;
    line++;
    const t = raw.trimStart();
    if (fence !== null) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    if (inComment) {
      if (t.includes("-->")) inComment = false;
      continue;
    }
    const fenceMatch = FENCE_RE.exec(raw);
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    if (t.startsWith("<!--") && !t.includes("-->")) {
      inComment = true;
      continue;
    }
    const m = ATX_RE.exec(raw);
    if (m === null) continue;
    // 行尾 `#` 闭合（`## T ##` → "T"）：去掉标题后的空白 + # 序列
    let text = (m[3] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
    // 剥掉 markdown 转义反斜杠（CommonMark 转义字符集），大纲标签展示渲染值
    text = text.replace(/\\([!"#$%&'()*+,\-.\/:;<=>?@\[\\^`_{}|~])/g, "$1");
    items.push({ level: m[1].length as OutlineItem["level"], text, line: line - 1, offset: lineOffset });
  }
  return items;
}
