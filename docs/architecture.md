# Architecture

## Design Goals

When connecting **Google Gemini Web** to a Windows workstation via WSL2, four constraints shape the architecture:

1. **Single OAuth Door**: Gemini Web merges custom connector OAuth state by hostname. Aggregating all local tools and optional external MCP servers behind one gateway avoids token-overwrite races.
2. **~60s Hard RPC Ceiling & Per-Turn Call Budget**: Native shell commands use a 45s smart hold + `manage_task` continuation; external Antigravity CLI jobs use async dispatch (`dispatch_to_agy`) + server-side long-polling (`check_agy_task`, `wait_s` up to 45s); Code Mode (`execute`) batches up to 128 tool calls (configurable up to 512) into a single round trip across native, batch, dispatch, and desktop bridge tools.
3. **Minimal Approval Friction**: Shared MCP tool annotations (`src/tool-annotations.ts`) apply to both HTTP `/mcp` and `stdio`, marking 13 pure read/inspection tools with `readOnlyHint: true, destructiveHint: false` so clients skip redundant confirmations while keeping prompts on writes and shell execution (`GEMINI_WORKSPACE_STRICT_READ_PROMPTS=1` restores strict read prompts).
4. **Low Footprint & Steady-State Hygiene**: Runs compiled JS on WSL2 native ext4 (`~/gs-runtime`), captures screenshots directly as compressed JPEG in RAM inside a minimal Python desktop bridge, auto-reaps wedged non-daemon PTY tasks after 15 min of silence, prunes 7-day-old output dirs, and checkpoints SQLite WAL automatically.
5. **Always-Extensible Tool Surface**: New tools can be turned on in seconds via commented-out lazy-loaded built-in tools, drop-in `bridge/plugins/*.py` modules, or additional entries in `mcp_backends.json` (`enabled: false` costs 0 RAM).

---

## Tool Surface (29 Default Tools)

### Leg A — Native Gateway Tools (15)

| Group | Tools | Notes |
|---|---|---|
| Core `agy` (5) | `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task` | Pure Node.js, PTY support, 45s smart hold, 15m idle zombie reaper |
| `agy-fast` Batch (5) | `batch_search`, `apply_edits`, `read_slices`, `quick_outline`, `run_checks` | High-throughput batched ops with 8.8 KB inline cap |
| Code Mode (3) | `execute`, `poll_execution`, `cancel_execution` | Local JS sandbox batching up to 128 calls (max 512) across all native/batch/dispatch tools + `tools.call(name, args)` for desktop/backend tools |
| Antigravity Dispatch (2) | `dispatch_to_agy`, `check_agy_task` | Async read-only `agy` CLI jobs, SWR quota fuse, parallel `.docx` pandoc |

### Leg B — Built-in Extensible Desktop Bridge (`bridge/desktop_mcp.py`)

Configured via `config/mcp_backends.example.json` (checked by `scripts/check-accounting.mjs`):

- **Default Exposed (14)**: `take_screenshot`, `get_screen_info`, `get_active_window`, `focus_window`, `click_mouse`, `move_mouse`, `type_text`, `press_key`, `read_clipboard`, `copy_to_clipboard`, `scroll_screen`, `drag_mouse`, `close_window`, `inspect_desktop_overview`.
- **Optional Built-in Lazy Tools (8, disabled by default)**: `maximize_window`, `minimize_window`, `get_system_telemetry`, `show_desktop_notification`, `open_system_setting`, `get_screen_brightness`, `set_screen_brightness`, `speak_to_user`.
- **Custom Plugins (`bridge/plugins/*.py`)**: Any `.py` module implementing `register(mcp)` is discovered at startup and remains blocked until added to `expose` + `toolLabels`.
- **Hard Deny**: Gateway-owned names (`read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`, `dispatch_to_agy`, `check_agy_task`) are always blocked on backends to avoid collisions.
