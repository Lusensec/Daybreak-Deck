# Daybreak Deck (破晓工作台)

> A Windows desktop workbench where menus, navigation, tools, and workflows are all organized your way.

Daybreak Deck brings local tools, web entries, scripts, workflows, and AI agents onto one surface. Menus and navigation are fully driven by `config.json`, so you can reorganize everything without touching code—or manage tools and reorder them directly inside the app.

[中文](README.md)

[![Version](https://img.shields.io/badge/version-v3.1.14-orange)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-blue)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Python](https://img.shields.io/badge/Python-3.10+-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Frontend](https://img.shields.io/badge/Frontend-React%20%2B%20Vite-61DAFB?logo=react&logoColor=black)](web/)
[![License](https://img.shields.io/badge/license-MIT-green)](https://github.com/Lusensec/Daybreak-Deck/blob/main/LICENSE)

## Features

- **Three-level menus**: menu → navigation → tool, all defined in `config.json`. Edit the file or restart to reorganize—no code changes required.
- **Tool entries**: local executables, scripts, folders, URLs, and an embedded WebView2 browser. Add, remove, and reorder tools directly in the app.
- **Workflow canvas**: arrange tool and AI nodes on an infinite canvas, then chain multiple tools into repeatable flows.
- **AI agents**: per-node model configuration with support for multiple OpenAI-compatible providers, extendable through MCP and Skills.
- **Skill community**: browse SkillHub rankings, search, install, and update community skills in one click.
- **Global hotkeys**: bind shortcuts to launch frequently used tools.
- **System tray**: stay resident in the tray, with quick open and exit from the context menu.
- **Local-first**: menus, logs, and runtime data stay on your machine; AI requests go directly to the provider configured for each node.

## Installation

Download from [GitHub Releases](https://github.com/Lusensec/Daybreak-Deck/releases) or [Gitee Releases](https://gitee.com/lusensec/Daybreak-Deck/releases):

| Artifact | Description |
| --- | --- |
| `Daybreak-Deck-<version>-win-setup.exe` | Installer. Installs to `%LOCALAPPDATA%\DaybreakToolbox` by default; no admin rights required. |
| `Daybreak-Deck-<version>-win-x64.zip` | Portable build. Extract and run `DaybreakDeck.exe`. |

The install directory is shared with previous versions. Upgrades automatically remove the old `DaybreakToolbox.exe` and shortcuts while preserving your existing `config/`.

## Run from Source

### Option 1: One command (recommended)

```bash
pip install -r requirements.txt
python run_bridge.py
```

Starts the service on `127.0.0.1:8765` and opens the native window. On first launch, a default `config/` is created next to the executable or script.

### Option 2: Development mode (hot reload)

```bash
pip install -r requirements.txt

# Terminal 1: backend
python -m bridge.main

# Terminal 2: frontend (Vite, default 5173)
cd web
pnpm install
pnpm dev
```

### Web-only mode

```bash
python run_bridge.py --service
```

Opens `http://127.0.0.1:8765/` by default. You can copy the URL to other devices on your LAN (no authentication by default).

## Project Layout

| Path | Purpose |
| --- | --- |
| `bridge/` | Python backend: bridge, menus/config, workflows, AI, updates, Skill community |
| `web/` | React + Vite frontend; `pnpm build` outputs to `web/dist/` |
| `packaging/` | Packaging and installer configuration (PyInstaller / Inno Setup / macOS / Linux) |
| `config/` | Menu config `config.json` and update repo `update.json` (generated at runtime; do not commit local config) |
| `tests/` | pytest suite |
| `run_bridge.py` | Entry point |

## Packaging

See [`packaging/README.md`](packaging/README.md).

- Windows: PyInstaller `--onedir` plus Inno Setup; the executable is `DaybreakDeck.exe`.
- macOS / Linux: run `packaging/build_mac.sh` or `packaging/build_linux.sh` on the target OS. PyInstaller cannot cross-compile.
- Installers exclude runtime-generated `data/`, `config/`, and logs; these are recreated on first launch.

## Known Limitations

- Windows 10/11 is the officially released platform; macOS and Linux require building locally.
- The native window depends on the WebView2 Runtime. If it is missing, the app falls back to service mode with your default browser.
- Builds are not code-signed, so Windows SmartScreen may warn about an unknown publisher.
- `config/` may contain sensitive files such as `llm.json`, `ssh_hosts.json`, and `bridge_secrets.json`. Never commit or share them.

## License

[MIT](LICENSE)
