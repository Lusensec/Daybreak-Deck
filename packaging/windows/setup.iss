; 破晓工作台（Daybreak Deck）—— Windows 安装程序（Inno Setup 6.3+ / 7）
; 由 CI 构建：iscc packaging\windows\setup.iss
; 本地构建（可选）：先 pnpm build + PyInstaller --onedir 出 dist\DaybreakDeck\，再 ISCC 本文件。
;
; 设计要点：
;  - 沿用旧版 AppId 与默认安装目录 %LOCALAPPDATA%\DaybreakToolbox，保证 3.1.4 及更早版本可原地升级、配置不丢
;  - 升级时清理旧版 DaybreakToolbox.exe、旧开始菜单目录与旧桌面快捷方式
;  - 产物：Daybreak-Deck-<AppVersion>-win-setup.exe（per-user 安装，卸载项在 HKCU）

; 版本常量来自 _defines.inc（CI 构建前覆盖写入当前 tag；本地构建直接改该文件）。
; 不用 iscc /D: 传参——实测 runner 上 /D: 参数未生效（脚本 #define 又覆盖命令行的双重怪癖）。
#include "_defines.inc"
; v2.1.1：产物改为 onedir（dist\DaybreakDeck\ 目录 + _internal\）——去掉每次启动的运行时
; 自解压（onefile 每次双击都要解 394 文件/63MB 到 %TEMP%，实测占启动耗时 3s）
#define DistDir    "..\..\dist\DaybreakDeck"

[Setup]
AppId={{9C7D5E2A-4B1F-4C6E-8A3D-B2E7F05A1C48}}
AppName=破晓工作台
AppVersion={#AppVerNum}
AppVerName=破晓工作台 {#AppVersion}
AppPublisher=Lusensec
DefaultDirName={localappdata}\DaybreakToolbox
DefaultGroupName=破晓工作台
OutputDir=out
OutputBaseFilename=Daybreak-Deck-{#AppVersion}-win-setup
SetupIconFile=..\daybreak_logo.ico
UninstallDisplayIcon={app}\DaybreakDeck.exe
UninstallDisplayName=破晓工作台
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
VersionInfoVersion={#AppVerNum}
VersionInfoProductName=Daybreak Deck

[Languages]
; v2.0.17：简体中文界面（安装向导 + 卸载对话框；官方翻译文件，Inno 6.5+，已入库 languages/）
; 单一语言 → 无语言选择页；卸载器由本 .iss 生成故同步中文化
Name: "chinesesimplified"; MessagesFile: "languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "快捷方式:"

[Files]
; v2.2.3：排除运行时生成的 WebView2 用户缓存（data\）与日志——本地真机验证后这些目录会
; 长大到数十 MB，打进安装包既增大体积又把验证机的浏览器状态带给所有用户（首次启动自动重建）。
; v3.0.2：排除 config\ —— 升级安装绝不覆盖用户的菜单/工具配置；首次运行由 run_bridge.py
; 从 _internal\config 种子复制（已存在则跳过）。
Source: "{#DistDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "data\*,config\*,daybreak.log,daybreak.log.*"

[InstallDelete]
; 3.1.5 品牌升级：清理旧版可执行文件、旧开始菜单目录与旧桌面快捷方式。
; AppId 与安装目录保持不变，用户 config/ 与 data/ 不受影响。
Type: files; Name: "{app}\DaybreakToolbox.exe"
Type: files; Name: "{autodesktop}\Daybreak Toolbox.lnk"
Type: filesandordirs; Name: "{autoprograms}\Daybreak Toolbox"

[Icons]
Name: "{group}\破晓工作台"; Filename: "{app}\DaybreakDeck.exe"
; 开始菜单卸载项由 Inno 自动生成（[Setup] UninstallDisplayName/UninstallDisplayIcon）
Name: "{autodesktop}\破晓工作台"; Filename: "{app}\DaybreakDeck.exe"; Tasks: desktopicon

[Run]
; v2.3.14：去掉 skipifsilent —— 应用内更新走 /VERYSILENT 静默安装，装完必须自动拉起新版本；
; 交互安装时该行仍作为「现在运行」复选框（postinstall）。
Filename: "{app}\DaybreakDeck.exe"; Description: "现在运行 破晓工作台"; Flags: nowait postinstall

[UninstallDelete]
; 有意不自动清理 config/ 与 daybreak.log（用户数据：菜单/工具配置）——卸载后保留在安装目录，可手动删除

[Messages]
; 中文化覆盖（官方 .isl 已翻译全部标准串；此处仅覆盖应用名相关标题——键必须为 Inno 标准消息 ID）
SetupAppTitle=破晓工作台 {#AppVersion} 安装向导
UninstallAppTitle=破晓工作台 卸载向导
