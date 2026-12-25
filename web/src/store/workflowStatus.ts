import { create } from "zustand";
import { useMemo } from "react";
import { sendCommand } from "../services/ws";

/**
 * 工作流状态指示点 store（标签栏三色点：黄=运行中 / 绿=完成未查看 / 红=失败未查看）：
 *  - running：运行中的 workflow_id 集合（仅内存，事件驱动 + 挂载/重连经
 *    workflow.running.list 回灌；不持久化——重载后在途 run 以后端注册表为准）
 *  - completed：终态「完成未查看」标记（workflow.run.finished 时写入，进入该工作流
 *    编辑页时清除）；localStorage 持久化（主窗口/浮窗各自一个 JS 实例）
 *
 * 跨实例同步：主窗口与浮窗是独立 JS 实例（同 origin 共享 localStorage）。
 *  本 store 的写操作都会落盘；另一实例写盘触发 storage 事件、本实例回到前台
 *  时 focus 重读回灌（bindWorkflowStatusSync，AppShell 挂载时绑定一次）。
 */

const STORAGE_KEY = "daybreak.deck.workflowStatus.v1";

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

interface WorkflowStatusState {
  /** 完成未查看：workflow_id -> { at: ISO 时间, ok: true=完成绿 / false=失败红 } */
  completed: Completed;
  /** 运行中：workflow_id 集合（内存，事件驱动 + RPC 回灌） */
  running: string[];
  /** 终态打标：success→ok=true、failed→ok=false；同时移出 running（任务已结束） */
  markCompleted: (workflowId: string, ok: boolean) => void;
  /** 进入工作流编辑页时清除该 workflow 的完成标记（唯一清除点；其他工作流不受影响） */
  markViewed: (workflowId: string) => void;
  /** run.started：加入运行中集合 */
  addRunning: (workflowId: string) => void;
  /** run.finished：移出运行中集合 */
  removeRunning: (workflowId: string) => void;
  /** 挂载/重连时由 workflow.running.list 整组回灌（传空数组即清掉全部） */
  setRunning: (ids: string[]) => void;
}

export const useWorkflowStatusStore = create<WorkflowStatusState>((set) => ({
  // 初值从 localStorage 读（主窗口重载后恢复上一会话留下的「完成未查看」标记）
  completed: readCompletedFromStorage(),
  running: [],

  markCompleted: (workflowId, ok) => {
    if (!workflowId) return;
    set((s) => {
      const completed: Completed = {
        ...s.completed,
        [workflowId]: { at: new Date().toISOString(), ok },
      };
      writeCompletedToStorage(completed);
      // 任务已终态：若它还在「运行中」集合里（事件晚到/重载种子）一并移除
      const running = s.running.filter((id) => id !== workflowId);
      return { completed, running };
    });
  },

  markViewed: (workflowId) => {
    if (!workflowId) return;
    set((s) => {
      if (!(workflowId in s.completed)) return s; // 无标记则不触发渲染/写盘
      const completed = { ...s.completed };
      delete completed[workflowId];
      writeCompletedToStorage(completed);
      return { completed };
    });
  },

  addRunning: (workflowId) => {
    if (!workflowId) return;
    set((s) => (s.running.includes(workflowId)
      ? s
      : { running: [...s.running, workflowId] }));
  },

  removeRunning: (workflowId) => {
    if (!workflowId) return;
    set((s) => s.running.includes(workflowId)
      ? { running: s.running.filter((id) => id !== workflowId) }
      : s);
  },

  setRunning: (ids) => set({ running: [...new Set(ids.filter(Boolean))] }),
}));

/**
 * 跨实例同步：主窗口与浮窗各自独立 JS 实例（同一 origin 共享 localStorage）。
 *  监听 storage 事件（另一实例写盘时触发）与 window focus（本实例回到前台时
 *  兜底重读），重读 completed 回灌 → 浮窗里清掉的点主窗同步消失，反向同理。
 *  返回解绑函数；本实例自己的写不产生 storage 事件（规范行为），不会误清。
 */
export function bindWorkflowStatusSync(): () => void {
  const resync = () => {
    const fresh = readCompletedFromStorage();
    const cur = useWorkflowStatusStore.getState().completed;
    // 有变化才回灌（避免 focus 时每次空 set 触发无谓渲染）
    if (JSON.stringify(fresh) === JSON.stringify(cur)) return;
    useWorkflowStatusStore.setState({ completed: fresh });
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

/**
 * 组合视图：running（运行中集合）与 unviewed（completed 中当前不在 running 的条目）。
 * 未查看 = 有完成标记且当前不在运行（跑完才打标；还在跑的不算）。
 */
export function useWorkflowStatus() {
  const running = useWorkflowStatusStore((s) => s.running);
  const completed = useWorkflowStatusStore((s) => s.completed);

  return useMemo(() => {
    const runningSet = new Set(running);
    const unviewed = new Map<string, { at: string; ok: boolean }>();
    for (const [id, entry] of Object.entries(completed)) {
      if (!runningSet.has(id)) unviewed.set(id, entry);
    }
    return { running: runningSet, unviewed };
  }, [running, completed]);
}

/** 命令式取状态点快照（非 hook 上下文，如 AppShell 的终态事件回调） */
export function getWorkflowStatusSnapshot() {
  const { completed, running } = useWorkflowStatusStore.getState();
  const runningSet = new Set(running);
  const unviewed = new Map<string, { at: string; ok: boolean }>();
  for (const [id, entry] of Object.entries(completed)) {
    if (!runningSet.has(id)) unviewed.set(id, entry);
  }
  return { running: runningSet, unviewed };
}

/**
 * 挂载/重连时一次性回灌：运行中工作流快照（workflow.running.list）。
 *  桥接未就绪 / RPC 未注册时静默不抛，不影响构建与运行。
 */
export async function seedWorkflowRunning(): Promise<void> {
  try {
    const r = await sendCommand("workflow.running.list", {});
    const raw = Array.isArray(r?.running) ? (r.running as unknown[]) : [];
    useWorkflowStatusStore.getState().setRunning(
      raw.map((x) => String(x ?? "")).filter(Boolean),
    );
  } catch {
    /* 静默：回灌失败保持内存态 */
  }
}
