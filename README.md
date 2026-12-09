# Gemini Workspace Gateway

**[English](./README.md) · [简体中文](./README.zh-CN.md)**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933.svg)](https://nodejs.org)

**A single-door MCP gateway for Google Gemini Web on WSL2 + Windows — combining native Antigravity-style local coding tools, Windows desktop GUI control, and async delegation to the official Antigravity CLI (`agy`).**

> **Upstream attribution:** Built on top of [`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space) (MIT), integrating batch tools from [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) (MIT), and designed to aggregate [`nandhakumar-murugan/gemini-antigravity-bridge`](https://github.com/nandhakumar-murugan/gemini-antigravity-bridge) (Apache-2.0) over WSL2-to-Windows stdio interop.

---

## What This Gateway Adds

In addition to upstream **Gemini Workspace**'s core features (5 native `agy` tools, 5 `agy-fast` batch tools, 45s smart hold, multi-subagent session isolation, Code Mode VM, local Skills injection, OAuth 2.1 + `/web/` audit UI, and stdio mode), this gateway adds a complete **WSL2 + Windows desktop + Antigravity CLI** workflow behind one MCP endpoint:

1. **Multi-Backend MCP Aggregation (`src/mcp-backends.ts`)**
   - Spawns external MCP servers (e.g. a Windows Python GUI bridge via WSL2 interop) over `stdio`, `http`, or `sse` behind the same OAuth-protected `/mcp` door.
   - Strict **allowlist (`expose`) + hard blocklist (`deny`)** policy with per-tool cost/source labels (`toolLabels`) so Gemini sees a curated set of tools with zero name collisions.
   - Automatic proxy-variable scrubbing on child processes and configurable idle recycling (`idleRecycleMs`, default 60 min).
   - **Automatic Screenshot Compression**: PNG payloads over 120 KB from `take_screenshot` / `inspect_desktop_overview` are resized to max 1280px width JPEG (75% quality) via Pillow while preserving original physical screen coordinates for clicking.

2. **Async Official Antigravity CLI Delegation (`src/agy-dispatch.ts`)**
   - Adds `dispatch_to_agy` and `check_agy_task` to delegate long-running read-only analysis jobs to the official `agy` CLI as background jobs without hitting Gemini Web's ~60s RPC timeout.
   - **Server-side long-polling (`wait_s`, default 25s, max 45s)**: eliminates manual sleep loops.
   - **Stale-while-revalidate quota fuse**: caches `agy usage --json` (5 min fresh / 15 min stale) and stops dispatching when the tightest bucket drops to <= 5%.
   - **Automatic `.docx` conversion & prompt spilling**: converts `.docx` inputs via `pandoc` into temp plain-text files and spills prompts > 6,000 chars automatically, cleaning up temp files when jobs complete.
   - **Concurrency & safety guards**: max concurrent jobs cap, per-conversation mutual exclusion, proxy-env clearing, and read-only execution (`--dangerously-skip-permissions` stays off).

3. **Side-Door Invocation Guard (`src/agy-invocation-guard.ts`)**
   - Inspects every shell pipeline segment in `run_command` and blocks direct execution of `agy` / `agy.exe`, routing all Antigravity CLI calls through `dispatch_to_agy` while safely allowing paths that merely contain `"agy"` (such as `.../agy-tmp/`).

4. **WSL2 Production Deployment & Self-Healing (`scripts/`, `deploy/`)**
   - `scripts/sync-runtime.sh`: mirrors built `dist/` + `node_modules/` onto WSL's native ext4 filesystem to avoid Windows `/mnt/*` 9p cold-start penalties (~19s -> ~0.25s).
   - `deploy/gemini-workspace.service.example`: systemd unit template for the gateway.
   - `deploy/stack-guard/`: configurable Python watchdog + systemd timer to keep `gemini-workspace.service`, `tailscaled`, and Tailscale Funnel mappings online with debounced restarts.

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

  subgraph LegB["Leg B · Aggregated Stdio Backend (14)"]
    Bridge["Windows Desktop GUI Bridge\n(Screenshot / Mouse / Keyboard / Clipboard)"]
  end

  GW --> Core
  GW --> Guard
  GW --> Dispatch -- "Windows Interop\n(proxy-stripped)" --> AgyCLI["Official agy CLI\n(Read-Only)"]
  GW -- "WSL2 -> Windows stdio\n(allowlist + JPEG compress)" --> Bridge
```

See [`docs/architecture.md`](./docs/architecture.md) for the full design details and tool inventory.

---

## Quick Start (WSL2 + Windows)

Full step-by-step guide: **[`docs/setup-wsl-windows.md`](./docs/setup-wsl-windows.md)**.

### 1. Prerequisites
- **Node.js `>= 22.19`** and `pnpm` inside WSL2 (Ubuntu)
- **Tailscale Funnel** (or Cloudflare Tunnel) exposing local port `7676` over HTTPS
- *(Optional)* [`gemini-antigravity-bridge`](https://github.com/nandhakumar-murugan/gemini-antigravity-bridge) cloned on Windows with a Python `.venv` for desktop GUI control
- *(Optional)* Official `agy` CLI installed on Windows and `pandoc` for `.docx` pre-conversion

### 2. Clone, Build & Verify

```bash
git clone https://github.com/xncz0708/gemini-workspace-gateway.git
cd gemini-workspace-gateway
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

### 3. Configure Gateway & Backends

```bash
# 1) Initialize ~/.gemini-workspace/config.jsonc and owner password (~/.gemini-workspace/auth.json)
./bin/gemini-workspace.js init --public-url https://your-machine.your-tailnet.ts.net:8443

# 2) Copy and customize the backend aggregation config (update paths for your machine)
cp config/mcp_backends.example.json ~/.gemini-workspace/mcp_backends.json

# 3) Verify backend allowlist/blocklist accounting
node scripts/check-accounting.mjs ~/.gemini-workspace/mcp_backends.json

# 4) Copy .env.example to ~/.gemini-workspace/gateway.env and set GEMINI_WORKSPACE_AGY_EXE / TMP
cp .env.example ~/.gemini-workspace/gateway.env
```

### 4. Sync to Native WSL Filesystem & Start

```bash
# Mirror dist/ + bin/ + node_modules/ into ~/gs-runtime for fast cold starts
bash scripts/sync-runtime.sh

# Run directly (or install deploy/gemini-workspace.service.example via systemd)
GEMINI_WORKSPACE_BACKENDS=~/.gemini-workspace/mcp_backends.json \
  node --import ~/gs-runtime/bin/silence-sqlite-warning.js ~/gs-runtime/dist/cli.js serve
```

Then register `https://your-machine.your-tailnet.ts.net:8443/mcp` in **Gemini Web -> Customize -> Connectors -> + Custom** and approve with your owner password from `~/.gemini-workspace/auth.json`.

---

## Key Environment Variables

| Variable | Purpose | Default |
|---|---|---|
| `GEMINI_WORKSPACE_BACKENDS` | Path to JSONC `mcp_backends.json` | *(disabled if unset)* |
| `GEMINI_WORKSPACE_IMAGE_PYTHON` | Python with Pillow for screenshot JPEG compression | `python3` |
| `GEMINI_WORKSPACE_AGY_EXE` | Path to `agy` / `agy.exe` (as seen from WSL) | auto-detects `USERPROFILE` or `agy` |
| `GEMINI_WORKSPACE_AGY_PANDOC` | Path to `pandoc` / `pandoc.exe` | `pandoc` |
| `GEMINI_WORKSPACE_AGY_TMP` | Shared temp dir for long prompts & `.docx` conversion | `$TMPDIR/gemini-workspace-agy-tmp` |
| `GEMINI_WORKSPACE_AGY_MAX_JOBS` | Max concurrent `dispatch_to_agy` jobs (1–4) | `2` |

---

## Local Stdio Mode

For local MCP clients (e.g., Gemini Desktop App or automated acceptance testing), use the stdio entrypoint without OAuth or tunnels:

```bash
node /path/to/gemini-workspace-gateway/bin/mcp-stdio.js
```

---

## License & Acknowledgments

- Licensed under the **[MIT License](./LICENSE)**.
- Core server & OAuth/MCP foundation: [`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space) (MIT)
- Batch tool implementations (`src/agy-fast/`): [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast) (MIT)
- Compatible Windows desktop GUI bridge: [`nandhakumar-murugan/gemini-antigravity-bridge`](https://github.com/nandhakumar-murugan/gemini-antigravity-bridge) (Apache-2.0, installed separately by the user)
