import {
  forwardRef, useEffect, useImperativeHandle, useRef, useState,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ClipboardEvent as ReactClipboardEvent } from "react";

export type ComposerSkill = { id: string; name: string };

export type RichComposerHandle = {
  focus: () => void;
  contains: (node: Node | null) => boolean;
  /** 删除 mention 触发词所在的纯文本范围（选中文件时用） */
  deleteRange: (start: number, end: number) => void;
  /** 把技能以胶囊形式插入并替换 /query 触发词 */
  insertSkill: (skill: ComposerSkill, start: number, end: number) => void;
  /** 在当前光标处插入技能胶囊（+ 菜单选择技能用） */
  insertSkillAtCaret: (skill: ComposerSkill) => void;
  /** 插入换行（Shift + Enter） */
  insertLineBreak: () => void;
  /** 在光标处插入纯文本（+ 菜单触发 / 技能选择用） */
  insertText: (text: string) => void;
  getText: () => string;
  getSkills: () => ComposerSkill[];
};

type Props = {
  /** 外部文本（发送清空、AI 优化回填时同步进编辑器） */
  value: string;
  placeholder: string;
  disabled?: boolean;
  onChange: (text: string, skills: ComposerSkill[], caret: number) => void;
  onPasteFiles: (e: ReactClipboardEvent<HTMLDivElement>) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  /** 外部回填时把「【技能：名称】」解析回胶囊（返回 null 则保留为纯文本） */
  resolveSkill?: (name: string) => ComposerSkill | null;
};

const CHIP_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>';

/** 零宽空格：胶囊后的"可编辑落点"缓冲（M2）——不序列化、不计长度，
 *  用户删掉空格后光标不会顶死 contenteditable=false 胶囊边界，避免 IME 组合挂接失败吞首字 */
const ZWSP = "\u200B";

/** DOM 文本 → 序列化长度（跳过 U+200B） */
function domLen(data: string): number {
  let n = 0;
  for (let i = 0; i < data.length; i++) if (data.charCodeAt(i) !== 0x200b) n++;
  return n;
}

/** DOM 文本内的 DOM 偏移 → 序列化长度（该位置之前的非 U+200B 字符数） */
function domOffsetToCount(data: string, offset: number): number {
  let n = 0;
  const end = Math.min(offset, data.length);
  for (let i = 0; i < end; i++) if (data.charCodeAt(i) !== 0x200b) n++;
  return n;
}

/** 序列化长度 → DOM 文本内的 DOM 偏移（第 target 个非 U+200B 字符处） */
function countToDomOffset(data: string, target: number): number {
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    if (data.charCodeAt(i) !== 0x200b) {
      n++;
      if (n >= target) return i;
    }
  }
  return data.length;
}

/** 胶囊在纯文本里的序列化形式，必须与消息正文保持一致 */
function chipText(el: Element): string {
  return `【技能：${el.getAttribute("data-skill-name") || ""}】`;
}

function serializeNode(node: Node, out: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    // 去掉胶囊后的 U+200B 落点缓冲：序列化文本（= 消息正文）不含它
    out.push(((node as Text).data).replace(/\u200B/g, ""));
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as HTMLElement;
  if (el.hasAttribute("data-skill-id")) {
    out.push(chipText(el));
    return;
  }
  if (el.tagName === "BR") {
    out.push("\n");
    return;
  }
  // 部分输入法/回车会生成 div/p，按换行折算
  if ((el.tagName === "DIV" || el.tagName === "P") && out.length && !out[out.length - 1].endsWith("\n")) {
    out.push("\n");
  }
  for (const child of Array.from(el.childNodes)) serializeNode(child, out);
}

function serialize(root: HTMLElement): string {
  const out: string[] = [];
  for (const node of Array.from(root.childNodes)) serializeNode(node, out);
  return out.join("").replace(/\n$/, "");
}

function readSkills(root: HTMLElement): ComposerSkill[] {
  return Array.from(root.querySelectorAll<HTMLElement>("[data-skill-id]")).map((el) => ({
    id: el.getAttribute("data-skill-id") || "",
    name: el.getAttribute("data-skill-name") || "",
  })).filter((s) => s.id);
}

/** 把 DOM 内某个位置换算成与 serialize 一致的文本偏移 */
function offsetAtPoint(root: HTMLElement, container: Node, offset: number): number {
  let count = 0;
  let hit = false;
  const walk = (node: Node): void => {
    if (hit) return;
    if (node === container) {
      if (node.nodeType === Node.TEXT_NODE) {
        // DOM 偏移 → 序列化长度（该位置前的非 U+200B 字符数）
        count += domOffsetToCount((node as Text).data, offset);
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        for (const child of Array.from(node.childNodes).slice(0, offset)) {
          walk(child);
          if (hit) return;
        }
      }
      hit = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      count += domLen((node as Text).data);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.hasAttribute("data-skill-id")) {
      count += chipText(el).length;
      return;
    }
    if (el.tagName === "BR") {
      count += 1;
      return;
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
      if (hit) return;
    }
  };
  for (const node of Array.from(root.childNodes)) {
    walk(node);
    if (hit) break;
  }
  return count;
}

function currentCaret(root: HTMLElement): number {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return serialize(root).length;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return serialize(root).length;
  return offsetAtPoint(root, range.startContainer, range.startOffset);
}

type TextPoint = { node: Node; offset: number };

/** 文本偏移 → DOM 位置（与 serialize 的计数规则一致） */
function pointAtOffset(root: HTMLElement, target: number): TextPoint {
  let acc = 0;
  let result: TextPoint | null = null;
  const walk = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) {
      const data = (node as Text).data;
      const len = domLen(data);
      if (target <= acc + len) {
        result = { node, offset: countToDomOffset(data, target - acc) };
        return true;
      }
      acc += len;
      return false;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = node as HTMLElement;
    if (el.hasAttribute("data-skill-id")) {
      const len = chipText(el).length;
      if (target <= acc + len) {
        const parent = el.parentNode!;
        const idx = Array.prototype.indexOf.call(parent.childNodes, el);
        result = { node: parent, offset: target - acc < len / 2 ? idx : idx + 1 };
        return true;
      }
      acc += len;
      return false;
    }
    if (el.tagName === "BR") {
      if (target <= acc + 1) {
        const parent = el.parentNode!;
        const idx = Array.prototype.indexOf.call(parent.childNodes, el);
        result = { node: parent, offset: idx };
        return true;
      }
      acc += 1;
      return false;
    }
    for (const child of Array.from(el.childNodes)) {
      if (walk(child)) return true;
    }
    return false;
  };
  for (const node of Array.from(root.childNodes)) {
    if (walk(node)) break;
  }
  return result ?? { node: root, offset: root.childNodes.length };
}

function rangeFromOffsets(root: HTMLElement, start: number, end: number): Range {
  const a = pointAtOffset(root, start);
  const b = pointAtOffset(root, end);
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  return range;
}

function setCaretAfter(node: Node): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function buildChip(skill: ComposerSkill): HTMLElement {
  const chip = document.createElement("span");
  chip.className = "agents-chat__skill-chip";
  chip.setAttribute("contenteditable", "false");
  chip.setAttribute("data-skill-id", skill.id);
  chip.setAttribute("data-skill-name", skill.name);
  chip.title = skill.name;
  chip.innerHTML = `${CHIP_ICON}<span class="agents-chat__skill-chip-name"></span>`;
  const name = chip.querySelector(".agents-chat__skill-chip-name");
  if (name) name.textContent = skill.name;
  return chip;
}

/** 在给定 Range 处插入「技能胶囊 + 落点缓冲」，光标落在缓冲之后 */
function insertChipIntoRange(range: Range, skill: ComposerSkill): void {
  range.deleteContents();
  const chip = buildChip(skill);
  // 「U+200B + 空格」落点缓冲：可见的空格照常可删，删掉后零宽空格仍在，
  // 光标不会顶死 contenteditable=false 胶囊边界（规避 IME 组合挂接失败吞拼音首字）
  const space = document.createTextNode(ZWSP + " ");
  // 用 DocumentFragment 保证顺序：胶囊在前、落点在后（光标停在落点之后）
  const frag = document.createDocumentFragment();
  frag.appendChild(chip);
  frag.appendChild(space);
  range.insertNode(frag);
  setCaretAfter(space);
}

/** 写入纯文本（外部回填），换行转 <br> */
function appendPlainText(root: HTMLElement, text: string): void {
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (i > 0) root.appendChild(document.createElement("br"));
    if (line) root.appendChild(document.createTextNode(line));
  });
}

/**
 * 外部回填富文本：把文本中的「【技能：名称】」标记还原成技能胶囊。
 * 无法解析（技能已删除/改名）的标记保留为普通文本，避免静默丢内容。
 */
function setRichText(
  root: HTMLElement,
  text: string,
  resolveSkill?: (name: string) => ComposerSkill | null,
): void {
  root.textContent = "";
  if (!text) return;
  const marker = /【技能：([^】]+)】/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = marker.exec(text))) {
    if (m.index > last) appendPlainText(root, text.slice(last, m.index));
    const skill = resolveSkill?.(m[1]) ?? null;
    if (skill) root.appendChild(buildChip(skill));
    else appendPlainText(root, m[0]);
    last = m.index + m[0].length;
  }
  if (last < text.length) appendPlainText(root, text.slice(last));
}

function insertPlainText(text: string): void {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  // 必须用 DocumentFragment 一次性插入：range.insertNode 永远插到 range 起点，
  // 逐个插入会把后续节点顶到前面，多行文本的行序会整体颠倒
  const frag = document.createDocumentFragment();
  const lines = text.split("\n");
  let last: Node | null = null;
  lines.forEach((line, i) => {
    if (i > 0) {
      last = document.createElement("br");
      frag.appendChild(last);
    }
    if (line) {
      last = document.createTextNode(line);
      frag.appendChild(last);
    }
  });
  range.insertNode(frag);
  if (last) setCaretAfter(last);
}

/**
 * 富文本输入器：普通文本 + 不可编辑的技能胶囊。
 * 输入框内容以 DOM 为准；value 仅在外部改写（发送清空 / AI 优化回填）时同步。
 */
export const RichComposer = forwardRef<RichComposerHandle, Props>(function RichComposer(
  { value, placeholder, disabled, onChange, onPasteFiles, onKeyDown, resolveSkill }, ref,
) {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const composing = useRef(false);
  // 组合输入态需要参与渲染：否则占位符会与拼音预编辑文本重叠
  const [isComposing, setIsComposing] = useState(false);
  // 最近一次由编辑器自身产生的文本，用于区分"内部输入"与"外部改写"
  const emitted = useRef(value);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const emit = () => {
    const el = editorRef.current;
    if (!el) return;
    const text = serialize(el);
    emitted.current = text;
    onChangeRef.current(text, readSkills(el), currentCaret(el));
  };

  useEffect(() => {
    const el = editorRef.current;
    if (!el || value === emitted.current) return;
    setRichText(el, value, resolveSkill);
    emitted.current = value;
  }, [value, resolveSkill]);

  useImperativeHandle(ref, () => ({
    focus: () => editorRef.current?.focus(),
    contains: (node) => !!editorRef.current && !!node && editorRef.current.contains(node),
    deleteRange: (start, end) => {
      const el = editorRef.current;
      if (!el) return;
      const range = rangeFromOffsets(el, start, end);
      range.deleteContents();
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      emit();
    },
    insertSkill: (skill, start, end) => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      // 「聚焦 + 选区重写 + DOM 突变」不同帧：IME 输入上下文是异步挂接的，
      // 同 tick 三连击会让紧接着的第一键绕过输入法（拼音首字被吞成英文）
      requestAnimationFrame(() => {
        insertChipIntoRange(rangeFromOffsets(el, start, end), skill);
        emit();
      });
    },
    insertSkillAtCaret: (skill) => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      // 同上：focus 立即做，光标安置与胶囊插入推迟到下一帧（IME 上下文挂接完成后再动 DOM）
      requestAnimationFrame(() => {
        const sel = window.getSelection();
        // 光标不在编辑器内（如刚点过 + 菜单）时，落到内容末尾
        if (!sel || !sel.rangeCount || !el.contains(sel.anchorNode)) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        if (!sel?.rangeCount) return;
        insertChipIntoRange(sel.getRangeAt(0), skill);
        emit();
      });
    },
    insertLineBreak: () => {
      const el = editorRef.current;
      if (!el) return;
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const br = document.createElement("br");
      range.insertNode(br);
      setCaretAfter(br);
      emit();
    },
    insertText: (text) => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      // 同 insertSkillAtCaret：DOM 插入推迟到下一帧，避免与聚焦同 tick 扰动 IME
      requestAnimationFrame(() => {
        // 光标不在编辑器内（如刚点过外部按钮）时，落到内容末尾
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !el.contains(sel.anchorNode)) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        insertPlainText(text);
        emit();
      });
    },
    getText: () => (editorRef.current ? serialize(editorRef.current) : ""),
    getSkills: () => (editorRef.current ? readSkills(editorRef.current) : []),
  }));

  return (
    <div className="agents-chat__rich">
      {!value && !isComposing ? (
        <div className="agents-chat__rich-placeholder">{placeholder}</div>
      ) : null}
      <div
        ref={editorRef}
        className={"agents-chat__rich-input" + (disabled ? " is-disabled" : "")}
        contentEditable={!disabled}
        suppressContentEditableWarning
        spellCheck={false}
        role="textbox"
        aria-multiline="true"
        aria-disabled={disabled || undefined}
        onInput={() => {
          if (composing.current) return;
          emit();
        }}
        // 鼠标调整光标后重算 mention 位置，避免菜单仍指向旧触发词
        onMouseUp={() => {
          if (!composing.current) emit();
        }}
        onCompositionStart={() => {
          composing.current = true;
          setIsComposing(true);
        }}
        onCompositionEnd={() => {
          composing.current = false;
          setIsComposing(false);
          emit();
        }}
        onKeyDown={onKeyDown}
        onPaste={(e) => {
          const items = e.clipboardData?.items;
          const hasFiles = items ? Array.from(items).some((it) => it.kind === "file") : false;
          if (hasFiles) {
            onPasteFiles(e);
            return;
          }
          // 强制纯文本粘贴，避免把外部 HTML 结构带进输入框
          e.preventDefault();
          const text = e.clipboardData?.getData("text/plain") ?? "";
          if (!text) return;
          insertPlainText(text);
          emit();
        }}
      />
    </div>
  );
});
