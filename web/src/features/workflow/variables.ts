import { create } from "zustand";
import { sendCommand } from "../../services/ws";
import type { WorkflowVariable } from "./store";

/** 变量作用域：全局（config/global_variables.json）或当前画布局部 */
export type VariableScope = "global" | "local";

/** 变量名规则：中英文/下划线开头，后续允许中英文、数字、下划线、短横线，最长 64 */
const VARIABLE_NAME_RE = /^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5-]{0,63}$/;

/** 校验单个变量名，合法时返回空字符串 */
export function validateVariableName(name: string): string {
  const value = String(name ?? "");
  if (!value.trim()) return "变量名不能为空";
  if (!VARIABLE_NAME_RE.test(value)) {
    return `变量名「${value}」格式不合法：仅允许中英文、数字、下划线和短横线，长度 1-64 且不能以数字或短横线开头`;
  }
  return "";
}

function isJsonType(type: string): boolean {
  const lower = type.trim().toLowerCase();
  return lower === "object" || lower === "array" || lower.startsWith("array<");
}

/**
 * 校验整张变量表（当前作用域内）：
 *  - 名称必填且符合命名规则；
 *  - 名称在作用域内唯一；
 *  - 类型非空；
 *  - object / array（含 array<...>）的 value 必须是合法 JSON，且根结构匹配。
 * 返回中文错误列表，空数组表示通过。
 */
export function validateVariables(vars: WorkflowVariable[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  vars.forEach((v, i) => {
    const prefix = `第 ${i + 1} 行`;
    const name = String(v?.name ?? "");
    const type = String(v?.type ?? "");
    const label = name.trim() ? `变量「${name}」` : prefix;

    const nameError = validateVariableName(name);
    if (nameError) {
      errors.push(`${label}：${nameError}`);
    } else if (seen.has(name)) {
      errors.push(`${label}：同一作用域内变量名不能重复`);
    } else {
      seen.add(name);
    }

    if (!type.trim()) {
      errors.push(`${label}：类型不能为空`);
      return;
    }

    if (!isJsonType(type)) return;

    const lower = type.trim().toLowerCase();
    const isArray = lower === "array" || lower.startsWith("array<");
    try {
      const parsed: unknown = JSON.parse(String(v?.value ?? ""));
      if (isArray && !Array.isArray(parsed)) {
        errors.push(`${label}：类型为 ${type}，值必须是合法的 JSON 数组`);
      } else if (!isArray && (parsed === null || Array.isArray(parsed) || typeof parsed !== "object")) {
        errors.push(`${label}：类型为 ${type}，值必须是合法的 JSON 对象`);
      }
    } catch {
      errors.push(`${label}：值为 ${type} 类型，但不是合法的 JSON 文本`);
    }
  });
  return errors;
}

/** 构造作用域变量引用 token，如 ${global.api_base} / ${local.city} */
export function variableToken(scope: VariableScope, name: string): string {
  return `\${${scope}.${name}}`;
}

/** 解析字符串中的 ${...} 引用；$${...} 为转义字面量，按运行时语义跳过。 */
export function extractVariableRefs(value: string): string[] {
  if (!value.includes("${")) return [];
  const cleaned = value.replace(/\$\$\{/g, "");
  const refs: string[] = [];
  for (const match of cleaned.matchAll(/\$\{([^}]+)\}/g)) {
    const ref = match[1]?.trim();
    if (ref) refs.push(ref);
  }
  return refs;
}

/** 递归收集任意值中的变量引用（对象只看 value，与运行时插值一致）。 */
export function collectVariableRefs(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(...extractVariableRefs(value));
  } else if (Array.isArray(value)) {
    value.forEach((item) => collectVariableRefs(item, out));
  } else if (value && typeof value === "object") {
    Object.values(value as Record<string, unknown>).forEach((item) => collectVariableRefs(item, out));
  }
  return out;
}

/** 引用指向的节点 id；global / local 作用域返回 null。 */
export function referenceNodeId(ref: string): string | null {
  const head = ref.split(".", 1)[0];
  return head === "global" || head === "local" ? null : head;
}

/** 找出指向指定节点 id 的变量引用（去重）。 */
export function findRefsToNodes(value: unknown, nodeIds: Set<string>): string[] {
  const hits = collectVariableRefs(value).filter((ref) => {
    const id = referenceNodeId(ref);
    return id !== null && nodeIds.has(id);
  });
  return Array.from(new Set(hits));
}

function normalizeVariables(raw: unknown): WorkflowVariable[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item) => ({
      name: String(item.name ?? ""),
      type: String(item.type ?? "string") || "string",
      value: String(item.value ?? ""),
      description: String(item.description ?? ""),
    }));
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface GlobalVarStore {
  variables: WorkflowVariable[];
  loading: boolean;
  error: string;
  /** 读取全局变量（配置缺失/损坏时后端返回空列表） */
  load: () => Promise<void>;
  /** 保存全局变量；成功后同步本地状态并返回后端归一化后的列表 */
  save: (vars: WorkflowVariable[]) => Promise<WorkflowVariable[]>;
}

export const useGlobalVarStore = create<GlobalVarStore>((set) => ({
  variables: [],
  loading: false,
  error: "",

  load: async () => {
    set({ loading: true });
    try {
      const r = await sendCommand("workflow.globals.list", {});
      set({ variables: normalizeVariables(r.variables), loading: false, error: "" });
    } catch (e) {
      set({ loading: false, error: `加载全局变量失败：${errorText(e)}` });
    }
  },

  save: async (vars) => {
    try {
      const r = await sendCommand("workflow.globals.save", { variables: vars });
      const next = normalizeVariables(r.variables);
      set({ variables: next, error: "" });
      return next;
    } catch (e) {
      set({ error: `保存全局变量失败：${errorText(e)}` });
      throw e;
    }
  },
}));
