import { X } from "lucide-react";
import { useDetachDrag } from "./useDetachDrag";
import { detachToFloat } from "./floatClient";
import { useDetachStore } from "./detachStore";
import { useToast } from "../../components/toast";
import { useLiveRun } from "../agent/liveRun";
import { getAgentSessionSnapshot, hasLiveRunForAgent } from "../agent/sessionSnapshot";

/**
 * 可拖出为子窗口的标签（工作流 / Agent 共用）。
 *
 * 与浏览器标签一致：按住拖动，拖出标签栏松手 → 创建原生子窗口；
 * 点击仍是切换标签（拖拽后吞掉 click）。已脱离时标签显示虚线 +「已脱离」。
 */
export function DetachableTab({
  kind, targetId, name, active, barRef, onOpen, onClose, onDetached,
}: {
  kind: "workflow" | "agent";
  targetId: string;
  name: string;
  active: boolean;
  barRef: React.RefObject<HTMLElement | null>;
  onOpen: () => void;
  onClose: () => void;
  /** 原生子窗口创建成功后的回调（工作流用它把主窗口切走，保证单实例编辑） */
  onDetached?: () => void;
}) {
  const key = `${kind}::${targetId}`;
  const toast = useToast();
  const detached = useDetachStore((s) => key in s.detached);
  const { startDrag, suppressClick, ghost, hoverMe } = useDetachDrag({
    name,
    key,
    label: name || (kind === "workflow" ? "未命名工作流" : "未命名 Agent"),
    barRef,
    reorderable: false,
    detach: (x, y) => {
      // A1：Agent 脱离时查「空闲会话快照缓存」附加 handoff + session（与对话头部按钮路径同源），
      // 新浮窗首帧复用、不再冷加载对话；流式进行中只透传 session（冷加载 + liveRun 续接）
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
        label: name || (kind === "workflow" ? "未命名工作流" : "未命名 Agent"),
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

  return (
    <div
      className={
        "wf-tab wf-tab--item" +
        (active ? " is-active" : "") +
        (hoverMe ? " drop-target" : "") +
        (detached ? " wf-tab--detached" : "")
      }
      role="tab"
      aria-selected={active}
      data-detach-btn={key}
      title={
        detached
          ? `${name}\n已在子窗口打开`
          : `${name}\n点击切换；拖出标签栏可脱离为子窗口`
      }
      onPointerDown={(e) => {
        // 关闭按钮上的按下不启动拖拽（否则 pointer capture 会吞掉关闭按钮的 click）
        if ((e.target as HTMLElement).closest(".wf-tab__close")) return;
        startDrag(e);
      }}
      onClick={() => {
        if (suppressClick()) return;
        onOpen();
      }}
    >
      <span className="wf-tab__label">{name || (kind === "workflow" ? "未命名工作流" : "未命名 Agent")}</span>
      {detached ? <span className="nav-link__detached-tag">已脱离</span> : null}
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
      {ghost}
    </div>
  );
}
