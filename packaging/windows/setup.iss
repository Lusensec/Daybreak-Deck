; Daybreak Deck —— Windows 安装程序（Inno Setup 6.3+ / 7）
; 由 CI 构建：iscc packaging\windows\setup.iss
; 本地构建（可选）：先 pnpm build + PyInstaller --onedir 出 dist\DaybreakDeck\，再 ISCC 本文件。
;
; 设计要点：
;  - 新产品身份：使用全新的 AppId 与默认安装目录 %LOCALAPPDATA%\DaybreakDeck
;  - 不沿用旧品牌目录，不做旧数据迁移，全新安装
;  - 产物：Daybreak-Deck-<AppVersion>-win-setup.exe（per-user 安装，卸载项在 HKCU）

; 版本常量来自 _defines.inc（CI 构建前覆盖写入当前 tag；本地构建直接改该文件）。
; 不用 iscc /D: 传参——实测 runner 上 /D: 参数未生效（脚本 #define 又覆盖命令行的双重怪癖）。
#include "_defines.inc"
; v2.1.1：产物改为 onedir（dist\DaybreakDeck\ 目录 + _internal\）——去掉每次启动的运行时
; 自解压（onefile 每次双击都要解 394 文件/63MB 到 %TEMP%，实测占启动耗时 3s）
#define DistDir    "..\..\dist\DaybreakDeck"

[Setup]
AppId={{34D47D38-67E6-459B-8907-E1176F896578}}
AppName=Daybreak Deck
AppVersion={#AppVerNum}
AppVerName=Daybreak Deck {#AppVersion}
AppPublisher=Lusensec
DefaultDirName={localappdata}\DaybreakDeck
DefaultGroupName=Daybreak Deck
OutputDir=out
OutputBaseFilename=Daybreak-Deck-{#AppVersion}-win-setup
SetupIconFile=..\daybreak-deck.ico
UninstallDisplayIcon={app}\DaybreakDeck.exe
UninstallDisplayName=Daybreak Deck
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
; 新产品使用全新 AppId 与安装目录，无需清理旧品牌文件。

[Icons]
Name: "{group}\Daybreak Deck"; Filename: "{app}\DaybreakDeck.exe"
; 开始菜单卸载项由 Inno 自动生成（[Setup] UninstallDisplayName/UninstallDisplayIcon）
Name: "{autodesktop}\Daybreak Deck"; Filename: "{app}\DaybreakDeck.exe"; Tasks: desktopicon

[Run]
; v2.3.14：去掉 skipifsilent —— 应用内更新走 /VERYSILENT 静默安装，装完必须自动拉起新版本；
; 交互安装时该行仍作为「现在运行」复选框（postinstall）。
Filename: "{app}\DaybreakDeck.exe"; Description: "现在运行 Daybreak Deck"; Flags: nowait postinstall

[UninstallDelete]
; 有意不自动清理 config/ 与 daybreak.log（用户数据：菜单/工具配置）——卸载后保留在安装目录，可手动删除

[Messages]
; 中文化覆盖（官方 .isl 已翻译全部标准串；此处仅覆盖应用名相关标题——键必须为 Inno 标准消息 ID）
SetupAppTitle=Daybreak Deck {#AppVersion} 安装向导
UninstallAppTitle=Daybreak Deck 卸载向导
