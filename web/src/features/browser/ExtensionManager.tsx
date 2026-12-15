/**
 * 浏览器扩展管理（unpacked 目录 / .crx 自动解包；支持按 Profile 分配白名单）。
 *
 * 共享组件：
 *  - embedded=true：渲染管理内容本体（供 SettingsModal 的 tab 内嵌使用，不带弹窗壳）
 *  - embedded=false：createPortal 到 document.body 渲染完整弹窗（遮罩 + 面板 + 标题栏 + 关闭按钮）
 *
 * 数据来源：
 *  - 挂载时 sendCommand("browser.extension.list", {}) 加载
 *  - 订阅 SSE 事件 browser.extension.changed 自动刷新（卸载时取消订阅）
 *  - 添加/删除/启停/分配/重新加载走 browser.extension.* RPC
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Puzzle, RotateCcw, Trash2, X } from "lucide-react";
import { sendCommand, subscribeEvent, BridgeCommandError } from "../../services/ws";
import { useToast } from "../../components/toast";
import { useDraggable } from "../../hooks/useDraggable";
import { confirmOpen } from "../../components/ConfirmDialog";
import "./ExtensionManager.css";

/** 扩展条目（与后端 browser.extension.list 返回结构一致） */
export interface BrowserExtension {
  id: string;
  name: string;
  version: string;
  path: string;
  source: "unpacked" | "crx";
  enabled: boolean;
  created_at: string;
}

/** Profile 白名单条目（与后端 browser.extension.list 的 profiles 字段一致） */
export interface ExtensionProfile {
  id: string;
  name: string;
  is_shared: boolean;
  /** null = 默认（全启用项）；[] = 全关；string[] = 白名单 */
  extensions: string[] | null;
}

interface ExtensionManagerProps {
  /** true = 内嵌渲染（设置 tab）；false = createPortal 弹窗 */
  embedded?: boolean;
  /** 弹窗模式的关闭回调（遮罩点击 / Escape / × 按钮触发）；embedded=true 时忽略 */
  onClose?: () => void;
}

export function ExtensionManager({ embedded = false, onClose }: ExtensionManagerProps) {
  const toast = useToast();

  const [extensions, setExtensions] = useState<BrowserExtension[]>([]);
  const [profiles, setProfiles] = useState<ExtensionProfile[]>([]);
  const [loading, setLoading] = useState(false);

  // 添加扩展：路径输入
  const [addPath, setAddPath] = useState("");
  const [adding, setAdding] = useState(false);

  // 各 profile 的勾选状态（profile.id → 勾选的扩展 id 数组）
  // undefined = 未操作（null 语义），[] = 全关
  const [assignState, setAssignState] = useState<Record<string, string[] | undefined>>({});

  // 重新加载按钮
  const [reloading, setReloading] = useState(false);

  // 单行删除时的 loading 标记
  const [deleting, setDeleting] = useState<string | null>(null);

  // 单行切换时的 loading 标记
  const [toggling, setToggling] = useState<string | null>(null);

  // 加载列表（扩展 + profile）
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await sendCommand("browser.extension.list", {});
      setExtensions((r.extensions as BrowserExtension[]) ?? []);
      setProfiles((r.profiles as ExtensionProfile[]) ?? []);
    } catch {
      /* 桥接未就绪 / 读取失败：保留旧数据 */
    } finally {
      setLoading(false);
    }
  }, []);

  // 挂载加载 + 订阅 SSE 变更事件（卸载时取消订阅）
  useEffect(() => {
    void load();
    const unsub = subscribeEvent("browser.extension.changed", () => { void load(); });
    return () => unsub();
  }, [load]);

  // ---- 添加扩展 ----
  async function handleAdd() {
    const path = addPath.trim();
    if (!path || adding) return;
    setAdding(true);
    try {
      await sendCommand("browser.extension.add", { path });
      setAddPath("");
      await load();
      toast.ok(`已添加扩展：${path}`);
    } catch (e) {
      toast.err(e instanceof BridgeCommandError ? e.message : String(e));
    } finally {
      setAdding(false);
    }
  }

  // ---- 删除扩展 ----
  async function handleRemove(ext: BrowserExtension) {
    const ok = await confirmOpen({
      title: `删除扩展「${ext.name}」？`,
      message: "仅移除登记，不删除扩展文件目录。",
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    setDeleting(ext.id);
    try {
      await sendCommand("browser.extension.remove", { id: ext.id });
      await load();
      toast.ok(`已删除扩展「${ext.name}」`);
    } catch (e) {
      toast.err(`删除失败：${e instanceof BridgeCommandError ? e.message : String(e)}`);
    } finally {
      setDeleting(null);
    }
  }

  // ---- 启用/停用切换（行内即时刷新） ----
  async function handleToggle(ext: BrowserExtension) {
    if (toggling) return;
    setToggling(ext.id);
    try {
      await sendCommand("browser.extension.toggle", { id: ext.id, enabled: !ext.enabled });
      // 行内即时刷新：更新本地状态，无需完整 reload
      setExtensions((prev) =>
        prev.map((x) => (x.id === ext.id ? { ...x, enabled: !x.enabled } : x)),
      );
    } catch (e) {
      toast.err(`切换失败：${e instanceof BridgeCommandError ? e.message : String(e)}`);
    } finally {
      setToggling(null);
    }
  }

  // ---- 按 Profile 分配 ----
  // 勾选/取消即时 assign：
  //   ids: undefined → 后端 raw is None → 恢复默认
  //   ids: []        → 全关
  //   ids: [...]     → 白名单
  async function handleAssign(profileId: string, ids: string[] | undefined) {
    // ids = undefined 时传 undefined（JSON 序列化后字段缺失 → 后端 raw is None）
    // ids = [] 时传 []（JSON 序列化后是 [] → 后端 raw = [] → 全关）
    try {
      await sendCommand("browser.extension.assign", {
        profile_id: profileId,
        ids,
      });
      setAssignState((prev) => ({ ...prev, [profileId]: ids }));
      // 同步更新 profiles 状态（null ↔ undefined 语义统一为 undefined 便于前端逻辑）
      setProfiles((prev) =>
        prev.map((p) => (p.id === profileId ? { ...p, extensions: ids ?? null } : p)),
      );
    } catch (e) {
      toast.err(`分配失败：${e instanceof BridgeCommandError ? e.message : String(e)}`);
    }
  }

  // 获取某 profile 当前勾选的扩展 id 数组（null/undefined = 未操作 = 默认）
  function getProfileAssigned(profile: ExtensionProfile): string[] | null {
    // assignState 中 undefined 表示用户未操作过 → 用 profile.extensions（后端初始值）
    // 用户操作后（勾选/取消）→ 用 assignState 中记录的值
    const v = assignState[profile.id];
    if (v !== undefined) return v;
    // profile.extensions: null = 默认（全启用项）；[] = 全关；string[] = 白名单
    return profile.extensions;
  }

  // ---- 重新加载浏览器 ----
  async function handleReload() {
    if (reloading) return;
    setReloading(true);
    try {
      await sendCommand("browser.extension.reload", {});
      toast.ok("已重启原生浏览器：扩展配置对新开的标签页生效，请重开当前标签页");
    } catch (e) {
      toast.err(`重新加载失败：${e instanceof BridgeCommandError ? e.message : String(e)}`);
    } finally {
      setReloading(false);
    }
  }

  // 弹窗可拖拽：标题栏作为把手（项目统一 useDraggable；仅弹窗模式启用）
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  // 弹窗模式：Escape 关闭
  useEffect(() => {
    if (embedded) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [embedded, onClose]);

  // 非 shared profiles（shared 不需要分配）
  const nonSharedProfiles = profiles.filter((p) => !p.is_shared);

  const content = (
    <div className="ext-mgr__body">

      {/* ---- 添加扩展 ---- */}
      <div className="ext-mgr__add">
        <input
          className="ext-mgr__add-input"
          value={addPath}
          placeholder="粘贴已解压扩展目录或 .crx 文件路径"
          spellCheck={false}
          disabled={adding}
          onChange={(e) => setAddPath(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void handleAdd(); } }}
        />
        <button
          type="button"
          className="ext-mgr__btn ext-mgr__btn--primary"
          disabled={adding || addPath.trim() === ""}
          onClick={() => void handleAdd()}
        >
          {adding ? <Loader2 size={13} className="spin" /> : "添加"}
        </button>
      </div>

      {/* ---- 扩展列表 ---- */}
      {loading && extensions.length === 0 ? (
        <div className="ext-mgr__empty">
          <Loader2 size={14} className="spin" /> 读取中…
        </div>
      ) : extensions.length === 0 ? (
        <div className="ext-mgr__empty">暂无扩展：粘贴扩展目录或 .crx 路径添加</div>
      ) : (
        <div className="ext-mgr__list">
          {extensions.map((ext) => (
            <div
              key={ext.id}
              className={
                "ext-mgr__item" + (ext.enabled ? "" : " ext-mgr__item--disabled")
              }
            >
              <div className="ext-mgr__info">
                <span className="ext-mgr__name">
                  {ext.name}
                  <span
                    className={
                      "ext-mgr__badge" + (ext.source === "crx" ? " ext-mgr__badge--crx" : "")
                    }
                  >
                    {ext.source}
                  </span>
                </span>
                {ext.version ? <span className="ext-mgr__version">{ext.version}</span> : null}
                <span className="ext-mgr__path" title={ext.path}>{ext.path}</span>
              </div>
              <div className="ext-mgr__actions">
                {/* 启用/停用开关 */}
                <label className="ext-mgr__switch" title={ext.enabled ? "停用" : "启用"}>
                  <input
                    type="checkbox"
                    checked={ext.enabled}
                    disabled={toggling === ext.id}
                    onChange={() => void handleToggle(ext)}
                  />
                  <span className="ext-mgr__switch-track" />
                  <span className="ext-mgr__switch-thumb" />
                </label>
                {/* 删除 */}
                <button
                  type="button"
                  className="ext-mgr__btn ext-mgr__btn--danger"
                  disabled={deleting === ext.id}
                  onClick={() => void handleRemove(ext)}
                >
                  {deleting === ext.id ? (
                    <Loader2 size={12} className="spin" />
                  ) : (
                    <Trash2 size={12} />
                  )}
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ---- 按 Profile 启用 ---- */}
      {nonSharedProfiles.length > 0 && extensions.length > 0 ? (
        <div className="ext-mgr__assign-section">
          <div className="ext-mgr__section-title">按 Profile 启用</div>
          {nonSharedProfiles.map((profile) => {
            const assigned = getProfileAssigned(profile);
            // 勾选状态：assigned === null 表示默认（全启用项）
            // assigned = [] 表示全关；assigned = [...] 表示白名单
            const checkedIds: string[] =
              assigned === null
                ? extensions.filter((e) => e.enabled).map((e) => e.id)
                : assigned;
            return (
              <div key={profile.id} className="ext-mgr__assign-row">
                <span className="ext-mgr__assign-label">{profile.name}</span>
                <div className="ext-mgr__checkboxes">
                  {extensions.map((ext) => {
                    const checked = checkedIds.includes(ext.id);
                    return (
                      <label key={ext.id} className="ext-mgr__check">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const next = checked
                              ? checkedIds.filter((x) => x !== ext.id)
                              : [...checkedIds, ext.id];
                            // 勾选/取消即时 assign：
                            //   传 undefined = 恢复默认（null 语义，后端 raw is None）
                            //   传 [] = 全关
                            //   传 [...] = 白名单
                            void handleAssign(profile.id, next.length === 0 ? [] : next);
                          }}
                        />
                        <span className="ext-mgr__check-label" title={ext.name}>
                          {ext.name}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="ext-mgr__btn ext-mgr__btn--small"
                  title="恢复默认（全启用项）"
                  onClick={() => void handleAssign(profile.id, undefined)}
                >
                  <RotateCcw size={11} /> 恢复默认
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* ---- 重新加载浏览器 ---- */}
      {extensions.length > 0 ? (
        <button
          type="button"
          className="ext-mgr__btn ext-mgr__btn--primary ext-mgr__reload"
          disabled={reloading}
          onClick={() => void handleReload()}
        >
          {reloading ? <Loader2 size={13} className="spin" /> : <Puzzle size={13} />}
          重新加载浏览器
        </button>
      ) : null}
    </div>
  );

  if (embedded) return <>{content}</>;

  return createPortal(
    <div
      className="ext-mgr__mask"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
    >
      <div ref={panelRef} className="ext-mgr__panel" role="dialog" aria-modal="true">
        <div ref={headRef} className="ext-mgr__head" {...handleProps}>
          <div className="ext-mgr__title">
            <Puzzle size={15} /> 浏览器扩展
          </div>
          <button
            type="button"
            className="ext-mgr__close"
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
