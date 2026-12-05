# 打包说明

## 各平台构建

| 平台 | 方式 | 产物 |
| --- | --- | --- |
| Windows | Release 附件 `Daybreak-Deck-<版本>-win-setup.exe` / `-win-x64.zip`；或本地按下方步骤重新构建 | `DaybreakDeck.exe`（onedir） |
| macOS | `bash packaging/build_mac.sh`（arm64 / x86_64 均可，需本机 Mac） | `DaybreakDeck.app` |
| Linux | `bash packaging/build_linux.sh`（需 Linux 本机） | `DaybreakDeck` 可执行文件 |

PyInstaller **不能交叉编译**：macOS 包必须在 macOS 上构建、Linux 包必须在 Linux 上构建。

## Windows 本地重新构建

```bat
cd web && pnpm install --frozen-lockfile && pnpm build && cd ..

python -m PyInstaller --name DaybreakDeck --clean --noconfirm ^
    --onedir --noconsole ^
    --exclude-module keyring ^
    --collect-all pythonnet --collect-all clr_loader --hidden-import clr ^
    --icon packaging\daybreak_logo.ico ^
    --manifest packaging\windows\app.manifest.xml ^
    --add-data "web/dist;dist" --add-data "config;config" ^
    --add-data "<site-packages>\webview\lib\Microsoft.Web.WebView2.Core.dll;." ^
    --add-data "<site-packages>\webview\lib\Microsoft.Web.WebView2.WinForms.dll;." ^
    --add-data "<site-packages>\webview\lib\WebBrowserInterop.x64.dll;." ^
    --add-data "<site-packages>\webview\lib\runtimes\win-x64\native\WebView2Loader.dll;." ^
    --add-data "<site-packages>\webview\lib\runtimes\win-x64;win-x64" ^
    run_bridge.py
```

产物：`dist\DaybreakDeck\DaybreakDeck.exe`，动态文件在 `_internal\`。

- `config` 请使用**干净种子目录**（仅 `config.json`、`update.json`），不要直接打包本地 `config/`，避免把 `bridge_secrets.json`、`llm.json`、`ssh_hosts.json` 等本机配置带进发行包。
- `<site-packages>` 用 `python -c "import webview,os;print(os.path.dirname(webview.__file__))"` 获取。
- 缺少 WebView2 interop DLL 时窗口不可用，程序会自动降级为「服务 + 默认浏览器」。

## Windows 安装程序

```bat
"C:\Users\<用户>\AppData\Local\Programs\Inno Setup 6\ISCC.exe" packaging\windows\setup.iss
```

- 版本号写 `packaging\windows\_defines.inc`；产物在 `packaging\windows\out\Daybreak-Deck-<版本>-win-setup.exe`。
- 安装目录沿用 `%LOCALAPPDATA%\DaybreakToolbox`，AppId 保持不变，保证旧版本可原地升级。
- 安装包排除 `data\`、`config\` 与日志；升级时自动清理旧版 `DaybreakToolbox.exe` 和旧快捷方式。

## 运行行为（打包版）

- 首次启动在 **exe 同目录** 生成 `config/`（菜单配置 / 更新仓库配置）与 `daybreak.log`（诊断日志）。
- 升级覆盖不会丢失 `config/`（已存在文件不覆盖）。
- 默认弹出原生窗口；关闭窗口即退出进程。
- 服务模式（`--service`）：无常驻窗口，自动打开浏览器访问 `http://127.0.0.1:8765/`（端口被占用时自动 +1）。
- Windows 托盘右键「退出破晓工作台」结束进程。
