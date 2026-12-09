# Gemini Workspace Gateway

**[English](./README.md) · [简体中文](./README.zh-CN.md)**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933.svg)](https://nodejs.org)

**面向 WSL2 + Windows 的网页版 Google Gemini 轻量化单入口 MCP 网关：一套 OAuth 入口同时打通本地代码/命令执行、内置极简可扩展 Windows 桌面控制桥与官方 Antigravity CLI（`agy`）异步派活。**

> **上游致谢**：本项目基于 [`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space)（MIT）二次开发，内置 [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)（MIT）高吞吐批量工具，同时支持通过 `mcp_backends.json` 随时聚合任意外部 stdio / HTTP / SSE MCP 服务。

---

## 核心特性

在保留上游 **Gemini Workspace** 原生能力（5 个确定性 `agy` 工具、5 个 `agy-fast` 批量工具、45 秒智能 hold、Gemini Task 多子代理隔离、Code Mode VM、本地 Skills 注入、OAuth 2.1 与 `/web/` 审计面板、stdio 入口）的基础上，本网关提供：

1. **多后端 MCP 聚合与白名单门禁（`src/mcp-backends.ts`）**
   - 在同一个 OAuth 保护的 `/mcp` 入口后方按需聚合任意数量的外部 MCP 服务（`stdio` / `http` / `sse`），未启用项设 `"enabled": false` 占 **0 内存**。
   - 严格实行 **白名单（`expose`）+ 硬屏蔽（`deny`）+ 分工具打标（`toolLabels`）**，子进程自动清空代理变量并自动通过 `WSLENV` 透传自定义环境变量，空闲 60 分钟自动回收。

2. **内置极简可扩展 Windows 桌面桥（`bridge/desktop_mcp.py`）**
   - **超轻量依赖**：仅依赖 `mcp`、`mss`、`Pillow`、`pyautogui`、`pywin32` 5 个包（无 FastAPI/Uvicorn 重型框架），独立极简 `.venv` 即可运行。
   - **内存直出压缩 JPEG**：通过 `mss` 抓屏并在内存直接缩放编码为 JPEG（最长边 ≤ 1280px、质量 75%），同时保留原始物理分辨率坐标，省去 PNG 往返与二次子进程冷启动，截屏响应压至数十至百毫秒级。
   - **14 核心 + 8 可选懒加载系统工具**：默认开放 14 个核心桌面 I/O 工具；8 个常用系统工具（窗口最大化/最小化、硬件遥测、桌面通知、系统设置、WMI 亮度、语音播报）函数内懒加载且默认注释关闭，不开占 0 内存，取消注释重启即用。
   - **插件热发现（`bridge/plugins/`）**：随时往 `bridge/plugins/`（或自定义 `GEMINI_WORKSPACE_BRIDGE_PLUGINS` / `--plugins-dir` 目录）丢入带 `register(mcp)` 的 `.py` 脚本并加进 `expose` 白名单即可扩展新工具，无需修改核心代码。

3. **官方 Antigravity CLI 异步派活（`src/agy-dispatch.ts`）与旁路拦截（`src/agy-invocation-guard.ts`）**
   - `dispatch_to_agy` / `check_agy_task`：支持最长 45s 服务端长轮询（`wait_s`）、5 分钟 SWR 配额保险丝（≤5% 拒派）、最多 3 路并发 `.docx` 自动 pandoc 转纯文本、超长 Prompt 自动落盘与结束自动清理。
   - 旁路拦截器精确阻止 `run_command` 直接调用 `agy` / `agy.exe`，同时正常放行含 `"agy"` 的合法文件路径。

4. **生产级稳定性与低占用设计**
   - **僵尸 PTY 自动回收**：非 daemon 后台命令连续 15 分钟无新输出自动终止进程组并回收会话（可通过 `GEMINI_WORKSPACE_TASK_IDLE_MS` 调整）。
   - **磁盘与日志自维护**：自动清理 7 天以上的 `agy-home/brain/*` 旧输出目录，每 30 分钟及退出时执行 SQLite `WAL TRUNCATE` checkpoint，`/healthz` 成功探活免刷日志。
   - **WSL2 原生盘提速 + 轻量自愈**：`scripts/sync-runtime.sh` 将产物同步至 WSL 原生 ext4 运行（冷启 ~19s → ~0.25s）；`deploy/stack-guard/` 提供 60 秒间隔轻量 Python 巡检脚本（标准库 `urllib` 零 `curl` 派生、单次 Tailscale 状态复用、状态变更才写盘）。

---

## 总体架构

```mermaid
flowchart LR
  Web["Gemini 网页端 / Gemini Task\n(HTTPS OAuth 2.1)"] --> Funnel["Tailscale Funnel / HTTPS 隧道"]
  Funnel --> GW["Gemini Workspace Gateway\n(WSL2 原生盘运行 :7676)"]

  subgraph LegA["腿 A · 网关原生工具（15 个）"]
    Core["5 核心 agy 工具\n+ 5 agy-fast 批量工具\n+ 3 Code Mode 工具"]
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

详细架构与从零部署步骤见：
- [`docs/architecture.md`](./docs/architecture.md)
- [`docs/setup-wsl-windows.md`](./docs/setup-wsl-windows.md)

---

## 快速上手（WSL2 + Windows）

### 1. 构建与测试网关（WSL2）

```bash
git clone https://github.com/xncz0708/gemini-workspace-gateway.git
cd gemini-workspace-gateway
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

### 2. 为内置极简桌面桥建独立环境（Windows）

```powershell
cd C:\path\to\gemini-workspace-gateway\bridge
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
```

### 3. 初始化配置并同步到 WSL 原生盘

```bash
./bin/gemini-workspace.js init --public-url https://your-machine.your-tailnet.ts.net:8443
cp config/mcp_backends.example.json ~/.gemini-workspace/mcp_backends.json
cp .env.example ~/.gemini-workspace/gateway.env
# 按本机路径修改 mcp_backends.json 与 gateway.env

node scripts/check-accounting.mjs ~/.gemini-workspace/mcp_backends.json --check-paths
bash scripts/sync-runtime.sh
```

按 [`docs/setup-wsl-windows.md`](./docs/setup-wsl-windows.md) 安装 `systemd` 服务与可选自愈守护，并在 **Gemini 网页端 → 自定义 → Connectors → + Custom** 添加 `https://your-machine.your-tailnet.ts.net:8443/mcp` 即可。

---

## 开源协议与致谢

- 本项目采用 **[MIT License](./LICENSE)** 开源。
- 核心服务与 OAuth/MCP 底座：[`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space)（MIT）
- 批量工具模块（`src/agy-fast/`）：[`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)（MIT）
