/**
 * Agent 会话热缓存（模块级内存，跨组件挂载存活）。
 *
 * 参考 sessionSnapshot.ts 的独立模块模式：key 为 `${agentId}::${sessionId}`，
 * 存当前已加载的历史消息窗口（默认最近 10 条，可含用户已向上加载的更多历史）
 * 与 total / fetched / title，供再次进入 Agent 时秒显（stale-while-revalidate）。
 *
 * 约定：
 * - 仅存空闲态的历史窗口：写入方已过滤 streaming 占位消息，运行中的对话由
 *   liveRun 快照续接，不落本缓存。
 * - 主窗口与浮窗是各自独立的 JS 实例（独立内存），本缓存不跨窗口共享；
 *   跨窗传递仍走 float.create → 后端暂存 → float.handoff 一条链。
 * - LRU 上限 AGENT_SESSION_CACHE_MAX 个条目，超出时淘汰最久未访问（ts 最早）的条目。
 */

export interface AgentSessionCacheEntry {
  agent_id: string;
  /** 缓存对应会话（"main" 或历史命名会话 id） */
  session_id: string;
  messages: Record<string, unknown>[];
  total: number;
  fetched: number;
  title: string;
  /** 最近访问/写入时间（ms），用于 LRU 淘汰 */
  ts: number;
}

export const AGENT_SESSION_CACHE_MAX = 16;

const cache = new Map<string, AgentSessionCacheEntry>();

function cacheKey(agentId: string, sessionId: string): string {
  return `${agentId}::${sessionId}`;
}

/** 读取缓存：命中时刷新 ts（LRU），未命中返回 null */
export function getAgentSessionCache(
  agentId: string,
  sessionId: string,
): AgentSessionCacheEntry | null {
  const entry = cache.get(cacheKey(agentId, sessionId));
  if (!entry) return null;
  entry.ts = Date.now();
  return entry;
}

/** 写入/覆盖缓存并刷新 ts；条目数超过上限时淘汰 ts 最早的条目 */
export function setAgentSessionCache(entry: Omit<AgentSessionCacheEntry, "ts">): void {
  const key = cacheKey(entry.agent_id, entry.session_id);
  cache.delete(key);
  cache.set(key, { ...entry, ts: Date.now() });
  while (cache.size > AGENT_SESSION_CACHE_MAX) {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, v] of cache) {
      if (v.ts < oldestTs) {
        oldestTs = v.ts;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    cache.delete(oldestKey);
  }
}

/** 清除缓存：不给 sessionId 时清该 Agent 的全部会话缓存 */
export function clearAgentSessionCache(agentId: string, sessionId?: string): void {
  if (sessionId !== undefined) {
    cache.delete(cacheKey(agentId, sessionId));
    return;
  }
  for (const key of [...cache.keys()]) {
    if (cache.get(key)?.agent_id === agentId) cache.delete(key);
  }
}

/** 仅更新已存在条目的标题与 ts（会话重命名同步）；条目不存在时不新建 */
export function setAgentSessionCacheTitle(
  agentId: string,
  sessionId: string,
  title: string,
): void {
  const entry = cache.get(cacheKey(agentId, sessionId));
  if (!entry) return;
  entry.title = title;
  entry.ts = Date.now();
}
