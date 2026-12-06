# Daybreak Deck (破晓工作台)

> A Windows desktop workbench where menus, navigation, tools, and workflows are all organized your way.

Daybreak Deck brings local tools, web entries, scripts, workflows, and AI agents onto one surface. Menus and navigation are fully driven by `config.json`, so you can reorganize everything without touching code—or manage tools and reorder them directly inside the app.

[中文](README.md)

[![Version](https://img.shields.io/badge/version-v3.1.20-orange)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-blue)](https://github.com/Lusensec/Daybreak-Deck/releases)
[![Python](https://img.shields.io/badge/Python-3.10+-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Frontend](https://img.shields.io/badge/Frontend-React%20%2B%20Vite-61DAFB?logo=react&logoColor=black)](web/)
[![License](https://img.shields.io/badge/license-MIT-green)](https://github.com/Lusensec/Daybreak-Deck/blob/main/LICENSE)

![Daybreak Deck home](docs/screenshots/home.png)

## Why Daybreak Deck

- **One surface for every entry point**: local executables, scripts, folders, web links, and embedded browser tabs live on menu-driven tool canvases.
- **Configuration is the UI**: menus, navigation, and tools come from `config.json`. Edit the file, restart, or manage them in-app—no code changes.
- **Tools work together**: a visual workflow canvas chains tools and AI nodes into repeatable flows with variables, conditions, loops, concurrency, and schedules.
- **AI that actually acts**: Agent nodes bind models, tools, MCP servers, skills, knowledge bases, and a workspace to operate your machine and browser.
- **Local-first**: menus, logs, and run data stay on your machine; AI requests go straight to the provider configured per node.

## Organize Your Workbench

![Tool canvas](docs/screenshots/tools.png)

- **Three-level menus**: menu → navigation → tool, with colors and visibility defined in configuration.
- **Five launch modes**: open directly, run as a command, open a folder, open a link, or download a link.
- **Tool cards**: remarks, icons, right-click rename/path/launch-mode editing, drag-to-reorder, and pinning to the home page.
- **Embedded browser**: link tools open in in-app WebView2 tabs with multiple tabs, an address bar, and detach-to-window support.
- **Search and detach**: search menus from the sidebar; drag menus or navigation bars out into floating windows.

## Visual Workflows

![Workflow canvas](docs/screenshots/workflow-editor.png)

- **Rich node set**: start/end, code execution (Python / Node), IF selector, loop, batch, variable aggregation, async tasks.
- **Tool and AI nodes**: tool, command, HTTP request, delay, AI chat, image / video / audio models, and a full browser automation set (open, wait, click, type, extract, run JS, screenshot).
- **Canvas interaction**: infinite canvas, zoom and pan, box selection, batch unlink/delete, minimap, grid snapping, and 1-second debounced auto-save.
- **Orchestration**: global and per-canvas variables (`${global.x}` / `${local.x}`), calling other workflows with input/output mapping, scheduled runs, and run logs.

## Per-node AI Agents

![Agent node configuration](docs/screenshots/workflow-agent.png)

- **Model flexibility**: any OpenAI-compatible provider, with per-node overrides for model, endpoint, key, temperature, and output limits.
- **Composable capabilities**: enable local file I/O, command execution, browser automation, plugins, MCP servers, skills, and knowledge bases per node.
- **Skill community**: browse SkillHub rankings, search, install, and update community skills in one click.
- **Sub-agents**: register sub-agents globally and expose them to a parent agent as tools, with depth, cycle, and timeout guards.
- **Observability**: per-node run logs and durations, expandable in place and locatable on disk; failures surface full details in a toast.

## Global Variables and Reuse

- **Global variables** shared across workflows (endpoints, tokens, common parameters) with name and type validation.
- **Local variables** owned by each workflow; loop, batch, and other sub-canvases inherit them from the parent.
- **Variable picker** inserts global, local, or upstream node variables into parameters, conditions, and input mappings.

## Workbench Settings

![Workbench settings](docs/screenshots/settings.png)

Menus, navigation, tools, AI models, hotkeys, updates, and general options are managed in one place, with light / dark / system themes and minimize-to-tray support.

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
