"""桥接服务启动脚本（固定端口 48766，供手动/分离方式拉起）。

用法：python scripts\\start_bridge_48766.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import bridge.main as m  # noqa: E402

m.find_free_port = lambda: 48766
m.main()
