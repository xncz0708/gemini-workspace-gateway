# Gemini Workspace Gateway

**[English](./README.md) · [简体中文](./README.zh-CN.md)**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933.svg)](https://nodejs.org)

**A lightweight, single-door MCP gateway for Google Gemini Web on WSL2 + Windows — combining native Antigravity-style local coding tools, a built-in extensible Windows desktop GUI bridge, and async delegation to the official Antigravity CLI (`agy`).**

> **Upstream attribution:** Built on top of [`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space) (MIT), integrating batch tools from [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) (MIT). Also compatible with any external stdio/HTTP/SSE MCP backend.

---

## Key Capabilities

In addition to upstream **Gemini Workspace**'s core features (5 native `agy` tools, 5 `agy-fast` batch tools, 45s smart hold, multi-subagent session isolation, Code Mode VM, local Skills injection, OAuth 2.1 + `/web/` audit UI, and stdio mode), this gateway adds:

1. **Multi-Backend MCP Aggregation (`src/mcp-backends.ts`)**
   - Aggregates any number of external MCP servers (`stdio` / `http` / `sse`) behind the same OAuth-protected `/mcp` endpoint with strict **allowlist (`expose`) + blocklist (`deny`)** controls and per-tool labels (`toolLabels`).
   - Automatically scrubs proxy variables, forwards configured backend env vars across WSL2 -> Windows (`WSLENV`), recycles idle backends (`idleRecycleMs`, default 60 min), and compresses oversized PNG screenshots unless the backend already outputs JPEG.

2. **Built-in Lightweight & Extensible Windows Desktop Bridge (`bridge/desktop_mcp.py`)**
   - **Minimal footprint**: depends only on `mcp`, `mss`, `Pillow`, `pyautogui`, and `pywin32` (no FastAPI/Uvicorn web stack).
   - **Direct in-memory JPEG capture**: captures via `mss` and encodes compressed JPEG (`<= 1280px`, Q=75) directly in RAM while preserving exact physical coordinates (zero PNG round-trip or secondary Python spawn).
   - **14 core desktop tools + 8 optional lazy-loaded system tools**: core screenshot/mouse/keyboard/window/clipboard tools enabled by default; optional maximize/minimize, system telemetry, desktop notification, Windows settings, WMI brightness, and SAPI5 TTS stay commented out (zero overhead until enabled).
   - **Plugin hot-discovery (`bridge/plugins/`)**: drop any `*.py` file exposing `register(mcp)` into `bridge/plugins/` (or point `GEMINI_WORKSPACE_BRIDGE_PLUGINS` / `--plugins-dir` to a private folder) and whitelist the tool name in `mcp_backends.json` to add new tools at any time without editing core code.

3. **Async Official Antigravity CLI Delegation (`src/agy-dispatch.ts`) & Side-Door Guard (`src/agy-invocation-guard.ts`)**
   - `dispatch_to_agy` + `check_agy_task`: background read-only delegation with server-side long-polling (`wait_s` up to 45s), SWR quota fuse (`<= 5%`), parallel `.docx` -> plain-text pre-conversion via `pandoc` (up to 3 concurrent), and automatic prompt spilling (>6,000 chars) + cleanup.
   - Side-door guard blocks direct `agy` / `agy.exe` calls inside `run_command` while allowing paths containing `"agy"`.

4. **Production Reliability & Low Footprint (`src/`, `deploy/`, `scripts/`)**
   - **Zombie PTY auto-reaping**: non-daemon background `run_command` tasks with no output for 15 minutes (`GEMINI_WORKSPACE_TASK_IDLE_MS`) are automatically terminated and cleaned up.
   - **Bounded disk & logs**: auto-prunes `agy-home/brain/*` directories older than 7 days, checkpoints SQLite WAL (`TRUNCATE`) every 30 min and on shutdown, and suppresses routine `/healthz` access log noise.
   - **WSL2 fast runtime & watchdog**: `scripts/sync-runtime.sh` mirrors compiled artefacts onto WSL native ext4 (~19s -> ~0.25s startup); `deploy/stack-guard/` provides a lightweight 60s Python watchdog (stdlib `urllib`, zero `curl` spawn, single Tailscale check) + systemd timer.

---

## Architecture Overview

```mermaid
flowchart LR
  Web["Gemini Web / Gemini Task\n(HTTPS OAuth 2.1)"] --> Funnel["Tailscale Funnel / HTTPS Tunnel"]
  Funnel --> GW["Gemini Workspace Gateway\n(WSL2 ext4 runtime :7676)"]

  subgraph LegA["Leg A · Native Gateway Tools (15)"]
    Core["5 Core agy Tools\n+ 5 agy-fast Batch Tools\n+ 3 Code Mode Tools"]
    Dispatch["dispatch_to_agy / check_agy_task\n(Async Job + Long-Poll + Quota Fuse)"]
    Guard["Side-Door Guard\n(Blocks raw agy in run_command)"]
  end

  subgraph LegB["Leg B · Extensible MCP Backends"]
    Bridge["Built-in bridge/desktop_mcp.py\n(14 Core + 8 Optional + plugins/)"]
    Extra["Optional Extra MCP Servers\n(stdio / http / sse)"]
  end

  GW --> Core
  GW --> Guard
  GW --> Dispatch -- "WSL2 Interop\n(proxy-stripped)" --> AgyCLI["Official agy CLI\n(Read-Only)"]
  GW -- "WSL2 -> Windows stdio\n(allowlist + direct JPEG)" --> Bridge
  GW -. "enabled: false = 0 RAM" .-> Extra
```

See [`docs/architecture.md`](./docs/architecture.md) and [`docs/setup-wsl-windows.md`](./docs/setup-wsl-windows.md) for full details.

---

## Quick Start (WSL2 + Windows)

### 1. Build & Test the Gateway (WSL2)

```bash
git clone https://github.com/xncz0708/gemini-workspace-gateway.git
cd gemini-workspace-gateway
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

### 2. Set Up the Built-in Lightweight Desktop Bridge (Windows)

```powershell
cd C:\path\to\gemini-workspace-gateway\bridge
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
```

### 3. Configure & Sync to Native WSL ext4

```bash
./bin/gemini-workspace.js init --public-url https://your-machine.your-tailnet.ts.net:8443
cp config/mcp_backends.example.json ~/.gemini-workspace/mcp_backends.json
cp .env.example ~/.gemini-workspace/gateway.env
# Edit ~/.gemini-workspace/mcp_backends.json and ~/.gemini-workspace/gateway.env for your machine paths

node scripts/check-accounting.mjs ~/.gemini-workspace/mcp_backends.json --check-paths
bash scripts/sync-runtime.sh
```

Install `deploy/gemini-workspace.service.example` (and optionally `deploy/stack-guard/`) under `/etc/systemd/system/`, then register `https://your-machine.your-tailnet.ts.net:8443/mcp` in **Gemini Web -> Customize -> Connectors -> + Custom**.

---

## License & Acknowledgments

- Licensed under the **[MIT License](./LICENSE)**.
- Core server & OAuth/MCP foundation: [`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space) (MIT)
- Batch tool implementations (`src/agy-fast/`): [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) (MIT)
