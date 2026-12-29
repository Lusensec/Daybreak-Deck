"""临时测试环境启动器：把 bridge 服务端口钉到 5xxxx（默认 55555），共享现有 data/ 与 config/。

用法：python scripts/dev_port_run.py [port]
停止：Ctrl+C / 结束该进程。不影响 48765 起自动分配的正式实例。
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import main as bridge_main  # noqa: E402

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 55555
if not (50000 <= PORT <= 59999):
    raise SystemExit(f"端口需在 50000-59999 区间：{PORT}")

# 钉死端口：find_free_port 返回固定值（被 main()/run_windowed 调用均生效）
bridge_main.find_free_port = lambda *a, **k: PORT

if __name__ == "__main__":
    bridge_main.main()
