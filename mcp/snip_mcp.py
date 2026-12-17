#!/usr/bin/env python3
"""MCP stdio bridge for a running Snip instance.

The Tauri process owns the actual capture/settings backend. This small bridge
keeps the MCP transport independent from the GUI and forwards tool calls over
Snip's authenticated-by-local-filesystem Unix socket.
"""
import json
import os
import socket
import sys

SOCKET = os.environ.get("SNIP_SOCKET", "/tmp/snip.sock")

TOOLS = [
    {"name": "get_state", "description": "Read Snip window, tray, shortcut, and startup state.", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "set_setting", "description": "Change a Snip setting. Persistent keys: close_to_tray, start_at_login, capture_shortcut. Live editor keys: capture_mode, delay_seconds, gif_interval_ms, gif_scale, color, brush_size.", "inputSchema": {"type": "object", "required": ["key", "value"], "properties": {"key": {"type": "string"}, "value": {}}}},
    {"name": "window_control", "description": "Control Snip: show, open_app, hide_to_tray, close, quit, or open_settings.", "inputSchema": {"type": "object", "required": ["action"], "properties": {"action": {"type": "string", "enum": ["show", "open_app", "hide_to_tray", "close", "quit", "open_settings"]}}}},
    {"name": "start_capture", "description": "Start native capture. Modes: rectangle, freeform, window, fullscreen, video.", "inputSchema": {"type": "object", "properties": {"mode": {"type": "string"}, "delay_seconds": {"type": "integer", "minimum": 0}, "interval_ms": {"type": "integer", "minimum": 10}}}},
    {"name": "capture_rectangle", "description": "Capture an exact physical X11 rectangle immediately, copy it, and open it in Snip. Coordinates are global desktop coordinates and may be negative.", "inputSchema": {"type": "object", "required": ["x", "y", "width", "height"], "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}, "width": {"type": "integer", "minimum": 4}, "height": {"type": "integer", "minimum": 4}}}},
    {"name": "start_gif_recording", "description": "Record a selected global rectangle with FFmpeg until stop_gif_recording is called.", "inputSchema": {"type": "object", "required": ["x", "y", "width", "height"], "properties": {"x": {"type": "integer"}, "y": {"type": "integer"}, "width": {"type": "integer", "minimum": 8}, "height": {"type": "integer", "minimum": 8}, "interval_ms": {"type": "integer", "minimum": 10}}}},
    {"name": "pause_gif_recording", "description": "Pause or resume GIF recording.", "inputSchema": {"type": "object", "properties": {"paused": {"type": "boolean"}}}},
    {"name": "stop_gif_recording", "description": "Stop GIF recording, encode the GIF, and open it in the editor.", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "save_gif", "description": "Save the most recently completed GIF directly to a filesystem path.", "inputSchema": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}}}},
    {"name": "cancel_capture", "description": "Cancel an active selection or pending capture.", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "ui_action", "description": "Ask the editor to perform a named action: copy, undo, redo, reset, extract_text, extract_table, print, share, save_to_path, open_settings, close_settings, or set_tool.", "inputSchema": {"type": "object", "required": ["action"], "properties": {"action": {"type": "string"}, "path": {"type": "string"}, "tool": {"type": "string"}}}},
]

def forward(name, arguments):
    request = {"jsonrpc": "2.0", "id": 1, "method": "control", "params": {"name": name, "arguments": arguments}}
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(120)
        sock.connect(SOCKET)
        sock.sendall((json.dumps(request) + "\n").encode())
        line = b""
        while not line.endswith(b"\n"):
            chunk = sock.recv(65536)
            if not chunk:
                break
            line += chunk
    response = json.loads(line.decode())
    if "error" in response:
        raise RuntimeError(response["error"].get("message", "Snip control error"))
    return response.get("result", {})

def reply(request_id, result=None, error=None):
    out = {"jsonrpc": "2.0", "id": request_id}
    if error is not None:
        out["error"] = {"code": -32000, "message": str(error)}
    else:
        out["result"] = result
    print(json.dumps(out), flush=True)

for line in sys.stdin:
    try:
        request = json.loads(line)
        request_id = request.get("id")
        method = request.get("method")
        if method == "initialize":
            reply(request_id, {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}, "serverInfo": {"name": "snip", "version": "0.1.0"}})
        elif method == "notifications/initialized":
            continue
        elif method == "tools/list":
            reply(request_id, {"tools": TOOLS})
        elif method == "tools/call":
            params = request.get("params", {})
            result = forward(params.get("name", ""), params.get("arguments", {}))
            reply(request_id, result)
        else:
            reply(request_id, error=f"Unsupported MCP method: {method}")
    except Exception as exc:
        reply(locals().get("request_id"), error=exc)
