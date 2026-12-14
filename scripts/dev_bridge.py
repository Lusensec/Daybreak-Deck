"""开发态后端启动脚本：显式绑定 48766 端口，与生产（DaybreakDeck.exe，探测 48765 起）隔离。

用法（项目根目录）：
    D:\\Tools\\Python310\\python.exe scripts\\dev_bridge.py

- 不弹窗口、不起托盘（避免与生产重复），仅启动 BridgeBus + ThreadingHTTPServer；
- 前端 dev（pnpm dev，5173）通过 web/.env.development 的 VITE_BRIDGE_URL
  指向 48766（与本脚本端口一致）。
"""
import logging
import sys
import threading
from pathlib import Path

# 脚本在 scripts/ 下，项目根需手动入 sys.path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import main as m  # noqa: E402

DEV_PORT = 48766

logging.basicConfig(level=logging.INFO, format="%(name)s: %(message)s")
m._current_port = DEV_PORT
m.start_bridge(DEV_PORT, host=m._init_service_host())
print(f"[dev] bridge ready on port {DEV_PORT}", flush=True)
threading.Event().wait()
