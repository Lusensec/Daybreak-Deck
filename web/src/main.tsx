import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import "./theme/tokens.css";
import "./index.css";
import "./ui/ui.css";
import App from "./App.tsx";
import { ThemeProvider } from "./theme/ThemeProvider";
import { ErrorBoundary } from "./components/ErrorBoundary";

/** 全屏兜底：整棵应用因渲染错误（含懒加载 chunk 失败）被卸载时，展示可重进的入口，避免白屏 */
function GlobalErrorFallback() {
  return (
    <div style={{
      position: "fixed", inset: 0, display: "flex", flexDirection: "column",
      alignItems: "center", justifyContent: "center", gap: 10,
      background: "var(--bg, #0f1117)", color: "var(--text, #fff)",
      font: "14px/1.5 var(--font-ui, system-ui, sans-serif)", padding: 24, textAlign: "center",
    }}>
      <div style={{ fontSize: 18, fontWeight: 600 }}>页面出错了</div>
      <div style={{ opacity: 0.7 }}>界面渲染遇到问题，重新加载通常可恢复。</div>
      <button
        onClick={() => window.location.reload()}
        style={{
          marginTop: 8, padding: "8px 18px", border: "none", borderRadius: 8,
          background: "var(--accent, #4da3ff)", color: "#fff", cursor: "pointer", fontSize: 14,
        }}
      >
        重新加载
      </button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  // 全局错误兜底：接住任意子树（含懒加载 chunk 加载失败）的未捕获渲染错误 → 展示兜底页而非白屏
  <ErrorBoundary
    fallback={() => <GlobalErrorFallback />}
    onCatch={(e) => console.error("[daybreak] 未捕获渲染错误:", e)}
  >
    <StrictMode>
      <ThemeProvider>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </ThemeProvider>
    </StrictMode>
  </ErrorBoundary>,
);
