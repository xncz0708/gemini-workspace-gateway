# WSL2 + Windows Deployment Guide

This guide walks through setting up **Gemini Workspace Gateway** on Windows 11 + WSL2 (Ubuntu) with Tailscale Funnel, optional Windows desktop GUI control, optional Antigravity CLI dispatch, and systemd auto-recovery.

---

## 1. Install Gateway Dependencies in WSL2

Make sure systemd is enabled in `/etc/wsl.conf`:

```ini
[boot]
systemd=true
```

Install Node.js `>= 22.19` and `pnpm`, then clone and build:

```bash
git clone https://github.com/xncz0708/gemini-workspace-gateway.git
cd gemini-workspace-gateway
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

---

## 2. Expose HTTPS with Tailscale Funnel

Install Tailscale inside WSL2, log in, and expose local port `7676` on HTTPS port `8443` (or `443`):

```bash
sudo tailscale up
tailscale funnel --bg --https=8443 7676
tailscale funnel status
```

Initialize the gateway config using your Tailscale FQDN:

```bash
./bin/gemini-workspace.js init --public-url https://your-machine.your-tailnet.ts.net:8443
./bin/gemini-workspace.js doctor
```

This creates:
- `~/.gemini-workspace/config.jsonc`
- `~/.gemini-workspace/auth.json` (contains your generated `ownerToken` — keep private!)

---

## 3. (Optional) Connect Windows Desktop GUI Bridge

1. On Windows, clone [`nandhakumar-murugan/gemini-antigravity-bridge`](https://github.com/nandhakumar-murugan/gemini-antigravity-bridge) (Apache-2.0) and create its Python virtual environment:
   ```powershell
   git clone https://github.com/nandhakumar-murugan/gemini-antigravity-bridge.git C:\tools\gemini-antigravity-bridge
   cd C:\tools\gemini-antigravity-bridge
   python -m venv .venv
   .\.venv\Scripts\pip install -r requirements.txt
   ```
2. Copy the backend config template in WSL2:
   ```bash
   cp config/mcp_backends.example.json ~/.gemini-workspace/mcp_backends.json
   ```
3. Edit `~/.gemini-workspace/mcp_backends.json` and update `command`, `args`, and `cwd` to match your Windows clone path (e.g. `/mnt/c/tools/gemini-antigravity-bridge/.venv/Scripts/python.exe` and `C:\\tools\\gemini-antigravity-bridge\\server.py`).
4. Verify tool accounting:
   ```bash
   node scripts/check-accounting.mjs ~/.gemini-workspace/mcp_backends.json
   ```

---

## 4. (Optional) Configure Antigravity CLI Dispatch & Pandoc

Create `~/.gemini-workspace/gateway.env` from `.env.example`:

```bash
cp .env.example ~/.gemini-workspace/gateway.env
```

Set the paths for your machine (use a Windows-backed `/mnt/<drive>/...` path for `GEMINI_WORKSPACE_AGY_TMP` so Windows `agy.exe` can read spilled prompts and converted `.docx` files):

```env
GEMINI_WORKSPACE_AGY_EXE=/mnt/c/Users/<YOUR_WINDOWS_USER>/AppData/Local/agy/bin/agy.exe
GEMINI_WORKSPACE_AGY_PANDOC=pandoc
GEMINI_WORKSPACE_AGY_TMP=/mnt/d/temp/agy-tmp
GEMINI_WORKSPACE_IMAGE_PYTHON=/mnt/c/tools/gemini-antigravity-bridge/.venv/Scripts/python.exe
```

Ensure your Antigravity CLI read-only allow-list (`~/.gemini/antigravity-cli/settings.json` on Windows) permits read tools such as `read_file(*)`, `list_directory(*)`, `search_files(*)`, `grep_search(*)`.

---

## 5. Sync Runtime to WSL Native ext4 & Enable systemd

Mirror the compiled build to `~/gs-runtime` for fast startup:

```bash
bash scripts/sync-runtime.sh
```

Install the systemd unit:

```bash
sed "s/<YOUR_LINUX_USER>/$(id -un)/g" deploy/gemini-workspace.service.example \
  | sudo tee /etc/systemd/system/gemini-workspace.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now gemini-workspace.service
curl -fsS http://127.0.0.1:7676/healthz
```

---

## 6. (Optional) Enable 30-Second Self-Healing Stack Guard

```bash
sudo install -m 755 deploy/stack-guard/gemini-stack-guard.py /usr/local/bin/gemini-stack-guard.py
sudo mkdir -p /etc/gemini-stack-guard
sudo cp deploy/stack-guard/stack-guard.example.json /etc/gemini-stack-guard/config.json
# Edit /etc/gemini-stack-guard/config.json and replace your Tailscale Funnel URL
sudo cp deploy/stack-guard/gemini-stack-guard.service /etc/systemd/system/
sudo cp deploy/stack-guard/gemini-stack-guard.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gemini-stack-guard.timer
```

---

## 7. Register in Google Gemini Web

1. Open `https://gemini.google.com/customize/connectors` -> **+ Custom**.
2. Set MCP Server URL to `https://your-machine.your-tailnet.ts.net:8443/mcp` (leave Client ID / Secret blank).
3. Approve the OAuth screen using `ownerToken` from `~/.gemini-workspace/auth.json`.
4. To run an automated local verification without OAuth:
   ```bash
   node scripts/acceptance-v3.mjs
   ```
