# Debug: Lumen.exe 0xc0000374 堆损坏崩溃（Agent 操作国外站点时出现）

- 会话 ID：`lumen-heap-crash`
- 目标：`D:\DaybreakDeck\Lumen.exe`（v3.2.14 冻结打包，PyInstaller + pythonnet/WinForms + WebView2）
- 症状：Agent 驱动内置浏览器访问国外站点（chatgpt.com 直连超时场景）时，整个应用**有几率**直接崩溃退出
- 证据（已采集）：
  - Windows 事件日志（Application）：
    - `12/23 02:43:48` APPCRASH Lumen.exe，异常 **0xc0000374**（STATUS_HEAP_CORRUPTION），故障模块 `ntdll`，偏移 0x112fc5，PCH 标签 c991
    - `12/23 02:48:41` 同特征第二次崩溃（两次偏移完全相同 → 同一崩溃点）
  - `D:\DaybreakDeck\daybreak.log`：两次崩溃前**无任何 Python 异常记录**（02:44:31 初始化浏览器 tab 后日志静默至崩溃）
  - 每次启动都有：`SetWindowSubclass 返回 0（err=0），改走 GWLP_WNDPROC 兜底` → 主窗口 WndProc 被 ctypes C 回调替换
  - 每次启动：`'WebView2' object has no attribute 'Controller'` / `'CoreWebView2' object has no attribute 'AddScriptToExecuteOnDocumentCreated'`（被 try/except 吞掉，非崩溃源）
  - WER Temp 转储已被清理；ReportArchive 的 Report.wer 无附加转储
  - **H5 已排除**：近 1 天无 msedgewebview2 子进程的 APPCRASH 记录（WER 里另有 `NonCritical_msedgewebview2se` 为常规遥测，非崩溃）
- 关键推断：0xc0000374 是 CLR/ntdll 层**堆损坏**类异常，Python 侧 catch 不到 → 必须「托管异常钩子日志 + WER 本地转储」双轨取证
- 已就绪取证设施：
  - WER 本地全量转储（HKCU，DumpType=2）→ 下次崩溃自动落 `D:\DaybreakDeck\crashdumps\`
  - 仓库内插桩（未打包）：`_install_managed_exception_hooks`（[main.py L3574](file:///d:/Tools/Python_Program/Daybreak-Deck/bridge/main.py#L3574-L3608)）+ `DAYBREAK_NO_WNDHOOK` 开关（[L3611](file:///d:/Tools/Python_Program/Daybreak-Deck/bridge/main.py#L3611-L3613)）+ CDP 心跳（[browser_automation.py `_cdp_beat`](file:///d:/Tools/Python_Program/Daybreak-Deck/bridge/browser_automation.py#L44-L56)）
- `progress_status: in_progress`（插桩完成，待打包/复现取证）

## 假设（可证伪）

| # | 假设 | 预测/证据点 | 状态 |
|---|---|---|---|
| H1 | 主窗口 GWLP_WNDPROC ctypes 钩子写坏堆（罕见消息/竞态），GC 在后续分配时检测到损坏并 0xc0000374 FailFast | 崩溃前数分钟日志无 Python 异常、钩子安装后 4 分钟内崩溃；WER 转储的故障线程若为 UI 线程 + 栈含 DefWindowProc/钩子帧 → 坐实 | 待证 |
| H2 | UI 线程（WinForms/WebView2）上抛出未捕获的 .NET 异常（pythonnet 跨线程 COM 对象使用、BeginInvoke 队列里的 Python 回调异常），默认策略即终止进程；WER 记录的 0xc0000374 实为 CLR 对堆校验失败的 abort | 注册 `Application.ThreadException` + `AppDomain.UnhandledException` 后，崩溃前 daybreak.log 出现托管栈 | 待证 |
| H3 | 多线程并发操作 WebView2 COM 对象（CDP `call_cdp` / `NewWindowRequested` 回调与 UI 线程竞态、tab 销毁后仍持引用）导致 COM 双重释放 | 转储中故障线程栈含 CoreWebView2/combase 帧；复现时最近一次 CDP 调用时间与崩溃时间接近 | 待证 |
| H4 | 崩溃与「Agent 操作浏览器」仅相关于时间而非因果（任何高负载 UI 场景都崩），代理/PAC 路径不参与 | 不做 Agent 浏览器操作、仅长时间挂机是否也崩（对照实验） | 待证 |
| H5 | WebView2 渲染子进程（msedgewebview2.exe）崩溃被宿主误传导 | 若 WER 中另有 msedgewebview2 的 APPCRASH 且时间戳吻合 → 本假设成立 | 待证 |

## 插桩计划（第一轮，全部为取证性改动，不改业务逻辑）

1. **托管异常钩子**（`bridge/main.py` `run_windowed`）：注册 `Application.ThreadException` + `AppDomain.UnhandledException`，把完整堆栈写 `daybreak.log`（复用既有日志通道，不新增日志文件）→ 验证 H2，顺带收集 H1/H3 的线程信息。
2. **WER 本地转储**（HKCU，无需管理员）：`Lumen.exe` 崩溃时自动写 `D:\DaybreakDeck\crashdumps\` 迷你转储 → 供 cdb 分析故障线程栈（验证 H1/H3/H5）。
3. **诊断开关**（env，默认关闭）：`DAYBREAK_NO_WNDHOOK=1` 跳过 WNDPROC 钩子并打日志 → H1 的对照实验开关（A/B 复现）。
4. **CDP 心跳日志**（rate-limit）：浏览器 tab 每次 CDP 调用打一行 `tab/method`（`daybreak.log`），崩溃后看"最后一笔 CDP"与崩溃时间的距离 → H3。

## 复现路径（用户操作）

1. 重新打包（或临时用仓库源码跑 `python -m bridge.main`）安装含插桩的版本；
2. 通用设置→请求代理保持 socks5 127.0.0.1:7897；
3. 全局 Agent 让它 `browser_open https://chatgpt.com`（代理不通/超时场景），保持页面 5–10 分钟；
4. 崩溃后收集：`daybreak.log` + `D:\DaybreakDeck\crashdumps\` 下的 `.dmp` + `Get-WinEvent` 最新 APPCRASH。

## 结论（Evidence Gate）

| 假设 | 结论 | 证据 |
|---|---|---|
| H1 | INCONCLUSIVE | 待 A/B（钩子开/关）+ 转储栈 |
| H2 | INCONCLUSIVE | 待钩子日志 |
| H3 | INCONCLUSIVE | 待 CDP 心跳 + 转储栈 |
| H4 | INCONCLUSIVE | 待挂机对照 |
| H5 | REJECTED | 近 1 天无 msedgewebview2 子进程 APPCRASH（WER 记录比对），崩溃全部发生在 Lumen.exe 主进程 |
