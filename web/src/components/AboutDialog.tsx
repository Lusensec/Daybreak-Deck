import { useEffect, useState } from "react";
import { sendCommand } from "../services/ws";
import "./AboutDialog.css";

interface VersionEntry {
  version: string;
  lines: string[];
}

/**
 * 版本号自然序比较（v2.3.9 < v2.3.21）。
 * 直接按字符串比较会把 v2.3.9 排到 v2.3.21 前面，导致更新记录顶部长期停在旧版本。
 */
function compareVersion(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(/[.\-+]/);
  const pb = b.replace(/^v/i, "").split(/[.\-+]/);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const sa = pa[i] ?? "";
    const sb = pb[i] ?? "";
    const na = Number(sa);
    const nb = Number(sb);
    if (sa !== "" && sb !== "" && !Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na - nb;
    } else {
      const c = sa.localeCompare(sb);
      if (c !== 0) return c;
    }
  }
  return 0;
}

/**
 * 版本更新记录（1:1 复刻 app.py update_record_show 弹窗）。
 * mount 时拉 update.record（fun.get_update_record_content 的 dict），
 * 按版本倒序（后端已 reverse）渲染。
 */
export function AboutDialog() {
  const [versions, setVersions] = useState<VersionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  useEffect(() => {
    let alive = true;
    sendCommand("update.record", {})
      .then((r: Record<string, unknown>) => {
        if (!alive) return;
        const dict = (r.versions ?? {}) as Record<string, string>;
        const list = Object.entries(dict)
          .map(([version, body]) => ({
            version,
            lines: String(body).split("\n").map((l) => l.trim()).filter(Boolean),
          }))
          .sort((a, b) => compareVersion(b.version, a.version)); // 自然序倒序（新版本在前）
        setVersions(list);
      })
      .catch((e: unknown) => alive && setErr(String(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []);

  return (
    <div className="about-dialog">
      <h2 className="about-title">Daybreak Deck · 版本更新记录</h2>
      {loading && <div className="about-msg">加载中…</div>}
      {err && <div className="about-msg err">获取更新记录失败：{err}</div>}
      {!loading && !err && versions.length === 0 && (
        <div className="about-msg">暂无更新记录</div>
      )}
      {versions.map((v, i) => (
        <div key={v.version} className="about-block">
          <div className="about-version">版本 {v.version}</div>
          <ul className="about-list">
            {v.lines.map((line, j) => (
              <li key={j}>{line}</li>
            ))}
          </ul>
          {i < versions.length - 1 && <div className="about-sep" />}
        </div>
      ))}
    </div>
  );
}
