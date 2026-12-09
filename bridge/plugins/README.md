# Desktop Bridge Plugins

Drop any `*.py` file (not starting with `_`) into this directory (or point
`GEMINI_WORKSPACE_BRIDGE_PLUGINS` to your own private directory) to register
additional MCP tools on the Windows desktop bridge without modifying core code.

## Example (`hello_plugin.py`)

```python
import json


def register(mcp):
    @mcp.tool()
    def ping_desktop(message: str = "pong") -> str:
        """Simple custom desktop bridge tool example."""
        return json.dumps({"status": "ok", "reply": message})
```

After adding a plugin:
1. Add `"ping_desktop"` to `"expose"` and `"toolLabels"` in `~/.gemini-workspace/mcp_backends.json`.
2. Restart `gemini-workspace.service`.

Unlisted tools stay blocked by the gateway allowlist (`expose`), so plugins never
expose tools accidentally.
