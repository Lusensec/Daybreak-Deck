import { X } from "lucide-react";
import { useDetachDrag } from "./useDetachDrag";
import { detachToFloat } from "./floatClient";
import { useDetachStore } from "./detachStore";
import { useToast } from "../../components/toast";
import { useLiveRun } from "../agent/liveRun";
import { getAgentSessionSnapshot, hasLiveRunForAgent } from "../agent/sessionSnapshot";

/** 标签状态点：黄=运行中脉冲 / 绿=已完成未查看 / 红=失败未查看（Agent / 工作流通用） */
export type DetachableTabStatus = "running" | "ok" | "err";

/** 标签状态点文案（按 kind 加前缀） */
const TAB_STATUS_TITLE: Record<DetachableTabStatus, string> = {
  running: "运行中，点击查看",
  ok: "已完成，点击查看",
  err: "执行失败，点击查看",
};
const KIND_LABEL: Record<"workflow" | "agent" | "knowledge", string> = {
  workflow: "工作流", agent: "Agent", knowledge: "知识库",
};

/** 标签名回退文案（空名时显示） */
function fallbackName(kind: "workflow" | "agent" | "knowledge"): string {
  return kind === "workflow" ? "未命名工作流" : kind === "agent" ? "未命名 Agent" : "未命名知识库";
}

/**
 * 可拖出为子窗口的标签（工作流 / Agent / 知识库共用）。
 *
 * 与浏览器标签一致：按住拖动，拖出标签栏松手 → 创建原生子窗口；
 * 点击仍是切换标签（拖拽后吞掉 click）。已脱离时标签显示虚线 +「已脱离」。
 * Agent 标签传入 status 且未激活时，状态点顶替右侧关闭按钮（防误关，只能点击查看）。
 */
export function DetachableTab({
  kind, targetId, name, active, barRef, onOpen, onClose, onDetached, status = null,
  reorderable = false, onReorder, onContextMenu,
}: {
  kind: "workflow" | "agent" | "knowledge";
  targetId: string;
  name: string;
  active: boolean;
  barRef: React.RefObject<HTMLElement | null>;
  onOpen: () => void;
  onClose: () => void;
  /** 原生子窗口创建成功后的回调（工作流用它把主窗口切走，保证单实例编辑） */
  onDetached?: () => void;
  /** Agent 状态点（未激活且非 null 时顶替关闭按钮，不可关闭） */
  status?: DetachableTabStatus | null;
  /** 允许栏内拖拽重排（默认 false：仅保留点击切换 / 拖出脱离） */
  reorderable?: boolean;
  /** 栏内松手到其它标签上：目标 key（`${kind}::${id}`），重排语义由调用方实现 */
  onReorder?: (targetKey: string) => void;
  /** 标签上右键（关闭/关闭其它/关闭左侧/关闭右侧/全部关闭），由调用方实现 */
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  const key = `${kind}::${targetId}`;
  const label = name || fallbackName(kind);
  const toast = useToast();
  const detached = useDetachStore((s) => key in s.detached);
  const { startDrag, suppressClick, ghost, hoverMe } = useDetachDrag({
    name,
    key,
    label,
    barRef,
    reorderable,
    onInBarDrop: onReorder,
    detach: (x, y) => {
      // A1：Agent 脱离时查「空闲会话快照缓存」附加 handoff + session（与对话头部按钮路径同源），
      // 新浮窗首帧复用、不再冷加载对话；流式进行中只透传 session（冷加载 + liveRun 续接）。
      // 工作流 / 知识库走简单分支：只传 key/label/kind/target/x/y，不附加会话逻辑。
      let handoff: unknown = null;
      let session = "";
      if (kind === "agent") {
        const snap = getAgentSessionSnapshot(targetId);
        if (snap) session = snap.session_id;
        const live = useLiveRun.getState();
        if (snap && !hasLiveRunForAgent(live.runs, targetId)) {
          handoff = {
            session_id: snap.session_id,
            messages: snap.messages,
            total: snap.total,
            fetched: snap.fetched,
            title: snap.title,
          };
        }
      }
      void detachToFloat({
        key,
        label,
        kind,
        menu: "",
        nav: "",
        target: targetId,
        session,
        handoff,
        x,
        y,
      }).then((ok) => {
        if (ok) onDetached?.();
        else toast.err("当前环境不支持独立子窗口（需在窗口版应用中运行）");
      });
    },
  });

  // 未激活且有状态点：状态点顶替关闭按钮，不可关闭，只能点击切换查看
  const showStatus = !active && status != null;
  const statusTitle = status ? `${KIND_LABEL[kind]} ${TAB_STATUS_TITLE[status]}` : "";
  return (
    <div
      className={
        "wf-tab wf-tab--item" +
        (active ? " is-active" : "") +
        (hoverMe ? " drop-target" : "") +
        (detached ? " wf-tab--detached" : "") +
        (reorderable ? " is-reorderable" : "")
      }
      role="tab"
      aria-selected={active}
      data-detach-btn={key}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      title={
        detached
          ? `${name}\n已在子窗口打开`
          : showStatus
            ? `${name}\n${statusTitle}`
            : `${name}\n点击切换；拖出标签栏可脱离为子窗口`
      }
      onPointerDown={(e) => {
        // 关闭按钮/状态点上的按下不启动拖拽（否则 pointer capture 会吞掉 click）
        if ((e.target as HTMLElement).closest(".wf-tab__close, .wf-tab__status")) return;
        startDrag(e);
      }}
      onClick={() => {
        if (suppressClick()) return;
        onOpen();
      }}
      onContextMenu={onContextMenu}
    >
      <span className="wf-tab__label">{label}</span>
      {detached ? <span className="nav-link__detached-tag">已脱离</span> : null}
      {showStatus && status ? (
        <span className="wf-tab__status" role="img" aria-label={statusTitle} title={statusTitle}>
          <span className={`nav-status-dot nav-status-dot--${status}`} />
        </span>
      ) : (
        <button
          className="wf-tab__close"
          title="关闭标签"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          <X size={12} />
        </button>
      )}
      {ghost}
    </div>
  );
}
