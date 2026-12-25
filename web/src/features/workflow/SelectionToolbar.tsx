import {
  Columns3, Copy, Group, LayoutGrid, Rows3, Trash2, Ungroup,
} from "lucide-react";

export interface SelectionToolbarProps {
  /** 选中节点总数 */
  count: number;
  /** 选中节点中是否包含 group 节点（解组按钮可用性） */
  hasGroup: boolean;
  /** 选中节点数 ≥ 2（打组按钮可用性） */
  canGroup: boolean;
  onAlignRow: () => void;
  onAlignColumn: () => void;
  onAlignGrid: () => void;
  onDuplicate: () => void;
  onGroup: () => void;
  onUngroup: () => void;
  onDelete: () => void;
}

/** 多选悬浮工具条：水平排列 / 垂直排列 / 宫格排列 / 复制 / 打组 / 解组 / 删除 */
export function SelectionToolbar({
  count,
  hasGroup,
  canGroup,
  onAlignRow,
  onAlignColumn,
  onAlignGrid,
  onDuplicate,
  onGroup,
  onUngroup,
  onDelete,
}: SelectionToolbarProps) {
  const disabled = count < 2;
  return (
    <div className="wf-seltoolbar" role="toolbar" aria-label="节点操作">
      <button
        className="wf-seltoolbar__btn"
        title="水平排列"
        disabled={disabled}
        onClick={onAlignRow}
      >
        <Rows3 size={13} />
      </button>
      <button
        className="wf-seltoolbar__btn"
        title="垂直排列"
        disabled={disabled}
        onClick={onAlignColumn}
      >
        <Columns3 size={13} />
      </button>
      <button
        className="wf-seltoolbar__btn"
        title="宫格排列"
        disabled={disabled}
        onClick={onAlignGrid}
      >
        <LayoutGrid size={13} />
      </button>
      <button
        className="wf-seltoolbar__btn"
        title="复制选中节点"
        disabled={count < 1}
        onClick={onDuplicate}
      >
        <Copy size={13} />
      </button>
      <button
        className="wf-seltoolbar__btn"
        title="将选中节点打组"
        disabled={!canGroup}
        onClick={onGroup}
      >
        <Group size={13} />
      </button>
      <button
        className="wf-seltoolbar__btn"
        title="解除分组"
        disabled={!hasGroup}
        onClick={onUngroup}
      >
        <Ungroup size={13} />
      </button>
      <span className="wf-seltoolbar__sep" />
      <button
        className="wf-seltoolbar__btn wf-seltoolbar__btn--danger"
        title="删除选中节点"
        disabled={count < 1}
        onClick={onDelete}
      >
        <Trash2 size={13} />
      </button>
    </div>
  );
}
