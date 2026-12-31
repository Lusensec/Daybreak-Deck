/**
 * 知识库 md WYSIWYG 编辑器（Milkdown Crepe 手动挂载，不用 @milkdown/react）。
 *
 * - 动态 import：仅 md「编辑(WYSIWYG)」模式才拉取 Crepe JS 与主题样式（独立 chunk，
 *   不拖累首包；「源码/分栏」模式零成本）。
 * - Typora 观感：关闭 Toolbar（浮动工具条）/ BlockEdit（块拖柄 + slash 命令菜单）/
 *   TopBar；Crepe 默认行为即「输入时语法符号隐藏、选中/悬停显示」。
 * - 序列化回调：listener.markdownUpdated（listener 插件默认 ~200ms 防抖）→
 *   onChange(md) 回写宿主 draft（dirty / 保存管线复用）。
 * - 本组件的 wrapper div 即滚动容器（Crepe 注入的 .milkdown 自身不滚动），
 *   宿主经 onContainer 注册 ref 做大纲跳转 / 滚动高亮。
 * - 大文件护栏：initialMd 超过 KB_MD_WYSIWYG_MAX 时不挂载编辑器，宿主自动降级分栏。
 */
import { useEffect, useRef } from "react";
import type { Crepe } from "@milkdown/crepe";

/** 大文件阈值（字符数）：超过则不挂载 WYSIWYG 编辑器，宿主自动降级为分栏模式 */
export const KB_MD_WYSIWYG_MAX = 500_000;

export interface KbMdEditorProps {
  /** 挂载时的 markdown（后续内容以编辑器为准；prop 变化不会重建编辑器，换文件由宿主 key 重建） */
  initialMd: string;
  /** 序列化后的 markdown 回写（markdownUpdated 防抖回调） */
  onChange: (md: string) => void;
  /** wrapper（滚动容器）挂载/卸载回调（宿主大纲跳转 / 高亮用） */
  onContainer?: (el: HTMLDivElement | null) => void;
  /** wrapper 滚动回调（宿主自行防抖做大纲当前节高亮） */
  onScroll?: () => void;
  /** wrapper 类名（宿主给 .wf-kbview__mdedit） */
  className?: string;
}

export function KbMdEditor({ initialMd, onChange, onContainer, onScroll, className }: KbMdEditorProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  // 回调 ref 化：挂载 effect 只跑一次，闭包里的回调始终取最新；
  // 初始值由 useRef 参数捕获，之后在 effect 里同步（不在 render 期写 ref）
  const onChangeRef = useRef(onChange);
  const onContainerRef = useRef(onContainer);
  const onScrollRef = useRef(onScroll);
  useEffect(() => {
    onChangeRef.current = onChange;
    onContainerRef.current = onContainer;
    onScrollRef.current = onScroll;
  });

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    if (initialMd.length > KB_MD_WYSIWYG_MAX) return; // 大文件护栏：不挂载编辑器
    let crepe: Crepe | null = null;
    let disposed = false;
    void (async () => {
      const [{ Crepe: CrepeCtor, CrepeFeature }] = await Promise.all([
        import("@milkdown/crepe"),
        // Crepe 的 JS 不自动加载主题样式，需随编辑器动态导入（vite 拆成独立 CSS chunk）
        import("@milkdown/crepe/theme/common/style.css"),
        import("@milkdown/crepe/theme/frame.css"),
      ]);
      if (disposed || !wrap.isConnected) return;
      crepe = new CrepeCtor({
        root: wrap,
        defaultValue: initialMd,
        features: {
          // 纯 Typora 观感：无浮动工具条、无块拖柄/slash 菜单、无顶部工具栏
          [CrepeFeature.Toolbar]: false,
          [CrepeFeature.BlockEdit]: false,
          [CrepeFeature.TopBar]: false,
        },
      });
      // listener 挂载：create 前调用进 pending、create 后即刻生效
      crepe.on((listener) => {
        listener.markdownUpdated((_ctx, md) => onChangeRef.current(md));
      });
      await crepe.create();
      if (disposed) await crepe.destroy();
    })();
    return () => {
      disposed = true;
      // 核心 Editor.destroy 会等待进行中的 create 再清理，create 挂起中调用也安全
      void crepe?.destroy();
    };
    // 挂载一次性 effect：initialMd 只取挂载时刻的值（随后 prop 会随宿主 draft 高频
    // 变化，若进依赖表会逐键重建编辑器）；换文件由宿主 key 重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div
      ref={(el) => {
        wrapRef.current = el;
        onContainerRef.current?.(el);
      }}
      className={className}
      onScroll={() => onScrollRef.current?.()}
    />
  );
}
