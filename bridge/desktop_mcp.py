#!/usr/bin/env python3
"""Lightweight, extensible Windows Desktop MCP stdio bridge for Gemini Workspace Gateway.

Features:
- 14 core desktop I/O tools (screenshot, screen info, window focus/close, mouse, keyboard, clipboard)
- 8 optional lazy-loaded system tools (maximize/minimize, telemetry, notification, settings, brightness, TTS)
- Direct in-memory JPEG screenshot compression via mss + Pillow (preserves exact physical coordinates)
- Plugin hot-discovery from GEMINI_WORKSPACE_BRIDGE_PLUGINS or ./plugins/*.py (register(mcp))
- Zero heavy web frameworks (no FastAPI/Uvicorn); minimal RAM (~30-40 MB) and fast cold start
"""

from __future__ import annotations

import base64
import ctypes
import importlib.util
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from typing import Any

# Ensure stdout stays strictly JSON-RPC; redirect accidental prints to stderr.
_REAL_STDOUT = sys.stdout

# Enable Per-Monitor DPI Awareness on Windows so screenshots, mouse & window rects share 1:1 physical coords.
if sys.platform == "win32":
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass

# Support both mcp 1.x (FastMCP) and mcp 2.x (MCPServer).
try:
    from mcp.server.mcpserver import MCPServer as _BaseMcpServer

    def _create_server(name: str) -> Any:
        return _BaseMcpServer(name=name)
except ImportError:
    from mcp.server.fastmcp import FastMCP as _BaseMcpServer

    def _create_server(name: str) -> Any:
        return _BaseMcpServer(name)


mcp = _create_server("Gemini-Desktop-Bridge")

SCREENSHOT_MAX_WIDTH = int(os.environ.get("DESKTOP_BRIDGE_MAX_WIDTH", "1280"))
SCREENSHOT_JPEG_QUALITY = int(os.environ.get("DESKTOP_BRIDGE_JPEG_QUALITY", "75"))

_HIDDEN_CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0


def _log(msg: str) -> None:
    print(f"[desktop-bridge] {msg}", file=sys.stderr, flush=True)


def _json(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False)


def _pyautogui():
    import pyautogui

    pyautogui.FAILSAFE = False
    return pyautogui


def _run_powershell(script: str, timeout: int = 12) -> tuple[int, str, str]:
    proc = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        capture_output=True,
        text=True,
        timeout=timeout,
        creationflags=_HIDDEN_CREATE_NO_WINDOW,
        check=False,
    )
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip()


# ── Win32 window helpers (lazy-imported pywin32) ─────────────────────────────


def _list_visible_windows() -> list[dict[str, Any]]:
    import win32gui
    import win32process

    windows: list[dict[str, Any]] = []

    def _cb(hwnd: int, _extra: Any) -> None:
        if not win32gui.IsWindowVisible(hwnd):
            return
        title = (win32gui.GetWindowText(hwnd) or "").strip()
        if not title:
            return
        try:
            left, top, right, bottom = win32gui.GetWindowRect(hwnd)
            if right - left <= 0 or bottom - top <= 0:
                return
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            windows.append(
                {
                    "hwnd": hwnd,
                    "title": title,
                    "pid": pid,
                    "rect": {"left": left, "top": top, "right": right, "bottom": bottom},
                }
            )
        except Exception:
            pass

    win32gui.EnumWindows(_cb, None)
    return windows


def _find_window(title_substring: str) -> dict[str, Any] | None:
    needle = title_substring.strip().lower()
    if not needle:
        return None
    for win in _list_visible_windows():
        if needle in win["title"].lower():
            return win
    return None


def _get_process_name(pid: int) -> str:
    if pid <= 0 or sys.platform != "win32":
        return ""
    try:
        import win32api
        import win32con
        import win32process

        handle = win32api.OpenProcess(
            win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid
        )
        try:
            exe = win32process.GetModuleFileNameEx(handle, 0)
            return os.path.basename(exe)
        finally:
            win32api.CloseHandle(handle)
    except Exception:
        return ""


def _capture_jpeg(
    region_left: int = 0,
    region_top: int = 0,
    region_width: int = 0,
    region_height: int = 0,
    annotate_coords: bool = False,
) -> dict[str, Any]:
    import mss
    from PIL import Image, ImageDraw

    with mss.mss() as sct:
        primary = sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]
        if region_width > 0 and region_height > 0:
            box = {
                "left": int(region_left),
                "top": int(region_top),
                "width": int(region_width),
                "height": int(region_height),
            }
        else:
            box = primary
        shot = sct.grab(box)
        img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")

    phys_w, phys_h = img.size

    if annotate_coords:
        draw = ImageDraw.Draw(img)
        step = 200
        for x in range(step, phys_w, step):
            draw.line([(x, 0), (x, phys_h)], fill=(255, 64, 64), width=1)
            draw.text((x + 4, 4), str(x + box["left"]), fill=(255, 255, 0))
        for y in range(step, phys_h, step):
            draw.line([(0, y), (phys_w, y)], fill=(255, 64, 64), width=1)
            draw.text((4, y + 4), str(y + box["top"]), fill=(255, 255, 0))

    comp_w, comp_h = phys_w, phys_h
    if comp_w > SCREENSHOT_MAX_WIDTH:
        comp_h = max(1, round(comp_h * SCREENSHOT_MAX_WIDTH / comp_w))
        comp_w = SCREENSHOT_MAX_WIDTH
        img = img.resize((comp_w, comp_h), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=SCREENSHOT_JPEG_QUALITY, optimize=True)
    jpeg_bytes = buf.getvalue()

    return {
        "status": "ok",
        "width": phys_w,
        "height": phys_h,
        "compressed_width": comp_w,
        "compressed_height": comp_h,
        "image_format": "image/jpeg",
        "compressed_bytes": len(jpeg_bytes),
        "image_b64": base64.b64encode(jpeg_bytes).decode("ascii"),
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "note": (
            f"Captured directly as JPEG ({comp_w}x{comp_h}, {round(len(jpeg_bytes) / 1024)} KB). "
            "Mouse actions still use physical screen coordinates (width/height/screen_resolution)."
        ),
    }


def _send_unicode_text_win32(text: str) -> None:
    """Type arbitrary Unicode text via Win32 SendInput without touching clipboard."""
    INPUT_KEYBOARD = 1
    KEYEVENTF_UNICODE = 0x0004
    KEYEVENTF_KEYUP = 0x0002

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [
            ("wVk", ctypes.c_ushort),
            ("wScan", ctypes.c_ushort),
            ("dwFlags", ctypes.c_ulong),
            ("time", ctypes.c_ulong),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ("dx", ctypes.c_long),
            ("dy", ctypes.c_long),
            ("mouseData", ctypes.c_ulong),
            ("dwFlags", ctypes.c_ulong),
            ("time", ctypes.c_ulong),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    class _INPUT_UNION(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", ctypes.c_ulong), ("union", _INPUT_UNION)]

    extra = ctypes.c_ulong(0)
    send_input = ctypes.windll.user32.SendInput
    for ch in text:
        if ch == "\n":
            _pyautogui().press("enter")
            continue
        if ch == "\t":
            _pyautogui().press("tab")
            continue
        # Emit UTF-16 code units (handles BMP and surrogate pairs cleanly).
        raw = ch.encode("utf-16-le")
        for i in range(0, len(raw), 2):
            unit = raw[i] | (raw[i + 1] << 8)
            down = INPUT(
                type=INPUT_KEYBOARD,
                union=_INPUT_UNION(
                    ki=KEYBDINPUT(0, unit, KEYEVENTF_UNICODE, 0, ctypes.pointer(extra))
                ),
            )
            up = INPUT(
                type=INPUT_KEYBOARD,
                union=_INPUT_UNION(
                    ki=KEYBDINPUT(
                        0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, 0, ctypes.pointer(extra)
                    )
                ),
            )
            arr = (INPUT * 2)(down, up)
            send_input(2, ctypes.byref(arr), ctypes.sizeof(INPUT))


# ══════════════════════════════════════════════════════════════════════════════
# 14 CORE DESKTOP I/O TOOLS (exposed by default)
# ══════════════════════════════════════════════════════════════════════════════


@mcp.tool()
def take_screenshot(
    region_left: int = 0,
    region_top: int = 0,
    region_width: int = 0,
    region_height: int = 0,
    annotate_coords: bool = False,
) -> str:
    """Capture the full desktop screen (or a region) directly as a compressed JPEG base64 payload."""
    try:
        return _json(_capture_jpeg(region_left, region_top, region_width, region_height, annotate_coords))
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def get_screen_info() -> str:
    """Get the current physical screen resolution and mouse cursor position."""
    try:
        pag = _pyautogui()
        w, h = pag.size()
        mx, my = pag.position()
        return _json(
            {
                "status": "ok",
                "screen_width": int(w),
                "screen_height": int(h),
                "mouse_x": int(mx),
                "mouse_y": int(my),
            }
        )
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def get_active_window() -> str:
    """Return title, process name, PID, and bounding box of the currently active foreground window."""
    try:
        import win32gui
        import win32process

        hwnd = win32gui.GetForegroundWindow()
        title = win32gui.GetWindowText(hwnd) or ""
        left, top, right, bottom = win32gui.GetWindowRect(hwnd)
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        return _json(
            {
                "status": "ok",
                "hwnd": hwnd,
                "title": title,
                "pid": pid,
                "process": _get_process_name(pid),
                "rect": {"left": left, "top": top, "right": right, "bottom": bottom},
            }
        )
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def focus_window(title_substring: str) -> str:
    """Bring an open window matching title_substring to the foreground and restore it if minimized."""
    try:
        import win32con
        import win32gui

        win = _find_window(title_substring)
        if not win:
            return _json({"status": "error", "error": f"No visible window matching {title_substring!r}"})
        hwnd = win["hwnd"]
        if win32gui.IsIconic(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        try:
            win32gui.SetForegroundWindow(hwnd)
        except Exception:
            # Work around Windows foreground lock via brief Alt press
            _pyautogui().press("alt")
            win32gui.SetForegroundWindow(hwnd)
        return _json({"status": "ok", "focused": win["title"], "hwnd": hwnd})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def click_mouse(
    x: int = -1,
    y: int = -1,
    button: str = "left",
    clicks: int = 1,
    interval: float = 0.1,
) -> str:
    """Click the mouse at (x, y), or current position when x/y < 0. Supports left/right/middle and multi-click."""
    try:
        pag = _pyautogui()
        btn = button if button in ("left", "right", "middle") else "left"
        if x >= 0 and y >= 0:
            pag.click(x=int(x), y=int(y), clicks=int(clicks), interval=float(interval), button=btn)
            px, py = int(x), int(y)
        else:
            pag.click(clicks=int(clicks), interval=float(interval), button=btn)
            px, py = pag.position()
        return _json({"status": "ok", "x": int(px), "y": int(py), "button": btn, "clicks": int(clicks)})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def move_mouse(x: int, y: int, duration: float = 0.3) -> str:
    """Move the mouse cursor to physical screen pixel coordinates (x, y)."""
    try:
        pag = _pyautogui()
        pag.moveTo(int(x), int(y), duration=max(0.0, float(duration)))
        return _json({"status": "ok", "x": int(x), "y": int(y)})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def type_text(text: str, interval: float = 0.05) -> str:
    """Type text at the current keyboard focus. Supports both ASCII and Unicode (e.g. Chinese)."""
    try:
        if all(32 <= ord(c) < 127 or c in "\n\t" for c in text):
            _pyautogui().write(text, interval=max(0.0, float(interval)))
        elif sys.platform == "win32":
            _send_unicode_text_win32(text)
        else:
            _pyautogui().write(text, interval=max(0.0, float(interval)))
        return _json({"status": "ok", "length": len(text)})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def press_key(key: str, presses: int = 1, interval: float = 0.1) -> str:
    """Press a keyboard key (e.g. 'enter', 'escape') or '+'-joined hotkey combo (e.g. 'ctrl+c', 'alt+tab')."""
    try:
        pag = _pyautogui()
        raw = key.strip().lower()
        parts = [p.strip() for p in raw.split("+") if p.strip()]
        count = max(1, int(presses))
        gap = max(0.0, float(interval))
        if len(parts) > 1:
            for i in range(count):
                pag.hotkey(*parts)
                if i + 1 < count and gap > 0:
                    time.sleep(gap)
        elif len(parts) == 1:
            pag.press(parts[0], presses=count, interval=gap)
        else:
            return _json({"status": "error", "error": "key must not be empty"})
        return _json({"status": "ok", "key": raw, "presses": count})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def read_clipboard() -> str:
    """Read the text currently stored in the Windows clipboard."""
    try:
        import win32clipboard
        import win32con

        win32clipboard.OpenClipboard()
        try:
            if win32clipboard.IsClipboardFormatAvailable(win32con.CF_UNICODETEXT):
                data = win32clipboard.GetClipboardData(win32con.CF_UNICODETEXT)
            else:
                data = ""
        finally:
            win32clipboard.CloseClipboard()
        return _json({"status": "ok", "text": data})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def copy_to_clipboard(text: str) -> str:
    """Copy text directly into the Windows clipboard."""
    try:
        import win32clipboard
        import win32con

        win32clipboard.OpenClipboard()
        try:
            win32clipboard.EmptyClipboard()
            win32clipboard.SetClipboardData(win32con.CF_UNICODETEXT, text)
        finally:
            win32clipboard.CloseClipboard()
        return _json({"status": "ok", "length": len(text)})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def scroll_screen(x: int, y: int, clicks: int = 3, direction: str = "down") -> str:
    """Scroll the mouse wheel at (x, y). direction is 'up' or 'down'."""
    try:
        pag = _pyautogui()
        mag = abs(int(clicks))
        amount = mag * 120 if direction.strip().lower() == "up" else -mag * 120
        pag.scroll(amount, x=int(x), y=int(y))
        return _json({"status": "ok", "x": int(x), "y": int(y), "clicks": mag, "direction": direction})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def drag_mouse(
    from_x: int,
    from_y: int,
    to_x: int,
    to_y: int,
    duration: float = 0.5,
    button: str = "left",
) -> str:
    """Click and drag the mouse from (from_x, from_y) to (to_x, to_y)."""
    try:
        pag = _pyautogui()
        btn = button if button in ("left", "right", "middle") else "left"
        pag.moveTo(int(from_x), int(from_y))
        pag.dragTo(int(to_x), int(to_y), duration=max(0.0, float(duration)), button=btn)
        return _json(
            {
                "status": "ok",
                "from": [int(from_x), int(from_y)],
                "to": [int(to_x), int(to_y)],
                "button": btn,
            }
        )
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def close_window(title_substring: str) -> str:
    """Gracefully close an open window matching title_substring (sends WM_CLOSE)."""
    try:
        import win32con
        import win32gui

        win = _find_window(title_substring)
        if not win:
            return _json({"status": "error", "error": f"No visible window matching {title_substring!r}"})
        win32gui.PostMessage(win["hwnd"], win32con.WM_CLOSE, 0, 0)
        return _json({"status": "ok", "closed": win["title"], "hwnd": win["hwnd"]})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def inspect_desktop_overview(include_screenshot: bool = True) -> str:
    """Return screen resolution, mouse coordinates, open windows list, active window, and optional compressed JPEG screenshot."""
    try:
        pag = _pyautogui()
        w, h = pag.size()
        mx, my = pag.position()
        windows = _list_visible_windows()
        active = json.loads(get_active_window())
        payload: dict[str, Any] = {
            "status": "ok",
            "width": int(w),
            "height": int(h),
            "screen_resolution": {"width": int(w), "height": int(h)},
            "mouse_position": {"x": int(mx), "y": int(my)},
            "active_window": active,
            "open_windows": [{"title": item["title"], "pid": item["pid"], "rect": item["rect"]} for item in windows[:40]],
        }
        if include_screenshot:
            shot = _capture_jpeg()
            payload.update(
                {
                    "compressed_width": shot["compressed_width"],
                    "compressed_height": shot["compressed_height"],
                    "image_format": shot["image_format"],
                    "compressed_bytes": shot["compressed_bytes"],
                    "image_b64": shot["image_b64"],
                    "note": shot["note"],
                }
            )
        return _json(payload)
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


# ══════════════════════════════════════════════════════════════════════════════
# 8 OPTIONAL LAZY-LOADED SYSTEM TOOLS (uncomment in mcp_backends.json to enable)
# ══════════════════════════════════════════════════════════════════════════════


@mcp.tool()
def maximize_window(title_substring: str) -> str:
    """Maximize an open window matching title_substring."""
    try:
        import win32con
        import win32gui

        win = _find_window(title_substring)
        if not win:
            return _json({"status": "error", "error": f"No visible window matching {title_substring!r}"})
        win32gui.ShowWindow(win["hwnd"], win32con.SW_MAXIMIZE)
        return _json({"status": "ok", "maximized": win["title"]})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def minimize_window(title_substring: str) -> str:
    """Minimize an open window matching title_substring."""
    try:
        import win32con
        import win32gui

        win = _find_window(title_substring)
        if not win:
            return _json({"status": "error", "error": f"No visible window matching {title_substring!r}"})
        win32gui.ShowWindow(win["hwnd"], win32con.SW_MINIMIZE)
        return _json({"status": "ok", "minimized": win["title"]})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def get_system_telemetry() -> str:
    """Return Windows memory, battery, and system drive usage using lightweight Win32 APIs."""
    try:
        info: dict[str, Any] = {"status": "ok"}

        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        mem = MEMORYSTATUSEX()
        mem.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(mem)):
            info["memory"] = {
                "percent": mem.dwMemoryLoad,
                "total_gb": round(mem.ullTotalPhys / (1024**3), 2),
                "available_gb": round(mem.ullAvailPhys / (1024**3), 2),
            }

        class SYSTEM_POWER_STATUS(ctypes.Structure):
            _fields_ = [
                ("ACLineStatus", ctypes.c_byte),
                ("BatteryFlag", ctypes.c_byte),
                ("BatteryLifePercent", ctypes.c_byte),
                ("SystemStatusFlag", ctypes.c_byte),
                ("BatteryLifeTime", ctypes.c_ulong),
                ("BatteryFullLifeTime", ctypes.c_ulong),
            ]

        pwr = SYSTEM_POWER_STATUS()
        if ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(pwr)):
            info["battery"] = {
                "ac_plugged": pwr.ACLineStatus == 1,
                "percent": None if pwr.BatteryLifePercent == 255 else int(pwr.BatteryLifePercent),
            }

        disk = shutil.disk_usage(os.environ.get("SystemDrive", "C:") + "\\")
        info["system_disk"] = {
            "total_gb": round(disk.total / (1024**3), 2),
            "free_gb": round(disk.free / (1024**3), 2),
        }
        return _json(info)
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def show_desktop_notification(title: str, message: str) -> str:
    """Display a native Windows balloon/toast desktop notification."""
    try:
        safe_title = title.replace("'", "''")[:120]
        safe_msg = message.replace("'", "''")[:300]
        ps = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$n = New-Object System.Windows.Forms.NotifyIcon; "
            "$n.Icon = [System.Drawing.SystemIcons]::Information; "
            "$n.Visible = $true; "
            f"$n.ShowBalloonTip(5000, '{safe_title}', '{safe_msg}', [System.Windows.Forms.ToolTipIcon]::Info); "
            "Start-Sleep -Milliseconds 300; $n.Dispose()"
        )
        code, _, err = _run_powershell(ps, timeout=10)
        if code != 0:
            return _json({"status": "error", "error": err or f"exit {code}"})
        return _json({"status": "ok", "title": title})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def open_system_setting(setting_name: str) -> str:
    """Open an allowlisted Windows Settings page (display, sound, battery, power, bluetooth, wifi, network, apps, storage, windowsupdate)."""
    settings_map = {
        "display": "ms-settings:display",
        "nightlight": "ms-settings:nightlight",
        "sound": "ms-settings:sound",
        "volume": "ms-settings:sound",
        "battery": "ms-settings:batterysaver",
        "power": "ms-settings:powersleep",
        "bluetooth": "ms-settings:bluetooth",
        "wifi": "ms-settings:network-wifi",
        "network": "ms-settings:network-status",
        "notifications": "ms-settings:notifications",
        "apps": "ms-settings:appsfeatures",
        "storage": "ms-settings:storagesense",
        "windowsupdate": "ms-settings:windowsupdate",
    }
    uri = settings_map.get(setting_name.strip().lower())
    if not uri:
        return _json({"status": "error", "error": f"Unsupported setting_name: {setting_name}"})
    try:
        os.startfile(uri)
        return _json({"status": "ok", "opened": uri})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


@mcp.tool()
def get_screen_brightness() -> str:
    """Read laptop internal display brightness (0-100%) via WMI."""
    code, out, err = _run_powershell(
        "(Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightness).CurrentBrightness"
    )
    if code == 0 and out.isdigit():
        return _json({"status": "ok", "brightness": int(out)})
    return _json({"status": "error", "error": err or out or "WMI brightness unavailable"})


@mcp.tool()
def set_screen_brightness(level: int) -> str:
    """Set laptop internal display brightness (0-100%) via WMI."""
    clamped = max(0, min(100, int(level)))
    code, _, err = _run_powershell(
        f"(Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightnessMethods) | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{{Timeout=1; Brightness={clamped}}} | Out-Null"
    )
    if code == 0:
        return _json({"status": "ok", "brightness": clamped})
    return _json({"status": "error", "error": err or "WMI brightness update failed"})


@mcp.tool()
def speak_to_user(text: str, rate: int = 0) -> str:
    """Speak text aloud using Windows SAPI5 voice (rate -10 to 10)."""
    try:
        clamped_rate = max(-10, min(10, int(rate)))
        safe_text = text.replace("'", "''")[:500]
        ps = (
            "Add-Type -AssemblyName System.Speech; "
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            f"$s.Rate = {clamped_rate}; $s.Speak('{safe_text}')"
        )
        code, _, err = _run_powershell(ps, timeout=30)
        if code != 0:
            return _json({"status": "error", "error": err or f"exit {code}"})
        return _json({"status": "ok", "spoken_chars": len(text)})
    except Exception as exc:
        return _json({"status": "error", "error": str(exc)})


# ══════════════════════════════════════════════════════════════════════════════
# PLUGIN HOT-DISCOVERY
# ══════════════════════════════════════════════════════════════════════════════


def _load_plugins(extra_dirs: list[str] | None = None) -> None:
    raw_dirs = os.environ.get("GEMINI_WORKSPACE_BRIDGE_PLUGINS", "").strip()
    dirs: list[pathlib.Path] = []
    for item in extra_dirs or []:
        if item.strip():
            dirs.append(pathlib.Path(item.strip()))
    if raw_dirs:
        for item in raw_dirs.split(os.pathsep):
            if item.strip():
                dirs.append(pathlib.Path(item.strip()))
    default_dir = pathlib.Path(__file__).resolve().parent / "plugins"
    if default_dir not in dirs:
        dirs.append(default_dir)

    seen: set[pathlib.Path] = set()
    for plugin_dir in dirs:
        resolved = plugin_dir.resolve()
        if resolved in seen or not resolved.is_dir():
            continue
        seen.add(resolved)
        for py_file in sorted(resolved.glob("*.py")):
            if py_file.name.startswith("_"):
                continue
            try:
                spec = importlib.util.spec_from_file_location(f"desktop_plugin_{py_file.stem}", py_file)
                if not spec or not spec.loader:
                    continue
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                reg = getattr(mod, "register", None)
                if callable(reg):
                    reg(mcp)
                    _log(f"loaded plugin: {py_file.name}")
            except Exception as exc:
                _log(f"plugin {py_file.name} failed to load: {exc}")


def _parse_plugin_dirs(argv: list[str]) -> list[str]:
    found: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--plugins-dir" and i + 1 < len(argv):
            found.append(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--plugins-dir="):
            found.append(arg.split("=", 1)[1])
        i += 1
    return found


if __name__ == "__main__":
    _load_plugins(_parse_plugin_dirs(sys.argv[1:]))
    mcp.run(transport="stdio")
