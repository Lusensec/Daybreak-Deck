import { useEffect, useState } from "react";
import { Package } from "lucide-react";
import { apiUrl } from "../services/ws";

/**
 * 工具卡左上角图标（14px）。
 * - 已设置自定义图标（config 里 图标 = 文件名）→ 走桥接服务 /api/tool-icon/<文件名>
 * - 未设置 / 加载失败 → 默认 lucide Package 箱子图标
 */
export function ToolIcon({ name }: { name?: string }) {
  const [failed, setFailed] = useState(false);

  // 图标被替换/移除（文件名变化）时重置失败态，避免一直停留在兜底图标
  useEffect(() => {
    setFailed(false);
  }, [name]);

  if (!name || failed) return <Package size={14} />;
  return (
    <img
      className="tool-btn__icon"
      src={apiUrl(`/api/tool-icon/${encodeURIComponent(name)}`)}
      width={14}
      height={14}
      alt=""
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}
