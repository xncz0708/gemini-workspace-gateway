# WSL2 + Windows Deployment Guide

This guide walks through deploying **Gemini Workspace Gateway** on Windows 11 + WSL2 (Ubuntu) with low memory footprint, the built-in extensible Windows desktop bridge, optional Antigravity CLI dispatch, and systemd auto-recovery.

---

## 1. Recommended `.wslconfig` (Low Footprint)

Create or update `C:\Users\<YOUR_USER>\.wslconfig` so WSL2 stays bounded and returns idle memory to Windows automatically:

```ini
[general]
instanceIdleTimeout=-1

[wsl2]
vmIdleTimeout=-1
memory=2GB
swap=1GB
autoMemoryReclaim=gradual
sparseVhd=true
```

Ensure `/etc/wsl.conf` enables systemd:

```ini
[boot]
systemd=true
```

---

## 2. Build & Test the Gateway in WSL2

```bash
git clone https://github.com/xncz0708/gemini-workspace-gateway.git
cd gemini-workspace-gateway
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

---

## 3. Expose HTTPS with Tailscale Funnel

```bash
sudo tailscale up
tailscale funnel --bg --https=8443 7676
./bin/gemini-workspace.js init --public-url https://your-machine.your-tailnet.ts.net:8443
./bin/gemini-workspace.js doctor
```

---

## 4. Set Up the Built-in Lightweight Desktop Bridge (Windows)

Create a minimal isolated virtual environment (5 packages only):

```powershell
cd C:\path\to\gemini-workspace-gateway\bridge
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
```

Copy and customize the backend configuration in WSL2:

```bash
cp config/mcp_backends.example.json ~/.gemini-workspace/mcp_backends.json
# Update command/args/cwd to match your Windows path
node scripts/check-accounting.mjs ~/.gemini-workspace/mcp_backends.json --check-paths
```

### Adding Tools Anytime
- **Enable optional built-in system tools**: uncomment any of the 8 lazy tools in `expose` and add matching `toolLabels` in `~/.gemini-workspace/mcp_backends.json`.
- **Add custom Windows Python tools**: place a `*.py` file exporting `register(mcp)` in `bridge/plugins/` (or pass `--plugins-dir <path>` / `GEMINI_WORKSPACE_BRIDGE_PLUGINS`), then add the tool name to `expose` + `toolLabels`.
- **Attach another MCP server**: append a new entry to `"backends"` in `~/.gemini-workspace/mcp_backends.json` (`stdio`, `http`, or `sse`).

---

## 5. (Optional) Configure Antigravity CLI Dispatch & Pandoc

```bash
cp .env.example ~/.gemini-workspace/gateway.env
```

Edit `~/.gemini-workspace/gateway.env`:

```env
GEMINI_WORKSPACE_AGY_EXE=/mnt/c/Users/<YOUR_WINDOWS_USER>/AppData/Local/agy/bin/agy.exe
GEMINI_WORKSPACE_AGY_PANDOC=pandoc
GEMINI_WORKSPACE_AGY_TMP=/mnt/d/temp/agy-tmp
GEMINI_WORKSPACE_TASK_IDLE_MS=900000
# Optional: raise Code Mode per-script call cap (16-512, default 128)
# GEMINI_WORKSPACE_CODE_MODE_MAX_CALLS=128
# Optional: set to 1 to force confirmation prompts even on read-only file/search tools
# GEMINI_WORKSPACE_STRICT_READ_PROMPTS=0
```

> **Optional WSL2 memory trim:** Mask unused Ubuntu background daemons/timers inside WSL2 (`unattended-upgrades`, `packagekit`, `networkd-dispatcher`, `rsyslog`, `apport`, `snapd`, `chrony`, `wsl-pro.service`, `apt-daily*.timer`, `man-db.timer`, `motd-news.timer`) and cap `journald` (`SystemMaxUse=20M`) to keep idle WSL2 RAM around ~350–450 MB.

---

## 6. Sync Runtime to WSL Native ext4 & Enable systemd

```bash
bash scripts/sync-runtime.sh
sed "s/<YOUR_LINUX_USER>/$(id -un)/g" deploy/gemini-workspace.service.example \
  | sudo tee /etc/systemd/system/gemini-workspace.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now gemini-workspace.service
curl -fsS http://127.0.0.1:7676/healthz
```

---

## 7. (Optional) Enable 60-Second Lightweight Stack Guard

```bash
sudo install -m 755 deploy/stack-guard/gemini-stack-guard.py /usr/local/bin/gemini-stack-guard.py
sudo mkdir -p /etc/gemini-stack-guard
sudo cp deploy/stack-guard/stack-guard.example.json /etc/gemini-stack-guard/config.json
# Edit /etc/gemini-stack-guard/config.json with your Tailscale Funnel URL
sudo cp deploy/stack-guard/gemini-stack-guard.service /etc/systemd/system/
sudo cp deploy/stack-guard/gemini-stack-guard.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gemini-stack-guard.timer
```
