import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
  BookOpen, ChevronDown, ChevronRight, Folder, Pencil, Plus, RefreshCw, Search,
  Trash2, X, XCircle,
} from "lucide-react";
import { sendCommand } from "../services/ws";
import { useToast } from "../components/toast";
import { confirmOpen } from "../components/ConfirmDialog";
import { promptOpen } from "../components/PromptDialog";
import { KnowledgeTabBar } from "../features/knowledge/KnowledgeTabBar";
import { useKnowledgeTabs } from "../features/knowledge/tabs";
import { useKnowledgeStore, type KnowledgeBase, type KnowledgeGroup } from "../features/workflow/knowledge";
import { Button, EmptyState, PageHeader, SearchInput, Skeleton } from "../ui";
import "./WorkflowPage.css";
import "./KnowledgePage.css";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function formatTime(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/** 知识库列表页：与 Agent 列表页（AgentListPage）同构 —— 标签栏 + 页头 + 分组区块 + 卡片 + 新建/分组弹窗 */
export function KnowledgePage() {
  const navigate = useNavigate();
  const toast = useToast();
  const bases = useKnowledgeStore((s) => s.bases);
  const loading = useKnowledgeStore((s) => s.loading);
  const load = useKnowledgeStore((s) => s.load);
  const groups = useKnowledgeStore((s) => s.groups);
  const loadGroups = useKnowledgeStore((s) => s.loadGroups);
  /** 列表加载失败（store 的 load 吞掉错误，这里用同一条 RPC 探测一次错误文案） */
  const [loadError, setLoadError] = useState("");

  /** 列表页搜索词（纯前端过滤：知识库名称 / 所属分组名） */
  const [listQuery, setListQuery] = useState("");
  /** 新建知识库弹窗 */
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newGroup, setNewGroup] = useState("");
  /** 分组新建/重命名弹窗 */
  const [groupEditor, setGroupEditor] = useState<{ open: boolean; id: string; name: string; color: string }>(
    { open: false, id: "", name: "", color: "" });
  /** 分组展开状态：存「展开集」（无记录=收缩，新分组默认收缩；首次全收缩），localStorage 记忆上次状态（同 Agent 列表页） */
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem("knowledge.groupOpen");
      const arr = raw ? JSON.parse(raw) : null;
      return new Set(Array.isArray(arr) ? arr.filter((k): k is string => typeof k === "string") : []);
    } catch { return new Set(); }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("knowledge.groupOpen", JSON.stringify([...expandedGroups]));
    } catch { /* 隐私模式等写入失败不记忆 */ }
  }, [expandedGroups]);
  // 分组顶行拖拽排序（同 Agent 列表页）：dragId 拖动源、overId 插入目标、dragFromRef 跨渲染取源、suppressClickRef 防拖拽松手误触折叠
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const dragFromRef = useRef<string | null>(null);
  const suppressClickRef = useRef(false);

  /** 加载列表：store 订阅 SSE 自动刷新，这里只负责首屏/手动刷新 + 探测错误文案 */
  async function loadAll() {
    void loadGroups(true);
    try {
      await sendCommand("knowledge.list", {});
      setLoadError("");
    } catch (e) {
      setLoadError(errText(e));
    }
    void load(true);
  }

  // 挂载时加载 + 重置激活标签
  useEffect(() => {
    void loadAll();
    useKnowledgeTabs.getState().setActive("");
  }, [load, loadGroups]);

  /** 组色：空则按组名 hash 出一个稳定颜色（零存储也能有彩色方块） */
  function groupColor(g: KnowledgeGroup): string {
    if (g.color) return g.color;
    let h = 0;
    for (let i = 0; i < g.name.length; i++) h = (h * 31 + g.name.charCodeAt(i)) >>> 0;
    return `hsl(${h % 360} 55% 48%)`;
  }

  function toggleGroup(id: string) {
    setExpandedGroups((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function submitGroupEditor() {
    const st = useKnowledgeStore.getState();
    const name = groupEditor.name.trim() || "未命名分组";
    setGroupEditor((s) => ({ ...s, open: false }));
    try {
      if (groupEditor.id) {
        await st.renameGroup(groupEditor.id, name);
        if (groupEditor.color) await st.setGroupColor(groupEditor.id, groupEditor.color);
      } else {
        await st.createGroup(name, groupEditor.color);
      }
    } catch (e) {
      toast.err(`分组操作失败：${errText(e)}`);
    }
  }

  async function deleteGroup(g: KnowledgeGroup) {
    const ok = await confirmOpen({
      title: "删除分组",
      message: "删除分组不会删除其中的知识库，成员会移回未分组。确定？",
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await useKnowledgeStore.getState().deleteGroup(g.id);
    } catch (e) {
      toast.err(`删除分组失败：${errText(e)}`);
    }
  }

  /** 分组顶行拖拽排序：乐观更新本地顺序 → knowledge.group.reorder 持久化 → 失败回滚并 toast */
  async function reorderGroups(newIds: string[]) {
    const prev = groups;
    const pos = new Map(newIds.map((id, i) => [id, i]));
    useKnowledgeStore.setState({
      groups: [...prev].sort(
        (a, b) => (pos.get(a.id) ?? newIds.length) - (pos.get(b.id) ?? newIds.length),
      ),
    });
    try {
      await useKnowledgeStore.getState().reorderGroups(newIds);
    } catch (e) {
      useKnowledgeStore.setState({ groups: prev });
      toast.err(`分组排序失败：${errText(e)}`);
    }
  }

  async function moveToGroup(item: KnowledgeBase, gid: string) {
    try {
      await useKnowledgeStore.getState().moveToGroup(item.id, gid);
      const gname = groups.find((x) => x.id === gid)?.name;
      toast.ok(gid ? `已移入分组「${gname || gid}」` : "已移回未分组");
    } catch (e) {
      toast.err(`移动失败：${errText(e)}`);
    }
  }

  function openBase(item: KnowledgeBase) {
    useKnowledgeTabs.getState().ensure(item.id, item.name || "未命名知识库");
    navigate(`/knowledge/${encodeURIComponent(item.id)}`);
  }

  async function submitCreate() {
    if (busy) return;
    setBusy(true);
    try {
      const name = newName.trim() || "未命名知识库";
      const base = await useKnowledgeStore.getState().create(name, newDesc.trim(), newGroup);
      const id = base?.id ?? "";
      if (!id) throw new Error("创建结果缺少知识库 ID");
      const label = base?.name || name;
      useKnowledgeTabs.getState().ensure(id, label);
      setCreating(false);
      setNewName("");
      setNewDesc("");
      setNewGroup("");
      toast.ok(`已创建知识库「${label}」`);
      navigate(`/knowledge/${encodeURIComponent(id)}`);
    } catch (e) {
      toast.err(`新建知识库失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function renameBase(item: KnowledgeBase) {
    const name = await promptOpen(`重命名知识库「${item.name || "未命名知识库"}」`, item.name);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) {
      toast.err("知识库名称不能为空");
      return;
    }
    try {
      await sendCommand("knowledge.save", { base: { ...item, name: trimmed } });
      toast.ok(`已重命名为「${trimmed}」`);
      useKnowledgeTabs.getState().rename(item.id, trimmed);
      void load(true);
    } catch (e) {
      toast.err(`重命名失败：${errText(e)}`);
    }
  }

  async function deleteBase(item: KnowledgeBase) {
    const purge = item.local === true;
    const ok = await confirmOpen({
      title: "删除知识库",
      message: purge
        ? `确定删除知识库「${item.name}」及其本地副本？该操作不可恢复。`
        : `确定删除知识库「${item.name}」（外部引用）？该操作不可恢复。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("knowledge.delete", { id: item.id, purge });
      useKnowledgeTabs.getState().close(item.id);
      toast.ok(`已删除「${item.name}」`);
      void load(true);
      void loadGroups(true);
    } catch (e) {
      toast.err(`删除失败：${errText(e)}`);
    }
  }

  function startCreate() {
    setNewName("");
    setNewDesc("");
    setNewGroup("");
    setCreating(true);
  }

  /** 分组区块：注册表里的每个组 + 「未分组」兜底 */
  const sections = [
    ...groups.map((g) => ({
      id: g.id,
      name: g.name,
      color: groupColor(g),
      isUngrouped: false,
      items: bases.filter((b) => b.folder_id === g.id),
    })),
    {
      id: "__none__",
      name: "未分组",
      color: "",
      isUngrouped: true,
      items: bases.filter((b) => !b.folder_id),
    },
  ].filter((s) => !s.isUngrouped || s.items.length > 0 || groups.length === 0);

  /** 搜索过滤：命中知识库名称或分组名（分组名命中时整组保留），空分组不显示 */
  const filteredSections = (() => {
    const q = listQuery.trim().toLowerCase();
    if (!q) return sections;
    return sections
      .map((s) => ({
        ...s,
        items: s.name.toLowerCase().includes(q)
          ? s.items
          : s.items.filter((b) => (b.name || "未命名知识库").toLowerCase().includes(q)),
      }))
      .filter((s) => s.items.length > 0);
  })();

  function renderCard(item: KnowledgeBase) {
    const updatedPart = item.updated_at ? ` · 更新于 ${formatTime(item.updated_at)}` : "";
    return (
      <div className="wf-card" key={item.id}>
        <button
          className="wf-card__main"
          title="打开知识库"
          onClick={() => openBase(item)}
        >
          <span className="wf-card__name">{item.name || "未命名知识库"}</span>
          <span className="wf-card__meta">{item.description || "暂无说明"}</span>
          <span className="wf-card__meta">
            {item.type === "folder" ? "文件夹" : "文件"} · {item.file_count ?? 0} 个文本文件
            {" · "}{item.local ? "本地副本" : "外部引用"}{updatedPart}
          </span>
        </button>
        <div className="wf-card__actions">
          <button className="wf-btn" onClick={() => openBase(item)}>
            <BookOpen size={13} /> 打开
          </button>
          <button className="wf-btn" onClick={() => void renameBase(item)}>
            <Pencil size={13} /> 重命名
          </button>
          <select
            className="wf-card__move"
            title="移动到分组"
            value={item.folder_id || ""}
            onChange={(e) => void moveToGroup(item, e.target.value)}
          >
            <option value="">未分组</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
          <button className="wf-btn danger" onClick={() => void deleteBase(item)}>
            <Trash2 size={13} /> 删除
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wf-page wf-page--list kb-list">
      <KnowledgeTabBar />
      <div className="wf-list__head">
        <PageHeader
          breadcrumb={[
            { label: "工作台", onClick: () => navigate("/") },
            { label: "知识库" },
          ]}
          icon={<BookOpen size={18} />}
          title={
            <>
              知识库
              <span className="wf-list__stat">
                共 {bases.length} 个{groups.length ? ` · ${groups.length} 个分组` : ""}
              </span>
            </>
          }
          center={
            <>
              <SearchInput
                value={listQuery}
                onValueChange={setListQuery}
                placeholder="搜索知识库名称或分组"
                aria-label="搜索知识库"
              />
              {listQuery.trim() ? (
                <span className="wf-list__count">
                  匹配 {filteredSections.reduce((n, s) => n + s.items.length, 0)} 个
                </span>
              ) : null}
            </>
          }
          actions={
            <>
              <Button
                size="sm"
                variant="secondary"
                icon={<RefreshCw size={14} />}
                loading={loading}
                onClick={() => void loadAll()}
              >
                刷新
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon={<Folder size={14} />}
                onClick={() => setGroupEditor({ open: true, id: "", name: "", color: "" })}
              >
                新建分组
              </Button>
              <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={startCreate}>
                新建知识库
              </Button>
            </>
          }
        />
      </div>

      <div className="wf-list">
        {loading && bases.length === 0 ? (
          <div className="wf-list__skeleton">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} height={64} className="wf-list__skeleton-row" />
            ))}
          </div>
        ) : loadError ? (
          <EmptyState
            className="wf-list__empty"
            icon={<XCircle size={20} />}
            title="加载知识库列表失败"
            description={loadError}
            action={
              <Button size="sm" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => void loadAll()}>
                重试
              </Button>
            }
          />
        ) : bases.length === 0 ? (
          <EmptyState
            className="wf-list__empty"
            icon={<BookOpen size={20} />}
            title="还没有知识库"
            description="新建本地知识库或导入现有目录，Agent 节点可直接挂载检索。"
            action={
              <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={startCreate}>
                新建知识库
              </Button>
            }
          />
        ) : filteredSections.length === 0 ? (
          <EmptyState
            className="wf-list__empty"
            icon={<Search size={20} />}
            title="没有匹配的知识库"
            description={`未找到包含「${listQuery.trim()}」的知识库名称或分组。`}
            action={<Button size="sm" variant="secondary" onClick={() => setListQuery("")}>清空搜索</Button>}
          />
        ) : (
          filteredSections.map((s) => {
            // 搜索中强制展开（命中项必须可见）；非搜索态按记忆的展开集渲染
            const isCollapsed = !expandedGroups.has(s.id) && !listQuery.trim();
            const grp = groups.find((g) => g.id === s.id);
            const dragEnabled = !s.isUngrouped && !listQuery.trim();
            return (
              <section className="agent-group" key={s.id}>
                <div
                  className={
                    "agent-group__head"
                    + (dragEnabled && dragId === s.id ? " is-dragging" : "")
                    + (overId === s.id ? " drop-target" : "")
                  }
                  draggable={dragEnabled}
                  onClick={() => {
                    if (suppressClickRef.current) return;
                    toggleGroup(s.id);
                  }}
                  onDragStart={(e) => {
                    if (!dragEnabled) return;
                    dragFromRef.current = s.id;
                    setDragId(s.id);
                    e.dataTransfer.effectAllowed = "move";
                    try { e.dataTransfer.setData("text/plain", s.id); } catch { /* 旧浏览器 */ }
                  }}
                  onDragOver={(e) => {
                    if (!dragEnabled || !dragFromRef.current || dragFromRef.current === s.id) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (overId !== s.id) setOverId(s.id);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = dragFromRef.current;
                    dragFromRef.current = null;
                    setOverId(null);
                    if (!dragEnabled || !from || from === s.id) return;
                    // 用完整 groups（真实分组顺序，非过滤后）计算新顺序
                    const ids = groups.map((g) => g.id);
                    const fromIdx = ids.indexOf(from);
                    const toIdx = ids.indexOf(s.id);
                    if (fromIdx < 0 || toIdx < 0) return;
                    ids.splice(fromIdx, 1);
                    ids.splice(toIdx, 0, from);
                    void reorderGroups(ids);
                  }}
                  onDragEnd={() => {
                    dragFromRef.current = null;
                    setDragId(null);
                    setOverId(null);
                    suppressClickRef.current = true;
                    window.setTimeout(() => { suppressClickRef.current = false; }, 0);
                  }}
                >
                  <span className="agent-group__caret">
                    {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  </span>
                  <span
                    className="agent-group__cube"
                    style={{ background: s.color || "var(--accent, #4f46e5)" }}
                  />
                  <span className="agent-group__name">{s.name}</span>
                  <span className="agent-group__badge">{s.items.length}</span>
                  {!s.isUngrouped && grp ? (
                    <>
                      <button
                        className="agent-group__rename"
                        title="重命名分组"
                        onClick={(e) => { e.stopPropagation(); setGroupEditor({ open: true, id: grp.id, name: grp.name, color: grp.color }); }}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className="agent-group__del"
                        title="删除分组（成员移回未分组）"
                        onClick={(e) => { e.stopPropagation(); void deleteGroup(grp); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </>
                  ) : null}
                </div>
                {!isCollapsed ? (
                  <div className="agent-group__body">
                    {s.items.length
                      ? s.items.map(renderCard)
                      : <div className="agent-group__empty">该分组下暂无知识库</div>}
                  </div>
                ) : null}
              </section>
            );
          })
        )}
      </div>

      {creating ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setCreating(false); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              新建知识库
              <button className="prompt-dialog__close" title="取消" onClick={() => setCreating(false)}><X size={14} /></button>
            </div>
            <input
              className="prompt-dialog__input"
              autoFocus
              value={newName}
              spellCheck={false}
              placeholder="知识库名称"
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submitCreate(); }}
            />
            <input
              className="prompt-dialog__input"
              style={{ marginTop: 8 }}
              value={newDesc}
              spellCheck={false}
              placeholder="说明（可选）"
              onChange={(e) => setNewDesc(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submitCreate(); }}
            />
            {/* 创建即分组：默认「未分组」；选中分组时创建成功后自动写入 folder_id */}
            <select
              className="prompt-dialog__input"
              style={{ marginTop: 8 }}
              value={newGroup}
              title="所属分组（默认未分组）"
              onChange={(e) => setNewGroup(e.target.value)}
            >
              <option value="">未分组</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
            <div className="prompt-dialog__row">
              <span className="prompt-dialog__hint">创建后进入详情页；Agent 节点可直接挂载检索</span>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setCreating(false)}>取消</button>
                <button className="prompt-dialog__btn primary" disabled={busy} onClick={() => void submitCreate()}>创建</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {groupEditor.open ? (
        <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) setGroupEditor((s) => ({ ...s, open: false })); }}>
          <div className="prompt-dialog" role="dialog" aria-modal="true">
            <div className="prompt-dialog__title">
              {groupEditor.id ? "重命名分组" : "新建分组"}
              <button className="prompt-dialog__close" title="取消" onClick={() => setGroupEditor((s) => ({ ...s, open: false }))}><X size={14} /></button>
            </div>
            <input
              className="prompt-dialog__input"
              autoFocus
              value={groupEditor.name}
              spellCheck={false}
              placeholder="分组名称"
              onChange={(e) => setGroupEditor((s) => ({ ...s, name: e.target.value }))}
              onKeyDown={(e) => { if (e.key === "Enter") void submitGroupEditor(); }}
            />
            <div className="prompt-dialog__row">
              <label className="agent-group__color">
                <input
                  type="color"
                  value={groupEditor.color || "#4f46e5"}
                  onChange={(e) => setGroupEditor((s) => ({ ...s, color: e.target.value }))}
                />
                <span>分组颜色</span>
              </label>
              <div className="prompt-dialog__btns">
                <button className="prompt-dialog__btn" onClick={() => setGroupEditor((s) => ({ ...s, open: false }))}>取消</button>
                <button className="prompt-dialog__btn primary" onClick={() => void submitGroupEditor()}>
                  {groupEditor.id ? "保存" : "创建"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
