import { create } from "zustand";
import { useEffect, useMemo, useState } from "react";
import { useLiveRun, type LiveRunSnapshot } from "../features/agent/liveRun";
import { sendCommand } from "../services/ws";

/**
 * Agent 状态指示点 store（顶栏「Agent」菜单聚合点 + 菜单下拉行点 + 右上角 toast）：
 *  - completed：终态「完成未查看」标记（agent.chat.done/error 时写入，进入 Agent 详情时清除）
 *  - seededRunning：窗口重载后由 RPC agent.running.list 回灌的「仍在跑」agent 集合
 *    （仅内存不持久化——每次挂载重新拉取；持久化会把上一会话的在途 run 误判为黄点）
 *
 * localStorage 持久化（主窗口/浮窗各自一个 JS 实例）：
 *  - 本 store 的写操作都会落盘；浮窗内 markViewed 后，主窗口靠 storage 事件 /
 *    focus 重读回灌（bindAgentStatusSync，AppShell 挂载时绑定一次），反向同理
 */

const STORAGE_KEY = "daybreak.deck.agentStatus.v1";

type Completed = Record<string, { at: string; ok: boolean }>;

/** 从 localStorage 读 completed 表（不可用/损坏时返回 {}，静默不抛） */
function readCompletedFromStorage(): Completed {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Completed = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = v as { at?: unknown; ok?: unknown };
      if (entry && typeof entry.at === "string") out[k] = { at: entry.at, ok: entry.ok === true };
    }
    return out;
  } catch {
    return {}; // localStorage 不可用（隐私模式等）→ 退化为纯内存态
  }
}

/** 把 completed 表落盘（写失败静默，不影响本实例内存态） */
function writeCompletedToStorage(completed: Completed): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(completed));
  } catch { /* 存储不可用则跳过 */ }
}

interface AgentStatusState {
  /** 完成未查看：agent_id -> { at: ISO 时间, ok: true=完成绿 / false=失败红 } */
  completed: Completed;
  /** 重载重同步：RPC agent.running.list 回灌的在途 agent_id（仅内存） */
  seededRunning: string[];
  /** 终态打标：done→ok=true、error→ok=false；同时从 seededRunning 移除（任务已结束） */
  markCompleted: (agentId: string, ok: boolean) => void;
  /** 进入 Agent 详情时清除该 agent 的完成标记（唯一清除点；其他 agent 不受影响） */
  markViewed: (agentId: string) => void;
  /** 挂载时由 RPC 结果整组回灌（传空数组即清掉全部） */
  setSeededRunning: (ids: string[]) => void;
}

export const useAgentStatusStore = create<AgentStatusState>((set) => ({
  // 初值从 localStorage 读（主窗口重载后恢复上一会话留下的「完成未查看」标记）
  completed: readCompletedFromStorage(),
  seededRunning: [],

  markCompleted: (agentId, ok) => {
    if (!agentId) return;
    set((s) => {
      const completed: Completed = {
        ...s.completed,
        [agentId]: { at: new Date().toISOString(), ok },
      };
      writeCompletedToStorage(completed);
      // 任务已终态：若它还在「在途」名单里（重载种子）一并移除
      const seededRunning = s.seededRunning.filter((id) => id !== agentId);
      return { completed, seededRunning };
    });
  },

  markViewed: (agentId) => {
    if (!agentId) return;
    set((s) => {
      if (!(agentId in s.completed)) return s; // 无标记则不触发渲染/写盘
      const completed = { ...s.completed };
      delete completed[agentId];
      writeCompletedToStorage(completed);
      return { completed };
    });
  },

  setSeededRunning: (ids) => set({ seededRunning: [...new Set(ids.filter(Boolean))] }),
}));

/**
 * 跨实例同步：主窗口与浮窗是各自独立的 JS 实例（同一 origin 共享 localStorage）。
 *  监听 storage 事件（另一实例写盘时触发）与 window focus（本实例回到前台时
 *  兜底重读），重读 completed 回灌 → 浮窗里清掉的点主窗同步消失，反向同理。
 *  返回解绑函数；本实例自己的写不产生 storage 事件（规范行为），不会误清。
 */
export function bindAgentStatusSync(): () => void {
  const resync = () => {
    const fresh = readCompletedFromStorage();
    const cur = useAgentStatusStore.getState().completed;
    // 有变化才回灌（避免 focus 时每次空 set 触发无谓渲染）
    if (JSON.stringify(fresh) === JSON.stringify(cur)) return;
    useAgentStatusStore.setState({ completed: fresh });
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY) return; // 只关心本 store 的 key
    resync();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener("focus", resync);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("focus", resync);
  };
}

/** 过滤出参与全局状态点判定的 agent：剔除工作流节点驱动（source=workflow）
 *  与空/占位 agent_id（wf 节点未绑定 Agent 时的兜底值） */
function collectRunningAgentIds(runs: Record<string, LiveRunSnapshot>): Set<string> {
  const out = new Set<string>();
  for (const run of Object.values(runs)) {
    if (!run.active) continue;
    if (run.source === "workflow") continue; // 工作流节点不打全局黄点
    if (!run.agent_id || run.agent_id === "wf-node") continue; // 占位 agent_id
    out.add(run.agent_id);
  }
  return out;
}

/** 全量版（列表页用）：包含工作流触发的 Agent 运行（不过滤 source="workflow"），
 *  但仍过滤占位 agent_id（"wf-node"）与空 id */
function collectAllRunningAgentIds(runs: Record<string, LiveRunSnapshot>): Set<string> {
  const out = new Set<string>();
  for (const run of Object.values(runs)) {
    if (!run.active) continue;
    if (!run.agent_id || run.agent_id === "wf-node") continue;
    out.add(run.agent_id);
  }
  return out;
}

/**
 * 全量版组合视图（Agent 列表页用）：running 包含工作流触发的 Agent 运行。
 * 顶栏 tab 仍用 useAgentStatus()（过滤版），避免工作流驱动的 Agent 在 tab 行重复亮灯。
 */
export function useAgentStatusAll() {
  const runs = useLiveRun((s) => s.runs);
  const completed = useAgentStatusStore((s) => s.completed);
  const seededRunning = useAgentStatusStore((s) => s.seededRunning);

  return useMemo(() => {
    const running = new Set<string>(collectAllRunningAgentIds(runs));
    for (const id of seededRunning) running.add(id);
    const unviewed = new Map<string, { at: string; ok: boolean }>();
    for (const [id, entry] of Object.entries(completed)) {
      if (!running.has(id)) unviewed.set(id, entry);
    }
    return { running, unviewed };
  }, [runs, completed, seededRunning]);
}

/**
 * 组合视图：running（liveRun active 去重 ∪ 重载种子）与 unviewed（completed 中
 *  尚未 running 的条目）。useMemo 收窄：runs 引用很频繁地浅替换（delta 流式），
 *  但只有 running 集合或 completed 实际变化时才产出新对象，消费组件按需重渲染。
 */
export function useAgentStatus() {
  const runs = useLiveRun((s) => s.runs);
  const completed = useAgentStatusStore((s) => s.completed);
  const seededRunning = useAgentStatusStore((s) => s.seededRunning);

  return useMemo(() => {
    const running = new Set<string>(collectRunningAgentIds(runs));
    for (const id of seededRunning) running.add(id);
    // 未查看 = 有完成标记且当前不在 running 的 agent（跑完才打标；还在跑的不算）
    const unviewed = new Map<string, { at: string; ok: boolean }>();
    for (const [id, entry] of Object.entries(completed)) {
      if (!running.has(id)) unviewed.set(id, entry);
    }
    return { running, unviewed };
  }, [runs, completed, seededRunning]);
}

/** 命令式取状态点快照（非 hook 上下文，如 AppShell 的终态事件回调） */
export function getAgentStatusSnapshot() {
  const runs = useLiveRun.getState().runs;
  const { completed, seededRunning } = useAgentStatusStore.getState();
  const running = new Set<string>(collectRunningAgentIds(runs));
  for (const id of seededRunning) running.add(id);
  const unviewed = new Map<string, { at: string; ok: boolean }>();
  for (const [id, entry] of Object.entries(completed)) {
    if (!running.has(id)) unviewed.set(id, entry);
  }
  return { running, unviewed };
}

/** agent 名称缓存（模块级）：agent.list 拉一次，供 toast 文案与菜单行 label→agentId 映射 */
const agentNameCache = new Map<string, string>();

/** 拉 agent.list 缓存名称；失败静默（名称缺省时 toast 文案降级为「Agent 任务完成/失败」）。
 *  失败自动延迟重试（1.5s / 3s，最多 2 次）：窗口挂载时桥接常未连上，
 *  无重试则缓存永久为空 → 所有按名称映射的状态点（导航行单点等）永不显示 */
export async function refreshAgentNameCache(attempt = 0): Promise<void> {
  try {
    const r = await sendCommand("agent.list", {});
    const agents = (r?.agents ?? []) as Array<{ id?: string; name?: string }>;
    const map = new Map<string, string>();
    for (const a of agents) {
      if (a.id && a.name) map.set(String(a.id), String(a.name));
    }
    agentNameCache.clear();
    for (const [k, v] of map) agentNameCache.set(k, v);
    bumpAgentNamesVersion();
  } catch {
    /* 桥接未就绪/命令未注册：保持旧缓存 */
    if (attempt < 2) {
      setTimeout(() => { void refreshAgentNameCache(attempt + 1); }, 1500 * (attempt + 1));
    }
  }
}

/** 取 agent 显示名（无缓存返回空串，调用方自行降级） */
export function getAgentName(agentId: string): string {
  return agentNameCache.get(agentId) ?? "";
}

/**
 * 导航项 label → agent_id（导航行状态点用；映射不到返回 undefined 不渲染）。
 * 三级匹配：① 全名精确 → ② 去首尾空白 → ③ 宽松：导航名与 Agent 名互为前缀
 * （导航可叫「客服助理-客服」，Agent 名「客服助理」仍应挂上状态点；多个候选取
 * 名称最长者，避免「客服」同时命中「客服助理」「客服主管」时挂错）。
 */
export function agentIdByName(name: string): string | undefined {
  const target = name.trim();
  // ① 精确
  for (const [id, n] of agentNameCache) {
    if (n === target) return id;
  }
  // ② 去空白（缓存写入时未 trim，这里双向 trim 比较）
  for (const [id, n] of agentNameCache) {
    if (n.trim() === target && target !== "") return id;
  }
  // ③ 宽松前缀（双向）：候选取名称最长
  if (target === "") return undefined;
  let best: { id: string; len: number } | null = null;
  for (const [id, n] of agentNameCache) {
    const nn = n.trim();
    if (nn === "") continue;
    const isPrefix = target.startsWith(nn) || nn.startsWith(target);
    if (isPrefix && (!best || nn.length > best.len)) best = { id, len: nn.length };
  }
  return best?.id;
}

// —— 名称缓存版本号：缓存是模块级变量（无响应式），刷新后通知订阅组件重渲染 ——
let agentNamesVersion = 0;
const agentNamesListeners = new Set<() => void>();
function bumpAgentNamesVersion() {
  agentNamesVersion += 1;
  agentNamesListeners.forEach((fn) => fn());
}

/** 组件内订阅名称缓存版本（agent.list 缓存到位后，下拉行映射随数据渲染） */
export function useAgentNamesVersion(): number {
  const [v, setV] = useState(agentNamesVersion);
  useEffect(() => {
    const fn = () => setV(agentNamesVersion);
    agentNamesListeners.add(fn);
    return () => { agentNamesListeners.delete(fn); };
  }, []);
  return v;
}
