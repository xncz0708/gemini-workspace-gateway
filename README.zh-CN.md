# Gemini Workspace Gateway

**[English](./README.md) · [简体中文](./README.zh-CN.md)**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933.svg)](https://nodejs.org)

**面向 WSL2 + Windows 的网页版 Google Gemini 单入口 MCP 网关：一套 OAuth 入口同时打通本地代码/命令执行、Windows 桌面 GUI 操控与官方 Antigravity CLI（`agy`）异步派活。**

> **上游致谢**：本项目基于 [`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space)（MIT）二次开发，内置 [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)（MIT）高吞吐批量工具，并通过 WSL2–Windows stdio 互操作按需聚合 [`nandhakumar-murugan/gemini-antigravity-bridge`](https://github.com/nandhakumar-murugan/gemini-antigravity-bridge)（Apache-2.0，由用户自行克隆安装）。

---

## 核心增强能力

在保留上游 **Gemini Workspace** 原生能力（5 个确定性 `agy` 本地工具、5 个 `agy-fast` 批量工具、45 秒服务端智能 hold、Gemini Task 多子代理隔离、Code Mode VM、本地 Skills 注入、OAuth 2.1 与 `/web/` 审计面板、stdio 入口）的基础上，本网关新增以下四层能力：

1. **多后端 MCP 聚合网关（`src/mcp-backends.ts`）**
   - 在同一个 OAuth 保护的 `/mcp` 入口后方，通过 `stdio` / `http` / `sse` 拉起并聚合外部 MCP 后端（典型场景：WSL2 直接拉起 Windows 桌面控制桥，零跨边界端口问题）。
   - 严格的 **白名单（`expose`）+ 硬屏蔽（`deny`）** 双重门禁，支持按工具打标（`toolLabels`），避免重名冲突并让模型清晰区分「本地免费桌面 I/O」与「外部模型派活」。
   - 子进程启动自动清空代理环境变量，支持空闲自动回收（默认 60 分钟）。
   - **截屏自动压缩**：对 `take_screenshot` / `inspect_desktop_overview` 返回的大于 120 KB 的 PNG 自动缩至最长边 1280px 的 JPEG（75% 质量），同时保留原始物理屏幕分辨率坐标，点击定位不偏移。

2. **官方 Antigravity CLI 异步派活（`src/agy-dispatch.ts`）**
   - 提供 `dispatch_to_agy` 与 `check_agy_task`：将只读长任务后台派发给官方 `agy` CLI，彻底规避 Gemini 网页端约 60 秒 RPC 硬超时。
   - **服务端长轮询（`wait_s`，默认 25s、上限 45s）**：模型无需手动 sleep 轮询。
   - **配额保险丝（SWR 缓存）**：缓存 `agy usage --json`（5 分钟新鲜 / 15 分钟陈旧容忍），最紧配额桶剩余 ≤ 5% 时自动熔断拒派。
   - **`.docx` 自动转文本与超长 Prompt 落盘**：通过 `pandoc` 自动预处理 `.docx` 并把超过 6,000 字符的提示词落盘给 `agy` 读取，任务结束后自动清理临时文件。
   - **并发与安全保护**：全局并发上限、同会话互斥、自动清除代理变量、全程保持只读（不开启 `--dangerously-skip-permissions`）。

3. **旁路调用拦截器（`src/agy-invocation-guard.ts`）**
   - 按 Shell 管道片段精确解析 `run_command` 的首命令 token，拦截直接执行 `agy` / `agy.exe` 的旁路行为，强制走 `dispatch_to_agy`，同时正常放行路径中包含 `agy` 的合法命令（如向 `.../agy-tmp/` 写入转换文件）。

4. **WSL2 生产部署与自愈保活（`scripts/`、`deploy/`）**
   - `scripts/sync-runtime.sh`：将构建产物同步到 WSL 原生 ext4 文件系统运行，规避 Windows `/mnt/*` 9p 挂载的冷启动拖慢（约 19s 降至约 0.25s）。
   - `deploy/gemini-workspace.service.example`：systemd 托管模板。
   - `deploy/stack-guard/`：参数化的 Python 自愈巡检脚本 + systemd 30 秒定时器，对网关 `/healthz`、`tailscaled` 和 Tailscale Funnel 映射执行防抖自愈。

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

  subgraph LegB["腿 B · 聚合外部后端（默认开放 14 个）"]
    Bridge["Windows 桌面控制桥\n(截屏 / 键鼠 / 窗口 / 剪贴板)"]
  end

  GW --> Core
  GW --> Guard
  GW --> Dispatch -- "WSL2 互操作\n(清代理环境变量)" --> AgyCLI["官方 agy CLI\n(只读分析)"]
  GW -- "WSL2 -> Windows stdio\n(白名单 + JPEG 压缩)" --> Bridge
```

更详细的架构说明与从零部署步骤请见：
- [`docs/architecture.md`](./docs/architecture.md)
- [`docs/setup-wsl-windows.md`](./docs/setup-wsl-windows.md)

---

## 快速上手（WSL2 + Windows）

### 1. 环境准备
- WSL2（Ubuntu）中安装 **Node.js `>= 22.19`** 与 `pnpm`
- **Tailscale Funnel**（或 Cloudflare Tunnel）将本地 `7676` 端口暴露为公网 HTTPS
- *（可选）* 在 Windows 侧克隆 [`gemini-antigravity-bridge`](https://github.com/nandhakumar-murugan/gemini-antigravity-bridge) 并配置好 `.venv` 用于桌面控制
- *（可选）* 在 Windows 侧安装官方 `agy` CLI 与 `pandoc`（用于 `.docx` 自动转纯文本）

### 2. 克隆、测试与构建

```bash
git clone https://github.com/xncz0708/gemini-workspace-gateway.git
cd gemini-workspace-gateway
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

### 3. 初始化配置

```bash
# 1) 生成 ~/.gemini-workspace/config.jsonc 与主人密码（~/.gemini-workspace/auth.json）
./bin/gemini-workspace.js init --public-url https://your-machine.your-tailnet.ts.net:8443

# 2) 复制并修改后端聚合配置模板（填入你本机的桌面桥路径）
cp config/mcp_backends.example.json ~/.gemini-workspace/mcp_backends.json

# 3) 校验工具白名单/黑名单账目是否自洽
node scripts/check-accounting.mjs ~/.gemini-workspace/mcp_backends.json

# 4) 复制环境变量模板并按需填写 agy / pandoc / 临时目录路径
cp .env.example ~/.gemini-workspace/gateway.env
```

### 4. 同步到 WSL 原生盘并启动

```bash
bash scripts/sync-runtime.sh

GEMINI_WORKSPACE_BACKENDS=~/.gemini-workspace/mcp_backends.json \
  node --import ~/gs-runtime/bin/silence-sqlite-warning.js ~/gs-runtime/dist/cli.js serve
```

在 **Gemini 网页端 → 自定义 → Connectors → + Custom** 填入 `https://your-machine.your-tailnet.ts.net:8443/mcp`，使用 `~/.gemini-workspace/auth.json` 中的 `ownerToken` 完成授权即可。

---

## 常用环境变量

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `GEMINI_WORKSPACE_BACKENDS` | JSONC 格式的后端聚合配置文件路径 | 未设置时不启用外部后端 |
| `GEMINI_WORKSPACE_IMAGE_PYTHON` | 装有 Pillow 的 Python 路径（用于大图 JPEG 压缩） | `python3` |
| `GEMINI_WORKSPACE_AGY_EXE` | WSL 视角下的 `agy` / `agy.exe` 路径 | 自动探测 `USERPROFILE` 或 `agy` |
| `GEMINI_WORKSPACE_AGY_PANDOC` | `pandoc` / `pandoc.exe` 路径 | `pandoc` |
| `GEMINI_WORKSPACE_AGY_TMP` | 共享临时目录（WSL 下需使用 Windows 可访问的 `/mnt/*` 路径） | `$TMPDIR/gemini-workspace-agy-tmp` |
| `GEMINI_WORKSPACE_AGY_MAX_JOBS` | `dispatch_to_agy` 最大并发任务数（1–4） | `2` |

---

## 开源协议与致谢

- 本项目采用 **[MIT License](./LICENSE)** 开源。
- 核心服务与 OAuth/MCP 底座：[`cunninghamcard-bit/gemini-space`](https://github.com/cunninghamcard-bit/gemini-space)（MIT）
- 批量工具模块（`src/agy-fast/`）：[`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)（MIT）
- 配套桌面控制桥：[`nandhakumar-murugan/gemini-antigravity-bridge`](https://github.com/nandhakumar-murugan/gemini-antigravity-bridge)（Apache-2.0，独立安装）
