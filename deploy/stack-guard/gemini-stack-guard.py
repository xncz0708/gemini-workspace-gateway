#!/usr/bin/env python3
"""Self-healing watchdog for Gemini Workspace Gateway + Tailscale Funnel on WSL2.

Periodically checks:
- Configured systemd HTTP services via stdlib urllib (zero curl spawn)
- Tailscale daemon health (single status call; re-queried only after restart)
- Configured Tailscale Funnel HTTPS port mappings (e.g. :8443 -> 7676)

Restarts are debounced with consecutive failure thresholds and cooldown windows.
State file is written only when state actually changes.
Configure via GEMINI_STACK_GUARD_CONFIG (default: /etc/gemini-stack-guard/config.json).
"""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone

DEFAULT_CONFIG_PATH = pathlib.Path(
    os.environ.get("GEMINI_STACK_GUARD_CONFIG", "/etc/gemini-stack-guard/config.json")
)
STATE_DIR = pathlib.Path(
    os.environ.get("GEMINI_STACK_GUARD_STATE_DIR", "/var/lib/gemini-stack-guard")
)
STATE_FILE = STATE_DIR / "state.json"

TAILSCALE = os.environ.get("TAILSCALE_BIN", "/usr/bin/tailscale")
SYSTEMCTL = os.environ.get("SYSTEMCTL_BIN", "/usr/bin/systemctl")

DEFAULT_CONFIG = {
    "tailscale": {
        "enabled": True,
        "unit": "tailscaled.service",
        "fail_threshold": 2,
        "cooldown": 300,
        "funnel_cooldown": 120,
    },
    "services": [
        {
            "unit": "gemini-workspace.service",
            "health_url": "http://127.0.0.1:7676/healthz",
            "require_ok_json": True,
            "fail_key": "workspace_failures",
            "last_key": "last_workspace_restart",
            "threshold": 2,
            "cooldown": 120,
        }
    ],
    "funnels": [],
}

_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def log(message: str) -> None:
    stamp = datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S%z")
    print(f"{stamp} {message}", flush=True)


def load_config() -> dict:
    if DEFAULT_CONFIG_PATH.is_file():
        try:
            loaded = json.loads(DEFAULT_CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                return loaded
        except Exception as exc:  # noqa: BLE001
            log(f"failed to read {DEFAULT_CONFIG_PATH}: {exc}; falling back to defaults")
    return DEFAULT_CONFIG


def run(command: list[str], timeout: int = 30) -> tuple[int, str, str]:
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return completed.returncode, completed.stdout.strip(), completed.stderr.strip()
    except subprocess.TimeoutExpired:
        return 124, "", f"timeout after {timeout}s: {' '.join(command)}"
    except FileNotFoundError:
        return 127, "", f"not found: {command[0]}"
    except Exception as exc:  # noqa: BLE001
        return 1, "", str(exc)


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(state: dict) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, indent=2, sort_keys=True), encoding="utf-8")


def http_healthy(url: str, require_ok_json: bool = False) -> bool:
    try:
        with _DIRECT_OPENER.open(url, timeout=8) as resp:
            if resp.status != 200:
                return False
            body = resp.read(8192).decode("utf-8", errors="ignore")
            return ('"ok":true' in body) if require_ok_json else True
    except Exception:
        return False


def tailscale_state() -> tuple[dict | None, str]:
    code, stdout, stderr = run([TAILSCALE, "status", "--json"], timeout=20)
    if code != 0:
        return None, stderr or f"exit {code}"
    try:
        return json.loads(stdout), ""
    except json.JSONDecodeError as exc:
        return None, f"invalid json: {exc}"


def tailscale_online(state: dict | None) -> bool:
    if not state or state.get("BackendState") != "Running":
        return False
    return bool((state.get("Self") or {}).get("Online"))


def get_funnel_status() -> str:
    code, stdout, _ = run([TAILSCALE, "funnel", "status"], timeout=20)
    return stdout if code == 0 else ""


def restart_unit(unit: str) -> bool:
    log(f"restarting {unit}")
    code, _, stderr = run([SYSTEMCTL, "restart", unit], timeout=90)
    if code != 0:
        log(f"restart {unit} failed: {stderr or code}")
        return False
    return True


def wait_for_http(url: str, require_ok_json: bool, timeout_seconds: int = 45) -> bool:
    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        if http_healthy(url, require_ok_json):
            return True
        time.sleep(3)
    return False


def wait_for_tailscale(timeout_seconds: int = 75) -> bool:
    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        state, _ = tailscale_state()
        if tailscale_online(state):
            return True
        time.sleep(3)
    return False


def apply_funnel(port: str, target: str, url: str) -> bool:
    log(f"funnel mapping missing ({url}); re-applying")
    code, _, stderr = run(
        [TAILSCALE, "funnel", "--bg", f"--https={port}", target],
        timeout=90,
    )
    if code != 0:
        log(f"funnel apply :{port} failed: {stderr or code}")
        return False
    time.sleep(2)
    ok = url in get_funnel_status()
    log(f"funnel :{port} apply {'succeeded' if ok else 'did not appear in status'}")
    return ok


def check_service(spec: dict, state: dict, now: float, actions: list[str]) -> None:
    unit = spec["unit"]
    url = spec["health_url"]
    req_json = bool(spec.get("require_ok_json", False))
    fail_key = spec.get("fail_key", f"{unit}_failures")
    last_key = spec.get("last_key", f"last_{unit}_restart")
    threshold = int(spec.get("threshold", 2))
    cooldown = int(spec.get("cooldown", 120))

    if http_healthy(url, req_json):
        state[fail_key] = 0
        return

    fails = int(state.get(fail_key, 0)) + 1
    state[fail_key] = fails
    log(f"{unit} health check failed ({fails}/{threshold})")

    if fails < threshold:
        return

    last = float(state.get(last_key, 0))
    if now - last < cooldown:
        log(f"{unit} restart skipped: cooldown active")
        return

    if restart_unit(unit):
        state[last_key] = now
        state[fail_key] = 0
        actions.append(f"restart {unit}")
    if wait_for_http(url, req_json):
        log(f"{unit} is healthy again")
    else:
        log(f"{unit} still unhealthy after restart")


def main() -> int:
    cfg = load_config()
    state = load_state()
    prev_state = dict(state)
    now = time.time()
    actions: list[str] = []

    for spec in cfg.get("services", []):
        check_service(spec, state, now, actions)

    ts_cfg = cfg.get("tailscale", {})
    if ts_cfg.get("enabled", True):
        ts_unit = str(ts_cfg.get("unit", "tailscaled.service"))
        ts_threshold = int(ts_cfg.get("fail_threshold", 2))
        ts_cooldown = int(ts_cfg.get("cooldown", 300))
        funnel_cooldown = int(ts_cfg.get("funnel_cooldown", 120))

        ts_state, ts_error = tailscale_state()
        ts_restarted = False
        if tailscale_online(ts_state):
            state["tailscale_failures"] = 0
        else:
            state["tailscale_failures"] = int(state.get("tailscale_failures", 0)) + 1
            backend = (ts_state or {}).get("BackendState", "unknown")
            log(
                f"tailscale offline ({state['tailscale_failures']}/{ts_threshold}, "
                f"backend={backend}, error={ts_error or 'none'})"
            )

            if state["tailscale_failures"] >= ts_threshold:
                last = float(state.get("last_tailscale_restart", 0))
                if now - last >= ts_cooldown:
                    if restart_unit(ts_unit):
                        state["last_tailscale_restart"] = now
                        state["tailscale_failures"] = 0
                        actions.append(f"restart {ts_unit}")
                        ts_restarted = True
                    if wait_for_tailscale():
                        log("tailscale is online again")
                    else:
                        log("tailscale still offline after restart")
                else:
                    log("tailscale restart skipped: cooldown active")

        funnels = cfg.get("funnels", [])
        if funnels:
            if ts_restarted:
                ts_state, _ = tailscale_state()
            if tailscale_online(ts_state):
                status_txt = get_funnel_status()
                for f in funnels:
                    f_url = str(f["url"])
                    f_port = str(f["port"])
                    f_target = str(f["target"])
                    f_last_key = str(f.get("last_key", f"last_funnel_{f_port}_apply"))
                    if f_url in status_txt:
                        continue
                    last = float(state.get(f_last_key, 0))
                    if now - last >= funnel_cooldown:
                        if apply_funnel(f_port, f_target, f_url):
                            state[f_last_key] = now
                            actions.append(f"apply funnel :{f_port}")
                            status_txt = get_funnel_status()
                    else:
                        log(f"funnel :{f_port} apply skipped: cooldown active")
            else:
                log("funnel check skipped: tailscale offline")

    if state != prev_state:
        save_state(state)
    if actions:
        log("guard complete: " + ", ".join(actions))
    return 0


if __name__ == "__main__":
    sys.exit(main())
