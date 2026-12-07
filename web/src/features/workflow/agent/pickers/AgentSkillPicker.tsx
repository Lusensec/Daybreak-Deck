import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Plus, Search, Sparkles } from "lucide-react";
import type { SkillMeta } from "../../skills";

/** 浮层通用关闭：点击外部 / Esc */
function useDismiss(
  ref: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  extraRef?: React.RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (extraRef?.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [ref, extraRef, onClose]);
}

/** 浮层跟随锚点：每帧重算位置，子画布弹窗被拖动时菜单不会停留在原地 */
function useAnchorFollow(
  open: boolean,
  anchorRef: React.RefObject<HTMLElement | null>,
  place: (r: DOMRect) => { left: number; top: number },
) {
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const placeRef = useRef(place);
  placeRef.current = place;
  useEffect(() => {
    if (!open) return;
    let raf = 0;
    const tick = () => {
      const el = anchorRef.current;
      if (el) {
        const next = placeRef.current(el.getBoundingClientRect());
        setPos((p) => (p.left === next.left && p.top === next.top ? p : next));
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [open, anchorRef]);
  return pos;
}

/** Skill 选择器：只展示已管理的 Skill，支持搜索与多选 */
export function AgentSkillPicker({ skills, selected, loading, onToggle, compact = false }: {
  skills: SkillMeta[];
  selected: Set<string>;
  loading: boolean;
  onToggle: (id: string, checked: boolean) => void;
  /** 紧凑模式：仅显示图标按钮 + 已选数量（用于聊天输入条） */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);
  const pos = useAnchorFollow(open, btnRef, (r) => {
    const width = 320;
    return {
      left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
      top: Math.min(r.bottom + 4, Math.max(8, window.innerHeight - 380)),
    };
  });

  const keyword = query.trim().toLowerCase();
  const list = skills.filter((skill) => {
    if (!keyword) return true;
    return [skill.name, skill.id, skill.description, skill.category, skill.author]
      .filter(Boolean).join(" ").toLowerCase().includes(keyword);
  });

  return (
    <div className="wf-agent-tools__pickerwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={"wf-agent-tools__add" + (compact ? " wf-agent-tools__add--compact" : "")}
        onClick={() => setOpen((v) => !v)}
        title={compact ? "技能" : "添加 Skill"}
      >
        {compact ? <Sparkles size={14} /> : <Plus size={12} />}
        {compact ? null : "添加 Skill"}
        {compact && selected.size > 0 ? (
          <span className="wf-agent-tools__count">{selected.size}</span>
        ) : null}
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-agent-picker wf-agent-picker--kb" style={{ left: pos.left, top: pos.top }}>
          <div className="wf-agent-picker__head">
            <Search size={12} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 Skill"
              spellCheck={false}
            />
          </div>
          <div className="wf-agent-picker__list">
            {loading ? (
              <div className="wf-agent-tools__empty">正在读取 Skill…</div>
            ) : list.length === 0 ? (
              <div className="wf-agent-tools__empty">
                {skills.length === 0 ? "暂无 Skill，请先点击「管理」添加" : "没有匹配的 Skill"}
              </div>
            ) : list.map((skill) => {
              const active = selected.has(skill.id);
              return (
                <button
                  key={skill.id}
                  type="button"
                  className={"wf-agent-picker__tool" + (active ? " is-selected" : "")}
                  title={skill.description || skill.name}
                  onClick={() => onToggle(skill.id, !active)}
                >
                  <span className="wf-agent-picker__check">
                    {active ? <Check size={11} /> : null}
                  </span>
                  <span className="wf-agent-picker__name">{skill.name}</span>
                  <span className="wf-agent-picker__desc">
                    {skill.description || skill.category}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
