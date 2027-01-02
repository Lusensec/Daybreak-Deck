import { useState, type FormEvent } from "react";
import { Lock } from "lucide-react";
import { lanLogin } from "../services/ws";

/** 从地址栏取口令（主机设置页复制的「地址+口令」链接会带 ?lan_code=...）；仅预填，不自动提交 */
function initialCode(): string {
  try {
    return new URLSearchParams(window.location.search).get("lan_code") ?? "";
  } catch {
    return "";
  }
}

/**
 * 局域网访问口令登录页（仅非回环来源渲染）。
 *
 * network_share 开启后，局域网设备的 /api/token 不再直接下发 token，
 * 必须先在这里输入「局域网访问口令」换取 token（口令由主机设置页生成/展示）。
 * 回环来源（桌面壳 / 本机浏览器）不渲染此页，保持「打开即用」的零摩擦路径。
 */
export function LanLogin({ onSuccess }: { onSuccess: () => void }) {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    const ok = await lanLogin(code);
    setBusy(false);
    if (ok) {
      onSuccess();
      return;
    }
    setError("口令不正确，请向主机持有者确认");
  }

  return (
    <div
      style={{
        position: "fixed", inset: 0, display: "flex", alignItems: "center",
        justifyContent: "center", padding: 24, background: "var(--bg, #0f1117)",
        color: "var(--text, #fff)", font: "14px/1.5 var(--font-ui, system-ui, sans-serif)",
      }}
    >
      <form
        onSubmit={submit}
        style={{
          width: "100%", maxWidth: 380, display: "flex", flexDirection: "column", gap: 12,
          padding: 24, borderRadius: 12, background: "var(--panel, var(--bg, #161a22))",
          border: "1px solid var(--border, rgba(255,255,255,0.12))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 16, fontWeight: 600 }}>
          <Lock size={16} />
          需要局域网访问口令
        </div>
        <div style={{ fontSize: 12, opacity: 0.72 }}>
          本机已开启「允许局域网设备访问」。请在主机的工作台设置 → 网络共享中查看口令，然后输入以下口令进入。
        </div>
        <input
          type="password"
          value={code}
          autoFocus
          autoComplete="off"
          placeholder="局域网访问口令"
          disabled={busy}
          onChange={(e) => setCode(e.target.value)}
          style={{
            padding: "9px 12px", borderRadius: 8, fontSize: 14,
            border: "1px solid var(--border, rgba(255,255,255,0.18))",
            background: "var(--input-bg, rgba(255,255,255,0.06))", color: "var(--text, #fff)",
            outline: "none",
          }}
        />
        {error ? (
          <div style={{ fontSize: 12, color: "var(--danger, #ff6b6b)" }}>{error}</div>
        ) : null}
        <button
          type="submit"
          disabled={busy || !code.trim()}
          style={{
            padding: "9px 12px", borderRadius: 8, border: "none", fontSize: 14,
            background: "var(--accent, #4da3ff)", color: "#fff",
            cursor: busy || !code.trim() ? "default" : "pointer", opacity: busy ? 0.6 : 1,
          }}
        >
          {busy ? "验证中…" : "进入工作台"}
        </button>
      </form>
    </div>
  );
}
