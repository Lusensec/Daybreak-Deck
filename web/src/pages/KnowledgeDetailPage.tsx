import { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { Loader2, XCircle } from "lucide-react";
import { sendCommand } from "../services/ws";
import { useToast } from "../components/toast";
import { promptOpen } from "../components/PromptDialog";
import { KnowledgeTabBar } from "../features/knowledge/KnowledgeTabBar";
import { useKnowledgeTabs } from "../features/knowledge/tabs";
import { useKnowledgeStore } from "../features/workflow/knowledge";
import { KnowledgeFileViewer } from "../features/workflow/managers";
import { useDetachStore } from "../features/floating/detachStore";
import { closeFloat } from "../features/floating/floatClient";
import { Button, EmptyState } from "../ui";
import "./WorkflowPage.css";
import "./KnowledgePage.css";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 知识库详情页（/knowledge/:id）：标签栏 + 页头（刷新/重命名/导入）+ 内容浏览（左文件树 + 右编辑器） */
export function KnowledgeDetailPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const { id = "" } = useParams();
  const bases = useKnowledgeStore((s) => s.bases);
  const loading = useKnowledgeStore((s) => s.loading);
  const load = useKnowledgeStore((s) => s.load);
  // 排他门控（AgentsPage AgentDetailGate 同款先例）：主窗口 + 该知识库已 detach 为原生子窗口
  // →「已脱离」占位；子窗口自身（?float=1）是活跃实例，不受影响
  const isFloatWindow = new URLSearchParams(location.search).get("float") === "1";
  const detachKey = id ? `knowledge::${id}` : "";
  const detached = useDetachStore((s) => detachKey !== "" && detachKey in s.detached);
  // 导入文件成功后自增，强制 KnowledgeFileViewer 重挂载以刷新文件列表
  const [fileRev, setFileRev] = useState(0);
  // 正在走的导入类型（file / folder），用于按钮加载态与防连点
  const [importing, setImporting] = useState<null | "file" | "folder">(null);

  const base = bases.find((b) => b.id === id);
  const name = base?.name || "未命名知识库";

  useEffect(() => { void load(); }, [load]);
  // 挂载时登记标签；库名加载完成后自动再同步一次（ensure 幂等）
  useEffect(() => { useKnowledgeTabs.getState().ensure(id, name); }, [id, name]);

  async function rename() {
    if (!base) return;
    const next = await promptOpen(`重命名知识库「${base.name || "未命名知识库"}」`, base.name);
    if (next === null) return;
    const trimmed = next.trim();
    if (!trimmed) {
      toast.err("知识库名称不能为空");
      return;
    }
    try {
      await sendCommand("knowledge.save", { base: { ...base, name: trimmed } });
      toast.ok(`已重命名为「${trimmed}」`);
      useKnowledgeTabs.getState().rename(base.id, trimmed);
      void load(true);
    } catch (e) {
      toast.err(`重命名失败：${errText(e)}`);
    }
  }

  async function importFrom(kind: "file" | "folder") {
    if (!base || importing) return;
    setImporting(kind);
    try {
      // 原生对话框停留时长由用户决定 → 10 分钟超时，避免选完才报 timeout
      const picked = await sendCommand(
        kind === "folder" ? "dialog.pick_folder" : "dialog.pick_file",
        { title: kind === "folder" ? "选择导入文件夹" : "选择导入文件" }, 600000);
      const path = typeof picked.path === "string" ? picked.path : "";
      if (!path) return; // 取消选择：不提示
      const r = await useKnowledgeStore.getState().importInto(id, path);
      toast.ok(`已导入 ${r.files} 个文件`);
      void load(true);
      setFileRev((n) => n + 1);
    } catch (e) {
      toast.err(`导入失败：${errText(e)}`);
    } finally {
      setImporting(null);
    }
  }

  if (!id) return null;

  // 主窗口 + 该知识库已脱离为子窗口：让位占位（不渲染 KnowledgeFileViewer，避免双实例双写）；
  // 「关闭子窗口」→ closeFloat 销毁浮窗，主窗收到 float.closed 后 detachStore 自动清理，本页恢复全量详情
  if (!isFloatWindow && detached) {
    return (
      <div className="kb-detail wf-page">
        <KnowledgeTabBar />
        <div className="kb-detail__body">
          <EmptyState
            className="wf-list__empty"
            title="知识库已在子窗口打开"
            description="在子窗口中编辑该知识库；关闭子窗口后可在此继续。"
            action={
              <Button size="sm" variant="secondary" onClick={() => closeFloat(detachKey)}>
                关闭子窗口
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  // load 完成且库不存在：空态 + 返回列表（子窗口内改为关闭子窗口）
  if (base === undefined && !loading) {
    return (
      <div className="kb-detail wf-page">
        <KnowledgeTabBar />
        <div className="kb-detail__body">
          <EmptyState
            className="wf-list__empty"
            icon={<XCircle size={20} />}
            title="知识库不存在"
            description="该知识库已被删除或 ID 无效。"
            action={
              isFloatWindow ? (
                <Button size="sm" variant="secondary" onClick={() => closeFloat(detachKey)}>
                  关闭
                </Button>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => navigate("/knowledge")}>
                  返回列表
                </Button>
              )
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="kb-detail wf-page">
      <KnowledgeTabBar />

      {base === undefined ? (
        <div className="kb-detail__body">
          <EmptyState
            className="wf-list__empty"
            icon={<Loader2 size={20} className="spin" />}
            title="正在加载知识库…"
          />
        </div>
      ) : (
        <div className="kb-detail__body">
          <KnowledgeFileViewer
            key={`${id}:${fileRev}`}
            baseId={id}
            canImport={base.local === true}
            onRefresh={() => { void load(true); setFileRev((n) => n + 1); }}
            onRename={() => void rename()}
            onImportFile={() => void importFrom("file")}
            onImportFolder={() => void importFrom("folder")}
          />
        </div>
      )}
    </div>
  );
}
