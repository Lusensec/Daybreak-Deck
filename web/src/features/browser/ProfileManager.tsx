/**
 * 浏览器 Profile 管理（多账号场景：每个 profile 有独立 cookie / localStorage）。
 *
 * 共享组件：
 *  - embedded=true：渲染管理内容本体（供 SettingsModal 的 tab 内嵌使用，不带弹窗壳）
 *  - embedded=false：createPortal 到 document.body 渲染完整弹窗（遮罩 + 面板 + 标题栏 + 关闭按钮）
 *
 * 数据来源：
 *  - 挂载时 sendCommand("browser.profile.list", {}) 加载
 *  - 订阅 SSE 事件 browser.profile.changed 自动刷新（卸载时取消订阅）
 *  - 创建 / 改名 / 删除走 browser.profile.* RPC，成功后靠事件广播或本地 reload 刷新
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Globe, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import { sendCommand, subscribeEvent } from "../../services/ws";
import { useToast } from "../../components/toast";
import { useDraggable } from "../../hooks/useDraggable";
import { confirmOpen } from "../../components/ConfirmDialog";
import "./ProfileManager.css";

/** 浏览器 Profile 条目（与后端 browser.profile.list 返回结构一致） */
export interface BrowserProfile {
  id: string;
  name: string;
  dir: string;
  is_shared: boolean;
  user_agent: string;
  created_at: string;
  last_used_at: string;
  disk_mb: number | null;
  /** 数据目录绝对路径（browser.profile.list 返回；旧版后端可能缺失） */
  dir_abs?: string;
}

interface ProfileManagerProps {
  /** true = 内嵌渲染（设置 tab）；false = createPortal 弹窗 */
  embedded?: boolean;
  /** 弹窗模式的关闭回调（遮罩点击 / Escape / × 按钮触发）；embedded=true 时忽略 */
  onClose?: () => void;
}

/** 磁盘占用格式化：保留 1 位小数 + " MB"（null 不显示） */
function formatDisk(mb: number | null): string | null {
  if (mb == null) return null;
  return `${mb.toFixed(1)} MB`;
}

/** 统一错误文案 */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function ProfileManager({ embedded = false, onClose }: ProfileManagerProps) {
  const toast = useToast();
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [loading, setLoading] = useState(false);
  // 新建表单开合与字段
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newUa, setNewUa] = useState("");
  const [creating, setCreating] = useState(false);
  // 内联改名：当前正在编辑的 profile id + 草稿名
  const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null);
  const [renamingBusy, setRenamingBusy] = useState(false);

  // 加载列表
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await sendCommand("browser.profile.list", {});
      setProfiles((r.profiles as BrowserProfile[]) ?? []);
    } catch {
      /* 桥接未就绪 / 读取失败：保留旧列表 */
    } finally {
      setLoading(false);
    }
  }, []);

  // 挂载加载 + 订阅 SSE 变更事件（卸载时取消订阅）
  useEffect(() => {
    void load();
    const unsub = subscribeEvent("browser.profile.changed", () => { void load(); });
    return () => unsub();
  }, [load]);

  async function handleCreate() {
    const name = newName.trim();
    if (!name) return;
    setCreating(true);
    try {
      await sendCommand("browser.profile.create", {
        name,
        user_agent: newUa.trim() || undefined,
      });
      setCreateOpen(false);
      setNewName("");
      setNewUa("");
      await load();
      toast.ok(`已新建 Profile：${name}`);
    } catch (e) {
      toast.err(`新建 Profile 失败：${errText(e)}`);
    } finally {
      setCreating(false);
    }
  }

  async function handleRename(profile: BrowserProfile) {
    if (!renaming || renaming.id !== profile.id) return;
    const name = renaming.draft.trim();
    if (!name || name === profile.name) { setRenaming(null); return; }
    setRenamingBusy(true);
    try {
      await sendCommand("browser.profile.rename", { id: profile.id, name });
      setRenaming(null);
      await load();
      toast.ok(`已改名为「${name}」`);
    } catch (e) {
      toast.err(`改名失败：${errText(e)}`);
    } finally {
      setRenamingBusy(false);
    }
  }

  async function handleDelete(profile: BrowserProfile) {
    const ok = await confirmOpen({
      title: `删除 Profile「${profile.name}」？`,
      message: "删除后使用该 profile 的 Agent 将降级为共享 profile。",
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    setCreating(true);
    try {
      const r = await sendCommand("browser.profile.delete", { id: profile.id });
      const del = r as { ok?: boolean; error?: string; affected_agents?: string[] };
      if (del.ok === false && del.error === "PROFILE_IN_USE") {
        toast.err("该 profile 正被浏览器标签使用，请先关闭相关标签再删除。");
        return;
      }
      if (del.affected_agents?.length) {
        toast.ok(`已删除。以下 Agent 的绑定已降级为共享：${del.affected_agents.join("、")}`);
      } else {
        toast.ok(`已删除 Profile「${profile.name}」`);
      }
      await load();
    } catch (e) {
      toast.err(`删除失败：${errText(e)}`);
    } finally {
      setCreating(false);
    }
  }

  // 弹窗可拖拽：标题栏作为把手（项目统一 useDraggable；仅弹窗模式启用）
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  // 弹窗模式：Escape 关闭（与 SettingsModal / managers.tsx 一致）
  useEffect(() => {
    if (embedded) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [embedded, onClose]);

  const content = (
    <div className="profile-mgr__body">
      <div className="profile-mgr__intro">
        每个 profile 有独立的 cookie / localStorage，用于多账号场景（如多个今日头条账号）。
      </div>

      {loading && profiles.length === 0 ? (
        <div className="profile-mgr__empty">
          <Loader2 size={14} className="spin" /> 读取中…
        </div>
      ) : profiles.length === 0 ? (
        <div className="profile-mgr__empty">暂无 Profile</div>
      ) : (
        <div className="profile-mgr__list">
          {profiles.map((p) => {
            const isRenaming = renaming?.id === p.id;
            const disk = formatDisk(p.disk_mb);
            return (
              <div key={p.id} className="profile-mgr__item">
                <div className="profile-mgr__info">
                  {isRenaming ? (
                    <input
                      className="profile-mgr__rename-input"
                      value={renaming.draft}
                      autoFocus
                      spellCheck={false}
                      disabled={renamingBusy}
                      onChange={(e) => setRenaming({ id: p.id, draft: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); void handleRename(p); }
                        else if (e.key === "Escape") { e.preventDefault(); setRenaming(null); }
                      }}
                      onBlur={() => { if (!renamingBusy) setRenaming(null); }}
                    />
                  ) : (
                    <span className="profile-mgr__name">
                      {p.name}
                      {p.is_shared && <span className="profile-mgr__badge">默认</span>}
                      {p.user_agent.trim() !== "" && <span className="profile-mgr__ua">UA 已自定义</span>}
                    </span>
                  )}
                  <span className="profile-mgr__meta">
                    {disk ? <span>{disk}</span> : null}
                    {disk && p.last_used_at ? <span>·</span> : null}
                    {p.last_used_at ? <span>最后使用 {p.last_used_at.slice(0, 10)}</span> : null}
                  </span>
                  {p.dir_abs ? (
                    <span className="profile-mgr__path" title={p.dir_abs}>
                      {p.dir_abs}
                    </span>
                  ) : null}
                </div>
                <div className="profile-mgr__actions">
                  {!p.is_shared ? (
                    isRenaming ? (
                      <>
                        <button
                          type="button"
                          className="profile-mgr__btn"
                          disabled={renamingBusy}
                          onClick={() => void handleRename(p)}
                        >
                          {renamingBusy ? <Loader2 size={12} className="spin" /> : "保存"}
                        </button>
                        <button
                          type="button"
                          className="profile-mgr__btn"
                          disabled={renamingBusy}
                          onClick={() => setRenaming(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="profile-mgr__btn"
                          onClick={() => setRenaming({ id: p.id, draft: p.name })}
                        >
                          <Pencil size={12} /> 改名
                        </button>
                        <button
                          type="button"
                          className="profile-mgr__btn profile-mgr__btn--danger"
                          onClick={() => void handleDelete(p)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      </>
                    )
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {createOpen ? (
        <div className="profile-mgr__form">
          <label className="profile-mgr__field">
            <span>名称</span>
            <input
              className="profile-mgr__input"
              value={newName}
              autoFocus
              placeholder="例如 头条·账号 1"
              spellCheck={false}
              disabled={creating}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void handleCreate(); } }}
            />
          </label>
          <label className="profile-mgr__field">
            <span>User-Agent（可选）</span>
            <input
              className="profile-mgr__input"
              value={newUa}
              placeholder="留空 = 使用默认"
              spellCheck={false}
              disabled={creating}
              onChange={(e) => setNewUa(e.target.value)}
            />
          </label>
          <div className="profile-mgr__form-actions">
            <button
              type="button"
              className="profile-mgr__btn profile-mgr__btn--primary"
              disabled={creating || newName.trim() === ""}
              onClick={() => void handleCreate()}
            >
              {creating ? <Loader2 size={13} className="spin" /> : "保存"}
            </button>
            <button
              type="button"
              className="profile-mgr__btn"
              disabled={creating}
              onClick={() => { setCreateOpen(false); setNewName(""); setNewUa(""); }}
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="profile-mgr__btn profile-mgr__btn--create"
          disabled={loading}
          onClick={() => setCreateOpen(true)}
        >
          <Plus size={13} /> 新建 Profile
        </button>
      )}
    </div>
  );

  if (embedded) return <>{content}</>;

  return createPortal(
    <div
      className="profile-mgr__mask"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
    >
      <div ref={panelRef} className="profile-mgr__panel" role="dialog" aria-modal="true">
        <div ref={headRef} className="profile-mgr__head" {...handleProps}>
          <div className="profile-mgr__title">
            <Globe size={15} /> 浏览器 Profile
          </div>
          <button
            type="button"
            className="profile-mgr__close"
            title="关闭"
            onClick={() => onClose?.()}
          >
            <X size={14} />
          </button>
        </div>
        {content}
      </div>
    </div>,
    document.body,
  );
}
