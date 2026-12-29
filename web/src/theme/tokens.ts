/**
 * Daybreak Deck —— 设计令牌（TS 镜像）
 *
 * 与 tokens.css 的语义令牌一一对应；在需要 JS 侧直接取色值的地方使用
 *（如 xterm.js 初始化、canvas 绘图、动态生成 DOM 样式）。
 *
 * 注意：新增颜色时优先在 tokens.css 增加语义令牌，再同步到这里。
 */

export interface Palette {
  bg: string;
  panel: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  accentHi: string;
  accentLo: string;
  success: string;
  warn: string;
  error: string;
  consoleBg: string;
  consoleFg: string;
  cmdFg: string;
  outFg: string;
  scroll: string;
  headingBg: string;
  headingActive: string;
  noteBg: string;
  noteFg: string;
  noteGutterBg: string;
  noteGutterFg: string;
  noteLineHl: string;
  noteCursor: string;
  noteSel: string;
  noteSelFg: string;
  tintBlue: string;
  tintGreen: string;
  entryBg: string;
}

/** 浅色主题：Fluent 风格中性灰 + 品牌蓝 */
export const LIGHT: Palette = {
  bg: "#f5f5f5",
  panel: "#ffffff",
  border: "#e0e0e0",
  text: "#1b1b1b",
  muted: "#616161",
  accent: "#0f6cbd",
  accentHi: "#115ea3",
  accentLo: "#ebf3fc",
  success: "#0f7b0f",
  warn: "#9d5d00",
  error: "#c42b1c",
  consoleBg: "#ffffff",
  consoleFg: "#1b1b1b",
  cmdFg: "#0f6cbd",
  outFg: "#1b1b1b",
  scroll: "#d1d1d1",
  headingBg: "#fafafa",
  headingActive: "#f0f0f0",
  noteBg: "#f5f5f5",
  noteFg: "#1b1b1b",
  noteGutterBg: "#fafafa",
  noteGutterFg: "#767676",
  noteLineHl: "#ebf3fc",
  noteCursor: "#0f6cbd",
  noteSel: "#d7e8fa",
  noteSelFg: "#1b1b1b",
  tintBlue: "#ebf3fc",
  tintGreen: "#e6f4ea",
  entryBg: "#ffffff",
};

/** 深色主题：Fluent 深色中性 + 提亮品牌蓝 */
export const DARK: Palette = {
  bg: "#1f1f1f",
  panel: "#292929",
  border: "#3d3d3d",
  text: "#f5f5f5",
  muted: "#c7c7c7",
  accent: "#479ef5",
  accentHi: "#62abf5",
  accentLo: "#0c3b5e",
  success: "#6ccb5f",
  warn: "#fce100",
  error: "#ff99a4",
  consoleBg: "#141414",
  consoleFg: "#f5f5f5",
  cmdFg: "#60cdff",
  outFg: "#f5f5f5",
  scroll: "#525252",
  headingBg: "#232323",
  headingActive: "#333333",
  noteBg: "#1f1f1f",
  noteFg: "#f5f5f5",
  noteGutterBg: "#292929",
  noteGutterFg: "#9a9a9a",
  noteLineHl: "#0c3b5e",
  noteCursor: "#479ef5",
  noteSel: "#115ea3",
  noteSelFg: "#ffffff",
  tintBlue: "#0c3b5e",
  tintGreen: "#052505",
  entryBg: "#292929",
};

export type Theme = "light" | "dark";

/** 用户主题选择（含跟随系统）；解析到 DOM 的 data-theme 仍是 light/dark。 */
export type ThemeChoice = "light" | "dark" | "system";

export function getPalette(theme: Theme): Palette {
  return theme === "dark" ? DARK : LIGHT;
}

/** 读取当前 DOM 上的主题（默认 light） */
export function activeTheme(): Theme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function activePalette(): Palette {
  return getPalette(activeTheme());
}
