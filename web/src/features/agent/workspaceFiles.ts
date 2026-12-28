import { useCallback, useEffect, useRef, useState } from "react";
import { BridgeCommandError, sendCommand } from "../../services/ws";

/** 工作区文件列表与预览能力共享模块：AgentSidebar（右侧边栏）与 AgentIdeWorkspace（IDE 文件树/预览）共用 */

/** 可直接预览的文本类扩展名（其余文件交给系统打开） */
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "json", "csv", "yaml", "yml", "log", "js", "ts", "tsx", "jsx",
  "py", "css", "html", "htm", "xml", "sh", "cmd", "ini", "toml",
]);

/** 应用内可预览的图片扩展名（后端 workspace.image 白名单同源；svg 有脚本注入面，走文本通道不放行） */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function isTextFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.has(ext);
}

/** Markdown 文件：预览支持「渲染 / 源文」双视图切换 */
export function isMarkdownFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "md" || ext === "markdown";
}

/** HTML 文件：预览支持「渲染 / 源码」双视图切换（渲染走沙箱 iframe） */
export function isHtmlFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "html" || ext === "htm";
}

export function isImageFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
}

/** workspace.list 返回的单个条目（后端按「目录优先 + 路径」排序） */
export interface WorkspaceEntry {
  path: string;
  type: "dir" | "file";
  size: number;
}

export interface TreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
  children: TreeNode[];
}

export function buildTree(entries: WorkspaceEntry[]): TreeNode[] {
  const nodeMap = new Map<string, TreeNode>();
  const root: TreeNode[] = [];

  for (const entry of entries) {
    nodeMap.set(entry.path, {
      name: entry.path.split("/").pop() || entry.path,
      path: entry.path,
      type: entry.type,
      size: entry.size,
      children: [],
    });
  }

  for (const entry of entries) {
    const node = nodeMap.get(entry.path)!;
    const lastSlash = entry.path.lastIndexOf("/");
    const parentPath = lastSlash === -1 ? "" : entry.path.slice(0, lastSlash);
    if (parentPath === "") {
      root.push(node);
    } else {
      const parent = nodeMap.get(parentPath);
      if (parent && parent.type === "dir") {
        parent.children.push(node);
      } else {
        root.push(node);
      }
    }
  }

  const sortRec = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, "en");
    });
    for (const n of nodes) sortRec(n.children);
  };
  sortRec(root);
  return root;
}

export interface WorkspaceFilesResult {
  /** 工作区绝对路径（workspace.list 返回的 path；失败/未加载时为空） */
  rootAbs: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
  loading: boolean;
  error: string;
  /** 目录尚未创建（Agent 尚未运行过）：正常空态，不弹错误 */
  missing: boolean;
  /** 手动刷新（也可用于外部文件变更后重新拉取） */
  reload: () => void;
}

/**
 * 工作区文件列表加载 hook：256ms 防抖 + 序号防竞态 + 缺失/错误态。
 * @param enabled 为 false 时不发请求（侧边栏处于浏览器页签时避免无谓拉取）；IDE 文件树始终启用
 */
export function useWorkspaceFiles(agentId: string, workspace: string, enabled = true): WorkspaceFilesResult {
  // 相对路径由后端按项目根解析；为空时使用 Agent 默认工作区
  const root = workspace.trim() || `data/workspaces/agents/${agentId}`;
  const [rootAbs, setRootAbs] = useState("");
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  // 首次挂载先展示加载态：避免闪一下「目录为空」
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [missing, setMissing] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    setMissing(false);
    try {
      const r = await sendCommand("workspace.list", { path: root });
      if (seq !== seqRef.current) return;
      setRootAbs(String(r.path ?? "") || root);
      const list = Array.isArray(r.entries) ? r.entries : [];
      const nextEntries = list
        .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
        .map((item) => ({
          path: String(item.path ?? ""),
          type: item.type === "dir" ? "dir" as const : "file" as const,
          size: Number(item.size) || 0,
        }))
        .filter((item) => item.path);
      setEntries(nextEntries);
      setTruncated(r.truncated === true);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setEntries([]);
      setTruncated(false);
      // 根路径未知时不再保留上一次的绝对路径，避免打开错误目录
      setRootAbs("");
      const code = e instanceof BridgeCommandError ? e.code : "";
      // WORKSPACE_INVALID 且提示不存在：视为「目录尚未创建」的空状态
      if (code === "WORKSPACE_INVALID" && errText(e).includes("不存在")) {
        setMissing(true);
      } else {
        setError(errText(e));
      }
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [root]);

  useEffect(() => {
    if (!enabled) return;
    // 配置栏编辑工作区会连续触发，做短防抖避免每个按键都发一次 list
    const timer = window.setTimeout(() => { void load(); }, 250);
    return () => window.clearTimeout(timer);
  }, [enabled, load, reloadTick]);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  return { rootAbs, entries, truncated, loading, error, missing, reload };
}
