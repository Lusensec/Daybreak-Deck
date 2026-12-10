import { useEffect, useState } from "react";
import { Brain, Loader2, Save, Sparkles } from "lucide-react";
import { sendCommand } from "../../services/ws";
import { useToast } from "../../components/toast";
import { PromptOptimizeDialog } from "../../components/PromptOptimizeDialog";
import "./MemoryManager.css";

interface AgentRef { id: string; name: string; }
type Scope = "global" | "agent";

/** 记忆编辑器：全局共享 + 单 Agent 专属，工作台设置「Agent 记忆」页签 */
export function MemoryManagerModal({ embedded }: { embedded?: boolean }) {
  const toast = useToast();
  const [agents, setAgents] = useState<AgentRef[]>([]);
  const [agentId, setAgentId] = useState("");
  // 已保存文本（作为"未修改"判断基准）与编辑草稿
  const [globalSaved, setGlobalSaved] = useState("");
  const [agentSaved, setAgentSaved] = useState("");
  const [globalDraft, setGlobalDraft] = useState("");
  const [agentDraft, setAgentDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<Scope | "">("");
  const [optimize, setOptimize] = useState<{ scope: Scope; original: string } | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    (async () => {
      try {
        const r = await sendCommand("agent.list", {});
        const list: AgentRef[] = Array.isArray(r.agents)
          ? (r.agents as Array<Record<string, unknown>>).map((a) => ({
            id: String(a.id ?? ""), name: String(a.name ?? a.id ?? ""),
          })).filter((a) => a.id)
          : [];
        if (!alive) return;
        setAgents(list);
        if (list.length > 0) setAgentId((cur) => cur || list[0].id);
        const g = await sendCommand("memory.get", { agent_id: "" });
        if (alive) { setGlobalSaved(String(g.global ?? "")); setGlobalDraft(String(g.global ?? "")); }
      } catch (e) {
        if (alive) toast.err(`读取 Agent 记忆失败：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [toast]);

  // 切换 Agent：同步其专属记忆
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        if (!agentId) { setAgentSaved(""); setAgentDraft(""); return; }
        const r = await sendCommand("memory.get", { agent_id: agentId });
        if (!alive) return;
        setAgentSaved(String(r.agent ?? ""));
        setAgentDraft(String(r.agent ?? ""));
      } catch { /* 单 Agent 读取失败不阻塞编辑 */ }
    })();
    return () => { alive = false; };
  }, [agentId]);

  async function save(scope: Scope) {
    if (saving) return;
    const text = scope === "global" ? globalDraft : agentDraft;
    if (text.length > 16000) { toast.err(`记忆过长（上限 16000 字符，当前 ${text.length}）`); return; }
    if (scope === "agent" && !agentId) { toast.err("请先选择要保存记忆的 Agent"); return; }
    setSaving(scope);
    try {
      await sendCommand("memory.save", {
        scope,
        agent_id: scope === "agent" ? agentId : "",
        text,
      });
      if (scope === "global") setGlobalSaved(text); else setAgentSaved(text);
      toast.ok(scope === "global" ? "已保存全局共享记忆" : "已保存该 Agent 专属记忆");
    } catch (e) {
      toast.err(`保存记忆失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving("");
    }
  }

  const selectedAgent = agents.find((a) => a.id === agentId);
  const globalDirty = globalDraft !== globalSaved;
  const agentDirty = agentDraft !== agentSaved;

  const body = (
    <div className={`mem-mgr${embedded ? " is-embedded" : ""}`}>
      <div className="mem-mgr__title"><Brain size={15} /> Agent 记忆</div>
      <div className="mem-mgr__hint">
        记忆会注入到 Agent 的系统提示词中（每级最多 8000 字符，超出截断）。
        全局记忆注入所有 Agent；专属记忆只注入所选 Agent。Agent 也可通过「保存记忆」工具自行沉淀。
      </div>

      {loading ? (
        <div className="mem-mgr__state"><Loader2 size={13} className="spin" /> 正在读取…</div>
      ) : (
        <>
          <section className="mem-mgr__sec">
            <div className="mem-mgr__sec-head">
              <span>全局共享记忆</span>
              <div className="mem-mgr__actions">
                <button type="button" className="mem-mgr__btn" disabled={saving !== "" || !globalDraft.trim()}
                  onClick={() => setOptimize({ scope: "global", original: globalDraft })}>
                  <Sparkles size={12} /> AI 整理
                </button>
                <button type="button" className="mem-mgr__btn is-primary" disabled={saving !== "" || !globalDirty}
                  onClick={() => void save("global")}>
                  {saving === "global" ? <Loader2 size={12} className="spin" /> : <Save size={12} />} 保存
                </button>
              </div>
            </div>
            <textarea
              className="mem-mgr__text"
              rows={7}
              value={globalDraft}
              spellCheck={false}
              placeholder="例如：所有 Agent 默认使用中文回答；涉及金额一律保留两位小数。"
              onChange={(e) => setGlobalDraft(e.target.value)}
            />
            <div className="mem-mgr__count">{globalDraft.length} / 16000</div>
          </section>

          <section className="mem-mgr__sec">
            <div className="mem-mgr__sec-head">
              <span>单 Agent 专属记忆</span>
              <select
                className="mem-mgr__select"
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
                disabled={agents.length === 0}
              >
                {agents.length === 0 ? <option value="">（暂无 Agent）</option> : null}
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name || a.id}</option>
                ))}
              </select>
              <div className="mem-mgr__actions">
                <button type="button" className="mem-mgr__btn" disabled={saving !== "" || !agentDraft.trim()}
                  onClick={() => setOptimize({ scope: "agent", original: agentDraft })}>
                  <Sparkles size={12} /> AI 整理
                </button>
                <button type="button" className="mem-mgr__btn is-primary"
                  disabled={saving !== "" || !agentDirty || !agentId}
                  onClick={() => void save("agent")}>
                  {saving === "agent" ? <Loader2 size={12} className="spin" /> : <Save size={12} />} 保存
                </button>
              </div>
            </div>
            <textarea
              className="mem-mgr__text"
              rows={7}
              value={agentDraft}
              spellCheck={false}
              disabled={!agentId}
              placeholder={agentId ? `只属于「${selectedAgent?.name || agentId}」的长期记忆` : "请先选择 Agent"}
              onChange={(e) => setAgentDraft(e.target.value)}
            />
            <div className="mem-mgr__count">{agentDraft.length} / 16000</div>
          </section>
        </>
      )}

      {optimize ? (
        <PromptOptimizeDialog
          kind={optimize.scope === "global" ? "memory_global" : "memory_agent"}
          title={optimize.scope === "global" ? "全局共享记忆" : "单 Agent 专属记忆"}
          original={optimize.original}
          onClose={() => setOptimize(null)}
          onApply={(text) => {
            if (optimize.scope === "global") setGlobalDraft(text);
            else setAgentDraft(text);
          }}
        />
      ) : null}
    </div>
  );

  return body;
}
