/**
 * Daybreak Deck —— 前端桥接客户端（v2.1.4：HTTP + SSE，替换原 WebSocket）
 *
 * 为什么改：
 *  - 后端已把 FastAPI/uvicorn/WebSocket 换掉（省 ~13MB 与一段启动开销），
 *    通信退化成「一条 POST /api/rpc + 一条 GET /api/events(SSE)」；
 *  - 对外导出签名保持不变（connectBridge / sendCommand / subscribeEvent / fetchBridgeToken /
 *    disconnectBridge / useConnStore），所有调用点无需改动。
 *
 * 信封与 bridge/server.py 对齐（仍是旧 WS 那套，故事件订阅与错误码逻辑照旧）：
 *   请求 {"v":1,"id","type","payload"} → 响应 {"v":1,"id","type":"ack|err","payload"}
 *   事件 {"v":1,"type","payload"}      → SSE 的 data: 行
 */
import { create } from "zustand";

export type WsStatus = "disconnected" | "connecting" | "online" | "reconnecting";

/** 桥接命令错误：保留后端错误码，供调用方区分冲突、参数错误等场景。 */
export class BridgeCommandError extends Error {
  code: string;
  payload: Record<string, unknown>;

  constructor(code: string, message: string, payload: Record<string, unknown> = {}) {
    super(message || code);
    this.name = "BridgeCommandError";
    this.code = code;
    this.payload = payload;
  }
}

interface ConnState {
  status: WsStatus;
  lastError: string | null;
  /** 服务端广播事件的订阅表（event -> handlers） */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  _subs: Map<string, Set<EventHandler>>;
  setStatus: (s: WsStatus, err?: string | null) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type EventHandler = (payload: any) => void;

export const useConnStore = create<ConnState>(() => ({
  status: "disconnected",
  lastError: null,
  _subs: new Map(),
  setStatus: (status, lastError = null) => useConnStore.setState({ status, lastError }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function subscribeEvent(type: string, handler: EventHandler): () => void {
  const s = useConnStore.getState();
  let set = s._subs.get(type);
  if (!set) {
    set = new Set();
    s._subs.set(type, set);
  }
  set.add(handler);
  return () => {
    const cur = useConnStore.getState()._subs.get(type);
    cur?.delete(handler);
  };
}

/** 桥接基址：生产（webview 同源托管）用相对路径；dev（vite 5173）指向本地桥接端口 */
const BRIDGE_ORIGIN = import.meta.env.DEV
  ? ((import.meta.env.VITE_BRIDGE_URL as string | undefined) ?? "http://127.0.0.1:48765")
  : "";

let _token = "";
let _es: EventSource | null = null;
let _closed = true;              // 未连接
let _reconnectDelay = 1000;
let _reconnectTimer: ReturnType<typeof setTimeout> | null = null;

/** 读 token：生产由 /api/token 注入；dev 用 VITE_BRIDGE_TOKEN 或手动输入 */
function getDevToken(): string {
  try {
    const fromEnv = import.meta.env.VITE_BRIDGE_TOKEN as string | undefined;
    if (fromEnv) return fromEnv;
    return localStorage.getItem("daybreak.token") ?? "";
  } catch {
    return "";
  }
}

interface BridgeOpts {
  host?: string;
  port?: number;
  token?: string;
}

export function apiUrl(path: string): string {
  return `${BRIDGE_ORIGIN}${path}`;
}

/**
 * v3.1.28 安全源兜底 ID 生成（v4 UUID）：
 *  `crypto.randomUUID` 仅在**安全上下文**（https / 127.0.0.1 / localhost）可用；
 *  局域网经 `http://<IP>:port` 访问属**非安全源**，浏览器会把 `crypto.randomUUID` 抹掉，
 *  导致 sendCommand 抛 "crypto.randomUUID is not a function"（首页 ping 不走它故正常，
 *  但首条 RPC 请求 id 生成即炸）。
 *  优先用 randomUUID；不可用时退 crypto.getRandomValues 拼 v4；再退时间戳+随机数。
 */
export function genId(): string {
  const c = (globalThis.crypto || {}) as Crypto;
  if (typeof c.randomUUID === "function") return c.randomUUID();
  if (typeof c.getRandomValues === "function") {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant 10
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  // 最后兜底：时间戳 + 随机数（非 v4 形态，仅保证唯一性，供请求 id 用）
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 当前桥接 token（供 <img> 等无法携带请求头的资源 URL 使用） */
export function bridgeToken(): string {
  return _token;
}

// ---------------------------------------------------------------------------
// 局域网访问（network_share 开启、经 http://<局域网IP>:端口 访问时）
// 非回环来源的 /api/token 不再下发 token，须先 POST /api/lan/login 用口令换。
// ---------------------------------------------------------------------------

/** 桥接要求重新登录（token 失效/口令被重置）时派发，登录页监听后重新弹出 */
export const AUTH_REQUIRED_EVENT = "daybreak:auth-required";

/** 当前页面是否回环来源（桌面壳 / 本机浏览器 / dev vite）——决定是否需要局域网口令登录 */
export function isLoopbackHost(): boolean {
  const h = window.location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

/** 本地是否已存过 token（局域网登录成功后写入） */
export function hasStoredToken(): boolean {
  try {
    return !!(localStorage.getItem("daybreak.token") ?? "");
  } catch {
    return false;
  }
}

/** 局域网设备用访问口令换 token：成功写盘并返回 true */
export async function lanLogin(code: string): Promise<boolean> {
  try {
    const r = await fetch(apiUrl("/api/lan/login"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: String(code ?? "").trim() }),
    });
    if (!r.ok) return false;
    const j = (await r.json()) as { token?: string };
    if (typeof j.token === "string" && j.token) {
      _token = j.token;
      try { localStorage.setItem("daybreak.token", j.token); } catch { /* 隐私模式忽略 */ }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** 清掉本地 token 并通知登录页（仅非回环来源；本机 token 失效交给「重试连接」） */
function requestLanReauth(): void {
  if (isLoopbackHost()) return;
  _token = "";
  try { localStorage.removeItem("daybreak.token"); } catch { /* 隐私模式忽略 */ }
  window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
}

/** RPC 返回鉴权错误时：局域网来源直接回登录页（避免后续请求一直 401） */
function handleAuthError(code: string): void {
  if (code === "TOKEN_INVALID" || code === "LAN_LOGIN_REQUIRED") requestLanReauth();
}

/** 是否已连上（SSE 处于 OPEN 且拿到过 token） */
function isOnline(): boolean {
  return !!_es && _es.readyState === EventSource.OPEN;
}

const WAIT_CONNECT_MS = 15000;

/**
 * 等待桥接上线（status → online 且 SSE OPEN）。
 * 已就绪立即 resolve；否则订阅状态变化，直到上线或超时。
 * 保留此语义：面板挂载时桥接可能尚未就绪（旧版 WS 时序竞态的经验）。
 */
function waitForOnline(timeoutMs: number = WAIT_CONNECT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    if (isOnline()) { resolve(); return; }
    let done = false;
    let unsub: (() => void) | undefined;
    const finish = (ok: boolean, msg?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub?.();
      if (ok) resolve(); else reject(new Error(msg ?? "bridge not connected"));
    };
    const timer = setTimeout(() => finish(false, "bridge not connected"), timeoutMs);
    unsub = useConnStore.subscribe((state, prev) => {
      if (state.status === "online" && prev.status !== "online") {
        setTimeout(() => finish(isOnline()), 0);
      }
    });
    if (useConnStore.getState().status === "online") {
      setTimeout(() => finish(isOnline()), 0);
    }
  });
}

/**
 * 发送命令并等待 ack/err（Promise 封装）。桥接未就绪时先等待上线再发送。
 * timeoutMs：每次请求的超时（默认 15s；长命令由调用方传更大值）。
 * 注意：window.move 这类高频命令每帧一次请求 —— fetch 走同源 keep-alive 连接复用，
 * 且调用方已有「至多一笔在途」背压，不会打爆连接池。
 */
export async function sendCommand(
  type: string,
  payload: Record<string, unknown> = {},
  timeoutMs: number = 15000,
): Promise<Record<string, unknown>> {
  await waitForOnline();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
  try {
    const resp = await fetch(apiUrl("/api/rpc"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Token": _token },
      body: JSON.stringify({ v: 1, id: genId(), type, payload }),
      signal: ctrl.signal,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const msg = (await resp.json()) as { type?: string; payload?: any };
    if (msg.type === "ack") return (msg.payload ?? {}) as Record<string, unknown>;
    const errPayload = (msg?.payload && typeof msg.payload === "object")
      ? msg.payload as Record<string, unknown>
      : {};
    const code = String(errPayload.code || "");
    const detail = errPayload.message || code || msg.type || `HTTP ${resp.status}`;
    throw new BridgeCommandError(code || "BRIDGE_ERROR", String(detail), errPayload);
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error(`cmd ${type} timeout`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 高频命令快路径（浮窗拖动等）：不等 SSE online，直接用已缓存 token 发 /api/rpc；
 * token 缺失时即时取一次 /api/token。避免窗口刚打开、桥接尚未 online 时拖动被
 * waitForOnline 挂起（表现为「按住拖不动，上线后突然跳一下」）。
 */
export async function sendCommandFast(
  type: string,
  payload: Record<string, unknown> = {},
  timeoutMs: number = 5000,
): Promise<Record<string, unknown>> {
  let token = _token;
  if (!token) {
    try { token = localStorage.getItem("daybreak.token") ?? ""; } catch { /* 隐私模式忽略 */ }
  }
  if (!token) {
    token = await fetchBridgeToken();
    if (token) _token = token;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
  try {
    const resp = await fetch(apiUrl("/api/rpc"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Token": token },
      body: JSON.stringify({ v: 1, id: genId(), type, payload }),
      signal: ctrl.signal,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const msg = (await resp.json()) as { type?: string; payload?: any };
    if (msg.type === "ack") return (msg.payload ?? {}) as Record<string, unknown>;
    const errPayload = (msg?.payload && typeof msg.payload === "object")
      ? msg.payload as Record<string, unknown>
      : {};
    const code = String(errPayload.code || "");
    const detail = errPayload.message || code || msg.type || `HTTP ${resp.status}`;
    handleAuthError(code);
    throw new BridgeCommandError(code || "BRIDGE_ERROR", String(detail), errPayload);
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error(`cmd ${type} timeout`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Agent 附件：上传到本地桥接后返回的文件信息（path 为本地绝对路径） */
export interface AgentUploadFile {
  id: string;
  name: string;
  path: string;
  size: number;
  mime: string;
}

/** 上传 Agent 附件：body 为原始文件，文件名放在 query 上 */
export async function uploadAgentFile(file: File): Promise<AgentUploadFile> {
  await waitForOnline();
  const resp = await fetch(
    apiUrl(`/api/agent/upload?name=${encodeURIComponent(file.name)}`),
    {
      method: "POST",
      headers: {
        "X-Bridge-Token": _token,
        "Content-Type": file.type || "application/octet-stream",
      },
      body: file,
    },
  );
  let body: Record<string, unknown> = {};
  try {
    const parsed = (await resp.json()) as unknown;
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    /* 非 JSON 响应：按 HTTP 状态兜底 */
  }
  const rawFile = (body.file && typeof body.file === "object")
    ? body.file as Record<string, unknown>
    : null;
  if (!resp.ok || body.ok === false || !rawFile) {
    const err = (body.error && typeof body.error === "object")
      ? body.error as Record<string, unknown>
      : {};
    const code = String(err.code || body.code || `HTTP ${resp.status}`);
    const detail = String(
      err.message || body.message
      || (typeof body.detail === "string" ? body.detail : "")
      || `上传失败：HTTP ${resp.status}`,
    );
    throw new BridgeCommandError(code, detail, err);
  }
  return {
    id: String(rawFile.id ?? ""),
    name: String(rawFile.name ?? file.name),
    path: String(rawFile.path ?? ""),
    size: Number(rawFile.size ?? file.size),
    mime: String(rawFile.mime ?? file.type),
  };
}

/** 建立事件流（SSE 自带断线重连；这里只负责首次握手与状态同步） */
function openEvents(): void {
  closeEvents();
  const url = `${apiUrl("/api/events")}?token=${encodeURIComponent(_token)}`;
  const es = new EventSource(url);
  _es = es;

  es.onopen = () => {
    _reconnectDelay = 1000;
    useConnStore.setState({ status: "online", lastError: null });
  };

  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data as string) as { type?: string; payload?: unknown };
      if (msg.type) {
        const handlers = useConnStore.getState()._subs.get(msg.type);
        handlers?.forEach((h) => {
          try { h(msg.payload ?? {}); } catch { /* handler 异常不影响其它 */ }
        });
      }
    } catch {
      /* ignore malformed */
    }
  };

  es.onerror = () => {
    // EventSource 会自行重连；这里只把状态打回 reconnecting（UI 角标提示）
    if (_closed) return;
    useConnStore.setState({ status: "reconnecting" });
    // 浏览器在 4xx/网络彻底不可用时会停止自动重连 → 用退避定时器兜底重启
    if (es.readyState === EventSource.CLOSED) {
      closeEvents();
      if (_reconnectTimer) clearTimeout(_reconnectTimer);
      _reconnectTimer = setTimeout(() => {
        if (_closed) return;
        _reconnectDelay = Math.min(_reconnectDelay * 2, 30000);
        void connectBridge({ token: _token });
      }, _reconnectDelay);
    }
  };
}

function closeEvents(): void {
  if (_es) {
    _es.onopen = null;
    _es.onmessage = null;
    _es.onerror = null;
    _es.close();
    _es = null;
  }
}

export async function connectBridge(opts: BridgeOpts = {}): Promise<void> {
  const token = opts.token ?? getDevToken();
  _closed = false;
  useConnStore.setState({ status: "connecting" });

  if (!token) {
    useConnStore.setState({ status: "disconnected", lastError: "no token" });
    return;
  }
  _token = token;

  try {
    if (isLoopbackHost()) {
      const r = await fetch(apiUrl("/api/ping"), { cache: "no-store" });
      if (!r.ok) throw new Error(`ping ${r.status}`);
    } else {
      // 局域网：/api/ping 不鉴权，验不出 token 是否有效；改用 RPC ping 验证（401 → 回登录页）
      const resp = await fetch(apiUrl("/api/rpc"), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": token },
        body: JSON.stringify({ v: 1, id: genId(), type: "ping", payload: {} }),
      });
      if (resp.status === 401) { requestLanReauth(); return; }
      if (!resp.ok) throw new Error(`ping ${resp.status}`);
    }
  } catch (e) {
    useConnStore.setState({ status: "disconnected", lastError: `桥接服务不可达：${String(e)}` });
    return;
  }

  openEvents();
  if (token) localStorage.setItem("daybreak.token", token);
}

/**
 * 生产（webview 同源）/ dev：取 token。失败返回空串，由调用方决定提示。
 */
export async function fetchBridgeToken(): Promise<string> {
  try {
    const r = await fetch(apiUrl("/api/token"), { cache: "no-store" });
    if (!r.ok) return "";
    const j = (await r.json()) as { token?: string };
    return typeof j.token === "string" ? j.token : "";
  } catch {
    return "";
  }
}

export function disconnectBridge(): void {
  _closed = true;
  if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
  closeEvents();
  useConnStore.setState({ status: "disconnected" });
}
