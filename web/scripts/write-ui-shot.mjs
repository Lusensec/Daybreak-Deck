/**
 * postbuild：生成 dist/_ui-shot.html —— 同源 UI 核对页（替代 %TEMP% 里的 file:// 临时 harness）。
 *
 * 设计：
 * - 由 vite build 之后执行，扫描 dist/assets/*.css 并以「相对路径」全部链接进来；
 *   页面由应用/沙箱自身的静态服务托管（GET /* 直接命中），与端口无关（48765~48770 均可），
 *   每次重新构建后自动跟随最新 chunk 名，无需手工维护。
 * - 区块切换 ?c=confirm|confirm-danger|prompt|about|toast|float|shell，主题切换 ?theme=dark；
 *   供 headless Chrome/CDP 截图核对浅/深色与 hover 态。
 * - 纯验证用途，不参与任何路由；打包分发中保留不影响功能（不想要可在安装前删掉该文件）。
 */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(webRoot, "dist");
if (!existsSync(dist)) {
  console.log("[ui-shot] 未找到 dist/，跳过（请先 vite build）");
  process.exit(0);
}

const assetsDir = join(dist, "assets");
const cssFiles = existsSync(assetsDir)
  ? readdirSync(assetsDir)
      .filter((f) => f.endsWith(".css"))
      .sort()
  : [];

const links = cssFiles.map((f) => `  <link rel="stylesheet" href="assets/${f}">`).join("\n");

const html = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>UI 核对页（_ui-shot）</title>
${links}
<style>
  body { margin: 0; background: var(--color-bg); font-family: var(--font-ui); }
  .shot-sec { display: none; }
  .shot-sec.active { display: block; }
</style>
</head>
<body>
  <section class="shot-sec" data-c="confirm">
    <div class="confirm-mask">
      <div class="confirm-dialog">
        <div class="confirm-dialog__head">
          <div class="confirm-dialog__icon">⚠</div>
          <div class="confirm-dialog__title">确认删除？</div>
          <button class="confirm-dialog__close" aria-label="关闭">✕</button>
        </div>
        <div class="confirm-dialog__body">删除后无法恢复，确定要继续吗？</div>
        <div class="confirm-dialog__actions">
          <button class="confirm-dialog__btn">取消</button>
          <button class="confirm-dialog__btn primary">确认</button>
        </div>
      </div>
    </div>
  </section>

  <section class="shot-sec" data-c="confirm-danger">
    <div class="confirm-mask">
      <div class="confirm-dialog is-danger">
        <div class="confirm-dialog__head">
          <div class="confirm-dialog__icon">⚠</div>
          <div class="confirm-dialog__title">放弃未保存的修改？</div>
          <button class="confirm-dialog__close" aria-label="关闭">✕</button>
        </div>
        <div class="confirm-dialog__body">当前画布有未保存的更改，离开前请处理。</div>
        <div class="confirm-dialog__actions">
          <button class="confirm-dialog__btn save">保存跳转</button>
          <button class="confirm-dialog__btn danger">放弃修改</button>
        </div>
      </div>
    </div>
  </section>

  <section class="shot-sec" data-c="prompt">
    <div class="prompt-mask">
      <div class="prompt-dialog" role="dialog" aria-modal="true">
        <div class="prompt-dialog__title">
          重命名菜单
          <button class="prompt-dialog__close" title="取消" aria-label="取消">✕</button>
        </div>
        <input class="prompt-dialog__input" value="示例菜单">
        <div class="prompt-dialog__row">
          <span class="prompt-dialog__hint">勿用空格与特殊字符；Enter 确定 / Esc 取消</span>
          <div class="prompt-dialog__btns">
            <button class="prompt-dialog__btn primary">确定</button>
            <button class="prompt-dialog__btn">取消</button>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section class="shot-sec" data-c="about">
    <div style="display:flex;justify-content:center;padding:24px">
      <div class="about-dialog" style="width:460px;max-height:540px">
        <h2 class="about-title">📝 版本更新记录</h2>
        <div class="about-block">
          <div class="about-version">版本 v3.1.23</div>
          <ul class="about-list">
            <li>示例更新条目：次级浮层通用规格令牌化</li>
            <li>示例更新条目二</li>
          </ul>
          <div class="about-sep"></div>
        </div>
        <div class="about-block">
          <div class="about-version">版本 v3.1.22</div>
          <ul class="about-list">
            <li>示例更新条目</li>
          </ul>
        </div>
      </div>
    </div>
  </section>

  <section class="shot-sec" data-c="toast">
    <div class="toast-host">
      <div class="toast toast--ok" role="status">
        <span class="toast__text">已保存到本地</span>
        <button class="toast__close" title="关闭">✕</button>
      </div>
      <div class="toast toast--err" role="status">
        <span class="toast__text">连接桥接失败</span>
        <button class="toast__close" title="关闭">✕</button>
      </div>
    </div>
  </section>

  <section class="shot-sec" data-c="float">
    <div class="float-window" style="top:32px;left:32px;width:400px;height:260px">
      <div class="float-window__head">
        <div class="float-window__dot" style="background:var(--color-accent)"></div>
        <div class="float-window__title">用户菜单（示例）</div>
        <button class="float-window__min" title="最小化">–</button>
        <button class="float-window__full" title="全屏">⛶</button>
        <button class="float-window__close" title="关闭">✕</button>
      </div>
      <div class="float-window__body">
        <div class="float-canvas"><div>菜单内容占位（工具网格）</div></div>
      </div>
    </div>
  </section>

  <section class="shot-sec" data-c="shell">
    <div class="float-shell">
      <div class="float-shell__head">
        <div class="float-window__dot" style="background:var(--color-accent)"></div>
        <div class="float-window__title">浏览器子窗口（示例）</div>
        <button class="float-window__close" title="关闭">✕</button>
      </div>
      <div class="float-shell__body float-shell__body--plain">
        <div class="float-shell__browser">
          <span class="float-shell__browser-hint">WebView2 占位区域（由原生 WebView2 覆盖）</span>
        </div>
      </div>
    </div>
  </section>

<script>
  const p = new URLSearchParams(location.search);
  const c = p.get("c");
  const sec = document.querySelector('.shot-sec[data-c="' + c + '"]');
  (sec || document.querySelector(".shot-sec")).classList.add("active");
  const t = p.get("theme");
  if (t) document.documentElement.setAttribute("data-theme", t);
</script>
</body>
</html>
`;

const out = join(dist, "_ui-shot.html");
writeFileSync(out, html);
console.log(`[ui-shot] 已生成 dist/_ui-shot.html（链接 ${cssFiles.length} 个 CSS，全部相对路径）`);
