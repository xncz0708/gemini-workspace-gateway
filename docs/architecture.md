# Architecture

## Design Goals

When connecting **Google Gemini Web** to a Windows workstation via WSL2, three constraints shape the architecture:

1. **Single OAuth Door**: Gemini Web merges custom connector OAuth state by hostname. Running multiple MCP servers on different ports of the same host causes token overwrite races. Aggregating all tools behind one MCP gateway solves this cleanly.
2. **~60s Hard RPC Ceiling**: Gemini Web cancels any tool call that exceeds ~60s. Native shell commands use a 45s smart hold + `manage_task` continuation, while external Antigravity CLI tasks use async job dispatch (`dispatch_to_agy`) + server-side long-polling (`check_agy_task` with `wait_s` up to 45s).
3. **Clear Cost & Safety Boundaries**: Desktop GUI actions (screenshots, mouse, keyboard, clipboard) are pure local calls that consume zero external model quota, whereas `dispatch_to_agy` spends the separate Antigravity CLI quota. Tool labels, allowlists, and the side-door guard keep these boundaries explicit.

---

## Tool Surface (29 Tools with Default Bridge Config)

### Leg A — Native Gateway Tools (15)

| Group | Tools | Notes |
|---|---|---|
| Core `agy` (5) | `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task` | Pure Node.js, PTY support, 45s smart hold |
| `agy-fast` Batch (5) | `batch_search`, `apply_edits`, `read_slices`, `quick_outline`, `run_checks` | High-throughput batched ops with 8.8 KB inline cap |
| Code Mode (3) | `execute`, `poll_execution`, `cancel_execution` | Local JS sandbox batching multiple tool calls |
| Antigravity Dispatch (2) | `dispatch_to_agy`, `check_agy_task` | Async read-only `agy` CLI jobs with quota fuse & `.docx` conversion |

### Leg B — Aggregated Windows Desktop Bridge (14 Exposed / 45 Denied / 12 Reserved)

Configured in `config/mcp_backends.example.json` (verified by `scripts/check-accounting.mjs`):

- **Exposed (14)**: `take_screenshot`, `get_screen_info`, `get_active_window`, `focus_window`, `click_mouse`, `move_mouse`, `type_text`, `press_key`, `read_clipboard`, `copy_to_clipboard`, `scroll_screen`, `drag_mouse`, `close_window`, `inspect_desktop_overview`.
- **Denied (45)**: legacy bridge agent-dispatch/status tools (replaced by `dispatch_to_agy`), duplicate file/shell tools, camera capture, and unrelated swarm/media utilities.
- **Reserved (12)**: commented-out optional desktop notifications, window minimize/maximize, and system controls.

---

## Key Mechanisms

### 1. WSL2 Native Filesystem Runtime
Loading compiled Node.js modules from `/mnt/<drive>` over the 9p bridge triggers thousands of small `stat`/`open` calls (~19s cold start). `scripts/sync-runtime.sh` mirrors `dist/`, `bin/`, `package.json`, and `node_modules/` to a native WSL ext4 directory (`~/gs-runtime`), reducing startup to ~0.25s.

### 2. Screenshot Payload Compression
High-DPI PNG screenshots routinely exceed 1–3 MB in base64. `src/mcp-backends.ts` intercepts responses from `take_screenshot` and `inspect_desktop_overview` when PNG size exceeds 120 KB, resizes to `<= 1280px` width JPEG (quality 75) via Pillow, and preserves the original `width` / `height` fields so physical click coordinates remain exact.

### 3. Antigravity CLI Constraints Handled by `src/agy-dispatch.ts`
- Strips `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (both cases) before spawning `agy` so TUN/direct routing is not hijacked.
- Uses a 4-condition success check (`exitCode === 0`, `status === "SUCCESS"`, non-empty `response`, no error).
- Keeps `--dangerously-skip-permissions` off so delegated jobs stay read-only.
- Spills prompts > 6,000 chars and `.docx` pandoc conversions into `GEMINI_WORKSPACE_AGY_TMP`, removing temp files automatically on job completion and sweeping orphaned files older than 24h.
- Caches `agy usage --json` with stale-while-revalidate (5m fresh, 15m stale) and blocks new jobs when remaining quota <= 5%.

### 4. Side-Door Guard (`src/agy-invocation-guard.ts`)
Parses shell pipelines, wrappers (`env`, `sudo`, `nice`, `cmd.exe`, `bash -lc`, `powershell`), and subshells to reject raw `agy` / `agy.exe` invocations inside `run_command`, while allowing legitimate file paths containing `"agy"`.
