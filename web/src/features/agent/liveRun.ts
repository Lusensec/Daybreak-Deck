import { create } from "zustand";
import { useEffect } from "react";
import { useBrowserStore, normalizeUrl } from "../browser/store";
import { subscribeEvent } from "../../services/ws";
import { useLiveAgentRun } from "./liveAgentRun";

/** ============================ 时间线类型 ============================ */
/** 工具行状态：running 执行中 / waiting 等审批 / done 完成 / denied 被拒 / error 失败 */
export type ToolStatus = "running" | "waiting" | "done" | "denied" | "error";

export interface ToolRow {
  key: string;
  round: number;
  name: string;
  status: ToolStatus;
  args?: Record<string, unknown>;
  resultPreview?: string;
  resultChars?: number;
  error?: string;
  durationMs?: number;
}

export type TimelineItem =
  | { kind: "thinking"; key: string; round: number; text: string; finished: boolean }
  | { kind: "text"; key: string; round: number; content: string }
  | { kind: "tool"; key: string; tool: ToolRow }
  | {
      /** 历史回看：agent.ask_user 的问答折叠块（流式进行中不实时产出，见 AgentsPage 注释） */
      kind: "question";
      key: string;
      round: number;
      prompt: string;
      options?: string[];
      multi?: boolean;
      status?: "answered" | "timeout" | "cancelled" | "running";
      answer?: string;
      chosen_option?: string;
      durationMs?: number;
    };

interface LiveApproval {
  pending_id: string;
  tool: string;
  args: Record<string, unknown>;
  status: "pending" | "approved" | "rejected";
}

/** Agent 反问（builtin:ask_user）聚合项：pending 待作答，resolved 为 answered/timeout/cancelled */
export interface LiveQuestion {
  pending_id: string;
  request_id: string;
  tool_call_id?: string;
  question: {
    prompt: string;
    options: string[];
    multi: boolean;
    allow_input: boolean;
  };
  status: "pending" | "answered" | "timeout" | "cancelled";
  answer?: string;
  chosen_option?: string;
  ts?: string;
}

/** Agent 任意步骤暂停（builtin:interrupt）聚合项：pending 待确认，resolved 为 resumed/stopped/timeout/cancelled */
export interface LiveInterrupt {
  pending_id: string;
  request_id: string;
  tool_call_id?: string;
  reason: string;
  options: string[];
  status: "pending" | "resumed" | "stopped" | "timeout" | "cancelled";
  answer?: string;
  chosen_option?: string;
  ts?: string;
}

/**
 * 进行中的全局 Agent 对话快照（按 request_id 存）。
 *
 * 设计目的：`agent.chat.*` 事件由 AppShell 常驻订阅并持续写入本 store，
 * 因此即使 Agent 页被卸载（切到别的顶部菜单），事件仍会被完整聚合。
 * 再次回到 Agent 页时直接读取本快照，即可还原"离开期间流过"的正文、
 * 思考与工具时间线；结束时后端已落盘，页面重载正式会话后清除快照。
 */
export interface LiveRunSnapshot {
  agent_id: string;
  request_id: string;
  user_message: string;
  attachment_names?: string[];
  /** 附件文件路径：流式期间据此渲染图片缩略图（与落盘历史 attach_paths 一致） */
  attachment_paths?: string[];
  sent_at: string;
  /** 运行来源：页面内发送 / 工作流节点驱动（request_id 以 wf- 开头） */
  source: "page" | "workflow";
  /** 运行所属会话（工作流 start 事件携带）；缺省按主会话处理 */
  session_id?: string;
  /** 当前轮正文（最后一轮为准，与页面流式逻辑一致） */
  content: string;
  status: string;
  timeline: TimelineItem[];
  expanded: Record<string, boolean>;
  /** 时间线 key 自增序号 */
  seq: number;
  streaming: boolean;
  ended: boolean;
  /** 运行中（Agent 状态指示点据此判「黄点」）：run 创建与 agent.chat.start 置 true，
   *  done/error/cancelled 三个终态事件置 false */
  active: boolean;
  error?: string;
  approvals: LiveApproval[];
  /** Agent 反问（ask_user）聚合：pending 待作答 / answered / timeout / cancelled */
  questions: LiveQuestion[];
  /** Agent 任意步骤暂停（interrupt）聚合：pending 待确认 / resumed / stopped / timeout / cancelled */
  interrupts: LiveInterrupt[];
}

interface LiveRunState {
  runs: Record<string, LiveRunSnapshot>;
  start: (init: Pick<
    LiveRunSnapshot,
    "agent_id" | "request_id" | "user_message" | "sent_at"
  > & {
    attachment_names?: string[];
    attachment_paths?: string[];
    source?: "page" | "workflow";
    session_id?: string;
  }) => void;
  remove: (request_id: string) => void;
  /** 按 Agent 找到页面内发起的进行中 run（正常情况下每个 Agent 至多一条） */
  byAgent: (agent_id: string) => LiveRunSnapshot | undefined;
  /** 按 Agent 找到工作流驱动的运行快照（取最新一条） */
  wfByAgent: (agent_id: string) => LiveRunSnapshot | undefined;
  /** 处理一条 agent.chat.* 事件（未知 request_id 时：wf- 运行按需建快照，其余忽略） */
  handle: (event: string, payload: Record<string, unknown>) => void;
}

function newTextBlock(run: LiveRunSnapshot, round: number): TimelineItem {
  return { kind: "text", key: `tx-${run.request_id}-${++run.seq}`, round, content: "" };
}

function ensureThinking(run: LiveRunSnapshot, round: number) {
  const found = run.timeline.find(
    (t): t is Extract<TimelineItem, { kind: "thinking" }> =>
      t.kind === "thinking" && t.round === round,
  );
  if (found) return found;
  const created: Extract<TimelineItem, { kind: "thinking" }> = {
    kind: "thinking", key: `th-${run.request_id}-${round}`, round, text: "", finished: false,
  };
  run.timeline.push(created);
  return created;
}

function findRunningTool(run: LiveRunSnapshot, toolName: string) {
  for (let i = run.timeline.length - 1; i >= 0; i--) {
    const item = run.timeline[i];
    if (item.kind !== "tool") continue;
    const base = toolName.includes(":") ? toolName.split(":").pop() : toolName;
    if (item.tool.name !== toolName && item.tool.name !== base) continue;
    if (item.tool.status === "running" || item.tool.status === "waiting") return item;
  }
  return null;
}

/** 运行终结（done/cancelled/error）时把仍 pending 的暂停卡归为 cancelled，避免残留「等待确认」。
 *  正常路径下后端 cancel/超时已发 interrupt_resolved，这里只是兜底。 */
function finalizePendingInterrupts(run: LiveRunSnapshot) {
  for (const it of run.interrupts) {
    if (it.status === "pending") it.status = "cancelled";
  }
}

export const useLiveRun = create<LiveRunState>((set, get) => ({
  runs: {},

  start: (init) => set((s) => {
    const source = init.source ?? "page";
    // 同一 Agent 新起工作流运行时，丢弃其旧的 wf- 快照（同一节点重跑不累积）
    const runs: Record<string, LiveRunSnapshot> = {};
    for (const [rid, run] of Object.entries(s.runs)) {
      if (source === "workflow" && run.agent_id === init.agent_id && run.source === "workflow") continue;
      runs[rid] = run;
    }
    runs[init.request_id] = {
      ...init,
      source,
      content: "",
      status: "正在思考…",
      timeline: [],
      expanded: {},
      seq: 0,
      streaming: true,
      ended: false,
      active: true,
      approvals: [],
      questions: [],
      interrupts: [],
    };
    return { runs };
  }),

  remove: (request_id) => set((s) => {
    if (!s.runs[request_id]) return s;
    const runs = { ...s.runs };
    delete runs[request_id];
    return { runs };
  }),

  byAgent: (agent_id) => Object.values(get().runs).find(
    (r) => r.agent_id === agent_id && r.source !== "workflow",
  ),

  wfByAgent: (agent_id) => {
    let found: LiveRunSnapshot | undefined;
    for (const run of Object.values(get().runs)) {
      if (run.agent_id === agent_id && run.source === "workflow") found = run;
    }
    return found;
  },

  handle: (event, p) => {
    const rid = String(p.request_id ?? "");
    if (!rid) return;
    let run = get().runs[rid];
    if (!run) {
      // 按需建快照：工作流驱动（wf- 前缀）与跨窗口发起（对话区在浮窗、执行从主窗口/
      // 工作流画布发出，本实例没有页面发送入口）都靠这里兜住，持续聚合不丢流式
      const agentId = String(p.agent_id ?? "");
      if (!agentId) return;
      get().start({
        agent_id: agentId,
        request_id: rid,
        user_message: typeof p.user_message === "string" ? p.user_message : "",
        sent_at: new Date().toISOString(),
        source: rid.startsWith("wf-") ? "workflow" : "page",
        session_id: typeof p.session_id === "string" ? p.session_id : undefined,
      });
      run = get().runs[rid];
      if (!run) return;
    }
    if (!run.session_id && typeof p.session_id === "string" && p.session_id) {
      run.session_id = p.session_id;
    }
    const roundNo = Number(p.round ?? 1);

    switch (event) {
      case "agent.chat.start": {
        // run 创建/补建后置 active（页面发送与按需建快照两条路径都经过 handle）
        run.active = true;
        break;
      }
      case "agent.chat.delta": {
        const chunk = String(p.text ?? "");
        if (!chunk) return;
        run.content += chunk;
        const lastText = [...run.timeline].reverse().find(
          (t): t is Extract<TimelineItem, { kind: "text" }> =>
            t.kind === "text" && t.round === roundNo,
        );
        if (lastText) lastText.content += chunk;
        else run.timeline.push(newTextBlock(run, roundNo));
        run.status = "";
        break;
      }
      case "agent.chat.reasoning": {
        const item = ensureThinking(run, roundNo);
        item.text += String(p.text ?? "");
        run.expanded[item.key] = true;
        run.status = "";
        break;
      }
      case "agent.chat.step": {
        const ev = String(p.event ?? "");
        if (ev === "round_start") {
          if (roundNo > 1 && run.content) run.content = "";
          if (roundNo > 1) run.timeline.push(newTextBlock(run, roundNo));
          run.status = `第 ${roundNo} 轮思考…`;
        } else if (ev === "model_end") {
          const th = run.timeline.find(
            (t): t is Extract<TimelineItem, { kind: "thinking" }> =>
              t.kind === "thinking" && t.round === roundNo,
          );
          if (th && !th.finished) {
            th.finished = true;
            run.expanded[th.key] = false;
          }
          if (!run.content) run.status = "正在整理回复…";
        } else if (ev === "agent_end") {
          // 工作流驱动的 Agent 运行结束（随后仍会有 done 事件置位 ended）
          run.status = "运行结束";
        } else if (ev === "tool_start") {
          const name = String(p.name ?? "");
          run.status = `正在调用工具 ${name}…`;
          const key = `tl-${rid}-${++run.seq}`;
          const args = (p.args && typeof p.args === "object"
            ? p.args : undefined) as Record<string, unknown> | undefined;
          run.timeline.push({
            kind: "tool", key,
            tool: { key, round: roundNo, name, status: "running", args },
          });
          // Agent 驱动全局「浏览器::Agent」标签：同步工作区浏览器面板
          const toolBase = name.includes(":") ? name.split(":").pop()! : name;
          if (toolBase === "browser_open" && typeof args?.url === "string" && args.url.trim()) {
            const st = useBrowserStore.getState();
            const url = normalizeUrl(args.url);
            const agentTabName = `Agent-${run.agent_id.slice(0, 8)}`;
            st.openTab("浏览器", agentTabName, url);
            st.syncTabUrl(`浏览器::${agentTabName}`, url);
          }
        } else if (ev === "tool_end") {
          const target = findRunningTool(run, String(p.name ?? ""));
          if (target) {
            target.tool.status = p.denied
              ? "denied" : (p.error ? "error" : "done");
            target.tool.durationMs = p.duration_ms !== undefined ? Number(p.duration_ms) : undefined;
            target.tool.resultPreview = p.result_preview ? String(p.result_preview) : undefined;
            target.tool.resultChars = p.result_chars !== undefined ? Number(p.result_chars) : undefined;
            target.tool.error = p.error ? String(p.error) : undefined;
            if (target.tool.resultPreview || target.tool.error) {
              run.expanded[target.key] = true;
            }
          }
          // Agent 主动关闭页面：宿主已由 browser_close 释放，同步收起工作区浏览器标签
          const endBase = String(p.name ?? "").includes(":")
            ? String(p.name).split(":").pop()!
            : String(p.name ?? "");
          if (endBase === "browser_close" && !p.error && !p.denied) {
            const st = useBrowserStore.getState();
            const prefix = `浏览器::Agent-${run.agent_id.slice(0, 8)}`;
            const ids = st.tabs.filter((t) => t.id.startsWith(prefix)).map((t) => t.id);
            if (ids.length) st.closeMany(ids);
          }
        }
        break;
      }
      case "agent.chat.approval_request": {
        const pendingId = String(p.pending_id ?? "");
        if (!pendingId) return;
        run.approvals = [...run.approvals.filter((a) => a.pending_id !== pendingId), {
          pending_id: pendingId,
          tool: String(p.tool ?? ""),
          args: (p.args && typeof p.args === "object" ? p.args : {}) as Record<string, unknown>,
          status: "pending",
        }];
        const waiting = findRunningTool(run, String(p.tool ?? ""));
        if (waiting && waiting.tool.status === "running") waiting.tool.status = "waiting";
        run.status = "等待你确认危险操作…";
        break;
      }
      case "agent.chat.approval_resolved": {
        const pendingId = String(p.pending_id ?? "");
        const approved = Boolean(p.approved);
        run.approvals = run.approvals.map((a) => (
          a.pending_id === pendingId ? { ...a, status: approved ? "approved" : "rejected" } : a
        ));
        const decided = findRunningTool(run, String(p.tool ?? ""));
        if (decided && decided.tool.status === "waiting") {
          decided.tool.status = approved ? "running" : "denied";
          if (!approved) decided.tool.error = "用户拒绝执行该操作";
        }
        run.status = approved ? "已允许，正在执行工具…" : "已拒绝，正在继续处理…";
        break;
      }
      case "agent.chat.ask_user_request": {
        // 镜像 approvals：按 pending_id 去重 upsert 一条 pending 反问
        const pendingId = String(p.pending_id ?? "");
        if (!pendingId) return;
        const qRaw = p.question && typeof p.question === "object" ? p.question : {};
        const q = qRaw as Record<string, unknown>;
        run.questions = [
          ...run.questions.filter((x) => x.pending_id !== pendingId),
          {
            pending_id: pendingId,
            request_id: rid,
            tool_call_id: p.tool_call_id ? String(p.tool_call_id) : undefined,
            question: {
              prompt: String(q.prompt ?? ""),
              options: Array.isArray(q.options)
                ? q.options.map((o) => String(o)).filter(Boolean)
                : [],
              multi: Boolean(q.multi),
              allow_input: q.allow_input !== false,
            },
            status: "pending",
            ts: p.ts ? String(p.ts) : undefined,
          },
        ];
        run.status = "等待你回答 Agent 的反问…";
        break;
      }
      case "agent.chat.ask_user_resolved": {
        // 镜像 approvals 的 resolved：对应条目翻状态（answered/timeout/cancelled）
        const pendingId = String(p.pending_id ?? "");
        const status = p.status === "answered" || p.status === "timeout"
          || p.status === "cancelled"
          ? p.status : "cancelled";
        run.questions = run.questions.map((x) => (
          x.pending_id === pendingId
            ? {
                ...x,
                status,
                answer: p.answer ? String(p.answer) : x.answer,
                chosen_option: p.chosen_option ? String(p.chosen_option) : x.chosen_option,
              }
            : x
        ));
        break;
      }
      case "agent.chat.interrupt_request": {
        // 镜像 approvals：按 pending_id 去重 upsert 一条 pending 暂停
        const pendingId = String(p.pending_id ?? "");
        if (!pendingId) return;
        run.interrupts = [
          ...run.interrupts.filter((x) => x.pending_id !== pendingId),
          {
            pending_id: pendingId,
            request_id: rid,
            tool_call_id: p.tool_call_id ? String(p.tool_call_id) : undefined,
            reason: String(p.reason ?? ""),
            options: Array.isArray(p.options)
              ? p.options.map((o) => String(o)).filter(Boolean)
              : [],
            status: "pending",
            ts: p.ts ? String(p.ts) : undefined,
          },
        ];
        const waiting = findRunningTool(run, "builtin:interrupt");
        if (waiting && waiting.tool.status === "running") waiting.tool.status = "waiting";
        run.status = "Agent 请求在任意步骤暂停，等待你确认…";
        break;
      }
      case "agent.chat.interrupt_resolved": {
        // 镜像 approvals 的 resolved：对应条目翻状态（resumed/stopped/timeout/cancelled）
        const pendingId = String(p.pending_id ?? "");
        const status = p.status === "resumed" || p.status === "stopped"
          || p.status === "timeout" || p.status === "cancelled"
          ? p.status : "cancelled";
        run.interrupts = run.interrupts.map((x) => (
          x.pending_id === pendingId
            ? {
                ...x,
                status,
                answer: p.answer ? String(p.answer) : x.answer,
                chosen_option: p.chosen_option ? String(p.chosen_option) : x.chosen_option,
              }
            : x
        ));
        const decided = findRunningTool(run, "builtin:interrupt");
        if (decided && decided.tool.status === "waiting") {
          decided.tool.status = status === "resumed" ? "running" : "denied";
        }
        run.status = status === "resumed" ? "已确认继续，正在执行…" : "已确认暂停/放弃，正在收尾…";
        break;
      }
      case "agent.chat.error": {
        run.status = String(p.message ?? p.code ?? "生成失败");
        run.error = run.status;
        run.timeline.forEach((item) => {
          if (item.kind === "tool" && (item.tool.status === "running" || item.tool.status === "waiting")) {
            item.tool.status = "error";
            item.tool.error = "已中止";
          }
          if (item.kind === "thinking" && !item.finished) item.finished = true;
        });
        run.streaming = false;
        run.ended = true;
        run.active = false; // 终态：清「运行中」标记（Agent 状态黄点据此消失）
        finalizePendingInterrupts(run);
        break;
      }
      case "agent.chat.cancelled": {
        run.status = "已停止";
        run.timeline.forEach((item) => {
          if (item.kind === "tool" && (item.tool.status === "running" || item.tool.status === "waiting")) {
            item.tool.status = "error";
            item.tool.error = "已停止";
          }
          if (item.kind === "thinking" && !item.finished) item.finished = true;
        });
        run.streaming = false;
        run.ended = true;
        run.active = false; // 终态：取消同样清「运行中」标记（用户主动停止不打完成标，但运行态归零）
        finalizePendingInterrupts(run);
        break;
      }
      case "agent.chat.done": {
        run.streaming = false;
        run.ended = true;
        run.active = false;
        run.status = "";
        finalizePendingInterrupts(run);
        break;
      }
      default:
        return;
    }

    // 嵌套对象原地更新；替换 runs 引用触发所有订阅者（AppShell 不渲染，页面用 subscribe 读取）
    set((s) => ({ runs: { ...s.runs } }));
  },
}));

/**
 * 应用级 live 快照聚合器（下沉共享版）：把 agent.chat.* SSE 事件持续喂给 useLiveRun，
 * 并在终结事件时清除 useLiveAgentRun 的 in-flight 标记。
 *
 * 原先只挂在 AppShell（主窗口跨路由常驻）——浮窗（?float=1，独立 JS 实例，FloatShell
 * 不渲染 AppShell）没有聚合器 → 浮窗内的 Agent 详情页拿不到 in-flight 快照，工作流/
 * 跨窗口发起的对话不实时。现在主窗口（AppShell）与浮窗（FloatShell）各挂一份：
 * SSE 是每窗口一条流、事件广播到所有实例，各自聚合互不影响。
 */
export function useLiveRunBootstrap() {
  // 终结（done / error / cancelled）→ 清 in-flight 标记（避免「离开期间已结束」被误判为仍在运行）
  useEffect(() => {
    const onTerminal = (p: Record<string, unknown>) => {
      useLiveAgentRun.getState().clear(String(p.agent_id ?? ""), String(p.request_id ?? ""));
    };
    const u1 = subscribeEvent("agent.chat.done", onTerminal);
    const u2 = subscribeEvent("agent.chat.error", onTerminal);
    const u3 = subscribeEvent("agent.chat.cancelled", onTerminal);
    return () => { u1(); u2(); u3(); };
  }, []);

  // 全部 agent.chat.* 事件 → 应用级快照（Agent 页卸载/跨窗口期间事件不丢）
  useEffect(() => {
    const types = [
      "agent.chat.start",
      "agent.chat.delta", "agent.chat.reasoning", "agent.chat.step",
      "agent.chat.approval_request", "agent.chat.approval_resolved",
      "agent.chat.ask_user_request", "agent.chat.ask_user_resolved",
      "agent.chat.interrupt_request", "agent.chat.interrupt_resolved",
      "agent.chat.error", "agent.chat.done", "agent.chat.cancelled",
    ];
    const unsubs = types.map((t) => subscribeEvent(t, (p) => {
      useLiveRun.getState().handle(t, p as Record<string, unknown>);
    }));
    return () => { unsubs.forEach((fn) => fn()); };
  }, []);
}
