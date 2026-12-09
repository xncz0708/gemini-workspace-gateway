# Gemini Workspace Gateway（简体中文）

**[返回中英双语首页 README.md](./README.md) · [English Section](./README.md#english)**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.19](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org)
[![MCP Protocol](https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth%202.1-6B4FBB.svg)](https://modelcontextprotocol.io/)
[![Tests: 60/60](https://img.shields.io/badge/Tests-60%2F60%20Passing-brightgreen.svg)](./package.json)
[![Code Mode](https://img.shields.io/badge/Code%20Mode-128--512%20Calls-FF6F00.svg)](./README.md)

---

## 简体中文

**面向 Google Gemini 网页端的轻量级 WSL2 + Windows 单入口 MCP 总网关** —— 将原生 Antigravity 风格本地编码与批量工具、MCP 只读注解降弹窗、高吞吐 Code Mode 沙盒编排、内置极简可扩展 Windows 桌面 GUI 桥、任意外部 MCP 后端聚合以及官方 Antigravity CLI（`agy`）异步只读派活，统一收口到同一个 OAuth 2.1 `/mcp` 端点（同时支持本地 `stdio` 模式）。

> **上游致谢**：本项目基于 [`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space)（MIT）二次开发，内置 [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)（MIT）高吞吐批量工具，同时支持通过 `mcp_backends.json` 随时聚合任意外部 `stdio` / `http` / `sse` MCP 服务。

### 核心能力

在上游 **Gemini Workspace** 原有能力（5 个原生 `agy` 工具、6 个 `agy-fast` 批量工具（含纯只读 `inspect_paths`）、45 秒智能长持、多子代理会话隔离、Code Mode 沙盒、本地 Skills 注入、OAuth 2.1 + `/web/` 审计后台与 `stdio` 模式）的基础上，本网关新增并增强了以下六大核心模块：

1. **MCP 工具只读注解降弹窗（`src/tool-annotations.ts`、`src/server.ts`、`src/stdio-server.ts`）**
   - 完整补齐 MCP 规范中的 `annotations` 元数据，并同步打通 **HTTP `/mcp`（Gemini 网页端）** 与 **`stdio`** 双入口。
   - **纯只读工具**（文件读取、搜索、截图、窗口查询、任务轮询等）默认标注 `readOnlyHint: true, destructiveHint: false`，显著降低客户端对只读操作的反复审批弹窗；如需恢复严格弹窗，设置 `GEMINI_WORKSPACE_STRICT_READ_PROMPTS=1` 即可。
   - **安全本地 UI 工具**标注 `destructiveHint: false`，文件写改与命令执行类工具严格保留 `readOnlyHint: false`。
   - **可选写工具折叠模式（`GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS=1`）**：在 Code Mode 开启时从顶层 `tools/list` 隐藏零散写工具（`write_file`/`edit_file`/`apply_edits`/`run_command`/`run_checks`/键鼠写操作），仅保留全部只读工具（含零弹窗 `inspect_paths`）与单一写入口 `execute`（默认 `0` 保持兼容），将整轮写操作收敛为 **1 次审批弹窗**。

2. **高吞吐 Code Mode 沙盒全工具编排（`src/code-mode.ts`、`src/agy-bridge.ts`）**
   - 单次 `execute` 脚本内允许调用的工具次数上限从 `64` 翻倍至 **`128`**，可通过 `GEMINI_WORKSPACE_CODE_MODE_MAX_CALLS` 最高上调至 **`512`**，大幅减少多轮对话往返。
   - 沙盒内除原有 5 个核心工具外，现已直接开放全部 6 个 `agy-fast` 工具（`batch_search`、`apply_edits`、`read_slices`、`quick_outline`、`inspect_paths`、`run_checks`）、异步派活工具（`dispatch_to_agy`、`check_agy_task`）、**`tools.call(toolName, args)`**，以及非抛错调用 **`tools.tryCall(toolName, args)`** 和内置退避重试 **`retry(fn, attempts, delayMs)`**，可在同一次 `execute` 内自愈重试而不中断重弹。

3. **多后端 MCP 聚合与细粒度安全控制（`src/mcp-backends.ts`）**
   - 将任意数量的外部 MCP 服务（`stdio` / `http` / `sse`）聚合到同一个 OAuth 2.1 保护的 `/mcp` 端点，支持严格**白名单（`expose`）+ 黑名单（`deny`）**以及逐工具备注标签（`toolLabels`）。
   - 自动清理代理环境变量，通过 `WSLENV` 跨 WSL2 → Windows 透传后端环境变量，支持空闲自动回收（`idleRecycleMs`，默认 60 分钟），并对超大 PNG 截图自动压缩（若后端直接输出 JPEG 则零二次转码）。

4. **内置极简可扩展 Windows 桌面桥（`bridge/desktop_mcp.py`）**
   - **零重型依赖**：仅依赖 `mcp`、`mss`、`Pillow`、`pyautogui`、`pywin32`（不含 FastAPI/Uvicorn 等 Web 栈），独立 `.venv` 轻量化常驻。
   - **内存直出压缩 JPEG**：通过 `mss` 截屏后直接在内存中编码为 `<= 1280px`、质量 `Q=75` 的 JPEG，同时保留精确物理屏幕坐标（无 PNG 落盘往返与二次 Python 进程派生）。
   - **14 核心 + 8 可选懒加载工具**：默认启用截图、鼠标、键盘、窗口、剪贴板等 14 个核心桌面工具；窗口最小化/最大化、系统遥测、桌面通知、Windows 设置、WMI 亮度调节与 SAPI5 语音播报等 8 个工具按需解注，未启用占 0 开销。
   - **插件目录热发现（`bridge/plugins/`）**：将任意导出 `register(mcp)` 的 `*.py` 文件放入 `bridge/plugins/`（或通过 `GEMINI_WORKSPACE_BRIDGE_PLUGINS` / `--plugins-dir` 指向私有目录），并在 `mcp_backends.json` 白名单中放行即可零改源码扩展新工具。

5. **异步官方 Antigravity CLI 派活（`src/agy-dispatch.ts`）与旁路拦截器（`src/agy-invocation-guard.ts`）**
   - `dispatch_to_agy` + `check_agy_task`：后台异步只读派活，支持服务端长轮询（`wait_s` 最高 45 秒）、SWR 配额熔断（`<= 5%` 自动保护）、`pandoc` 并行 `.docx` 转纯文本预处理（最高 3 并发），以及超长提示词（> 6,000 字符）自动临时文件落盘与事后清理。
   - 旁路拦截器自动阻断在 `run_command` 中直接调用 `agy` / `agy.exe`，同时放行仅路径名包含 `agy` 的常规命令。

6. **生产级低占用、防泄漏与自愈守护（`src/`、`deploy/`、`scripts/`）**
   - **僵尸 PTY 自动回收**：非 daemon 的后台 `run_command` 任务若连续 15 分钟无输出（`GEMINI_WORKSPACE_TASK_IDLE_MS`），自动按进程组终止并释放资源。
   - **磁盘与日志有界化**：自动清理超过 7 天的 `agy-home/brain/*` 目录，每 30 分钟及关机时执行 SQLite WAL `TRUNCATE` 检查点，并抑制高频 `/healthz` 访问日志刷屏。
   - **WSL2 原生盘提速 + 60s 轻守护**：`scripts/sync-runtime.sh` 将构建产物同步到 WSL 原生 ext4（冷启 ~19s → ~0.25s）；`deploy/stack-guard/` 提供纯标准库 `urllib` 编写的 60 秒自愈巡检脚本（零 `curl` 派生、单次 Tailscale 状态复用）与 `systemd` 定时器。

### 架构总览

```mermaid
flowchart LR
  Web["Gemini 网页端 / Gemini Task\n(HTTPS OAuth 2.1)"] --> Funnel["Tailscale Funnel / HTTPS 隧道"]
  Funnel --> GW["Gemini Workspace Gateway\n(WSL2 ext4 运行 :7676 · MCP Annotations)"]

  subgraph LegA["腿 A · 网关原生工具（16 个）"]
    Core["5 核心 agy 工具\n+ 6 agy-fast 批量工具 (含 inspect_paths)\n+ 3 Code Mode 工具 (128-512 calls)"]
    Dispatch["dispatch_to_agy / check_agy_task\n(异步派活 + 长轮询 + 配额熔断)"]
    Guard["旁路拦截器\n(禁止 run_command 直调 agy)"]
  end

  subgraph LegB["腿 B · 可扩展 MCP 后端"]
    Bridge["内置 bridge/desktop_mcp.py\n(14 核心 + 8 可选 + plugins/)"]
    Extra["按需外挂任意 MCP 后端\n(stdio / http / sse)"]
  end

  GW --> Core
  GW --> Guard
  GW --> Dispatch -- "WSL2 互操作\n(清代理环境变量)" --> AgyCLI["官方 agy CLI\n(只读分析)"]
  GW -- "WSL2 -> Windows stdio\n(白名单 + 内存直出 JPEG)" --> Bridge
  GW -. "enabled: false 占 0 内存" .-> Extra
```

详细架构与从零部署步骤见：[`docs/architecture.md`](./docs/architecture.md) · [`docs/setup-wsl-windows.md`](./docs/setup-wsl-windows.md)

### 常用环境变量速查（`.env.example`）

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_WORKSPACE_CODE_MODE` | `1` | 启用/关闭 Code Mode（`execute` / `poll_execution` / `cancel_execution`） |
| `GEMINI_WORKSPACE_CODE_MODE_MAX_CALLS` | `128` | 单次 `execute` 脚本内允许的最大工具调用次数（范围 `16`–`512`） |
| `GEMINI_WORKSPACE_STRICT_READ_PROMPTS` | `0` | 设为 `1` 时对纯只读文件/检索工具也恢复客户端确认弹窗 |
| `GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS` | `0` | 设为 `1`（且开启 Code Mode）时折叠顶层零散写工具，所有改动收敛进单次 `execute` |
| `GEMINI_WORKSPACE_TASK_IDLE_MS` | `900000` | 非 daemon 后台命令无输出自动回收超时（毫秒，默认 15 分钟） |
| `GEMINI_WORKSPACE_BACKENDS` | `~/.gemini-workspace/mcp_backends.json` | 多后端聚合与工具白名单配置文件路径 |
| `GEMINI_WORKSPACE_BRIDGE_PLUGINS` | 空 | 指向私有桌面桥插件目录（自动加载带 `register(mcp)` 的 `*.py`） |
| `GEMINI_WORKSPACE_AGY_EXE` | — | WSL 视角的官方 `agy.exe` 路径 |
| `GEMINI_WORKSPACE_AGY_MAX_JOBS` | `2` | 后台 `dispatch_to_agy` 最大并发任务数（`1`–`4`） |

### 快速上手（WSL2 + Windows）

```bash
# 1. 在 WSL2 中克隆、校验并构建网关（60/60 单元测试）
git clone https://github.com/xncz0708/gemini-workspace-gateway.git
cd gemini-workspace-gateway
pnpm install
pnpm typecheck && pnpm test && pnpm build

# 2. 在 Windows 中为内置桌面桥创建轻量虚拟环境
cd C:\path\to\gemini-workspace-gateway\bridge
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt

# 3. 在 WSL2 初始化配置、核验路径并同步至原生 ext4 运行盘
./bin/gemini-workspace.js init --public-url https://your-machine.your-tailnet.ts.net:8443
cp config/mcp_backends.example.json ~/.gemini-workspace/mcp_backends.json
cp .env.example ~/.gemini-workspace/gateway.env
node scripts/check-accounting.mjs ~/.gemini-workspace/mcp_backends.json --check-paths
bash scripts/sync-runtime.sh
```

随后按 [`docs/setup-wsl-windows.md`](./docs/setup-wsl-windows.md) 安装 `systemd` 服务与可选 60s 自愈守护，并在 **Gemini 网页端 → 自定义 → Connectors → + Custom** 添加 `https://your-machine.your-tailnet.ts.net:8443/mcp` 即可。

### 开源协议与致谢

- 本项目采用 **[MIT License](./LICENSE)** 开源。
- 核心服务与 OAuth/MCP 底座：[`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space)（MIT）
- 批量工具模块（`src/agy-fast/`）：[`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)（MIT）
