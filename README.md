# Snip

### A familiar Windows-style snipping tool for Linux

[View the repository on GitHub](https://github.com/arminmajerie/snipping)

Snip is a local-first screen capture tool for Linux, inspired by the Windows 11 Snipping Tool. It is designed for people moving from Windows to Linux who want a focused capture workflow that feels familiar:

**shortcut → live overlay → select a region → edit immediately**

Snip is an early open-source project. It is usable today, actively evolving, and intentionally honest about the features that still need platform-specific work.

![MIT License](https://img.shields.io/badge/license-MIT-green.svg)
![Tauri](https://img.shields.io/badge/Tauri-2.x-24c8db.svg)
![SolidJS](https://img.shields.io/badge/SolidJS-1.x-2c4f7c.svg)
![Rust](https://img.shields.io/badge/Rust-backend-orange.svg)

## What Snip can do

- Start a capture with `PrintScreen` or `Super+Shift+S`.
- Show a native live desktop overlay instead of asking you to crop a screenshot of the desktop.
- Capture rectangles, freeform regions, windows, and fullscreen images on the current X11/Cinnamon workflow.
- Record a selected region as an animated GIF, with a configurable frame interval, pause, resume, stop, and cancel controls.
- Open every completed capture directly in the editor.
- Annotate with a pointer, pen, highlighter, line, arrow, rectangle, ellipse, text, crop, and eraser.
- Move and resize editable text objects on the canvas.
- Zoom the editor with the mouse wheel or zoom controls.
- Undo, redo, and reset edits without destroying the original capture.
- Extract text or tables locally with Tesseract.
- Pick colors and display HEX, RGB, and HSL values.
- Copy images or SVG wrappers to the clipboard.
- Save PNG, JPEG, WebP, and GIF files.
- Print or open a capture using the desktop sharing handler.
- Run as a configurable tray application, including optional start-at-login behavior.
- Expose a local Unix-socket MCP control bridge for automation and testing.

## Capture workflow

1. Press `PrintScreen`, `Super+Shift+S`, the tray capture action, or the scissors button.
2. Choose a capture mode and optional delay.
3. Select the area on the live desktop overlay.
4. Snip hides the capture surface before taking the final still image.
5. The result opens immediately in the editor.
6. Annotate, crop, extract text, copy, save, print, or share it.

For GIF capture, select **Video**, choose the frame interval, draw the region, and press **Start**. The selected desktop remains visible through the transparent frame while the controls stay outside the captured region. Press **Stop** to assemble the frames into a GIF and open it in the editor.

## Current status

Snip is a working early release rather than a finished replacement for every desktop environment.

| Area | Status |
| --- | --- |
| Tauri + SolidJS editor | Working |
| X11/Cinnamon live capture overlay | Working |
| Rectangle, freeform, window, and fullscreen capture | Working on the tested X11 workflow |
| GIF region recording | Working on X11; frame interval, pause, resume, stop, and cancel included |
| Annotation, crop, zoom, undo, redo, and reset | Working |
| Local OCR and table extraction | Working when Tesseract language data is installed |
| Clipboard, save, print, and share | Working with the corresponding desktop services available |
| Wayland portal capture | In progress; support varies by compositor and requested mode |
| Packaging and distribution | In progress |

The long-form implementation and acceptance specification is available in [`SnippingTool.md`](SnippingTool.md).

## Architecture

Snip keeps desktop integration in Rust and uses SolidJS for the editor:

```text
Global shortcut / tray
          │
          ▼
Rust + Tauri ── native capture, monitor geometry, clipboard, OCR, GIF encoding
          │
          ▼
Live overlay ── selection and recording controls
          │
          ▼
SolidJS editor ── annotations, crop, history, OCR results, export actions
```

The editor is not used to select a region from a full-desktop bitmap. Capture selection happens through the native desktop path, and the editor receives only the completed result.

## Requirements

The normal development environment needs:

- Linux with an X11 desktop session for the currently tested capture path
- Node.js and `pnpm`
- Rust and Cargo
- Tauri 2 system dependencies for your distribution
- `ffmpeg` for GIF creation
- `tesseract-ocr` plus the language data you want to use for OCR
- A working desktop clipboard, print service, and `xdg-open` handler for those actions

On Debian/Ubuntu-based systems, the optional runtime tools can be installed with:

```bash
sudo apt install ffmpeg tesseract-ocr tesseract-ocr-eng
```

Install additional OCR languages as needed, for example `tesseract-ocr-swe` or `tesseract-ocr-deu`.

## Development

Clone the project, install JavaScript dependencies, and start the Tauri development app:

```bash
git clone https://github.com/arminmajerie/snipping.git
cd snipping
pnpm install
pnpm tauri dev
```

Useful checks:

```bash
pnpm run typecheck
pnpm run build
pnpm run test:e2e
```

Build a production bundle with:

```bash
pnpm tauri build
```

The exact package format and system integration produced by `tauri build` depend on the Linux distribution and installed Tauri prerequisites.

## MCP control bridge

Snip includes an optional local MCP bridge under [`mcp/`](mcp/). It communicates with the running application through a Unix socket; it does not open a TCP listener.

Example configuration:

```json
{
  "mcpServers": {
    "snip": {
      "command": "python3",
      "args": ["/absolute/path/to/SnippingTool/mcp/snip_mcp.py"]
    }
  }
}
```

The bridge can inspect settings, start capture modes, select exact signed global rectangles, control GIF recording, drive editor actions, and save results. See [`mcp/README.md`](mcp/README.md) for the current tool list and socket details.

## Multi-monitor notes

Snip uses signed global desktop coordinates for X11 capture. This matters for setups where monitors are arranged left, above, or below the primary display, and for mixed monitor sizes. The tested development setup includes four monitors.

Wayland support is being developed separately because capture permissions, window selection, freeform selection, and video recording are provided by compositor-specific portal APIs rather than the X11 interfaces.

## Contributing

Issues, testing feedback, platform reports, and pull requests are welcome. Helpful reports include:

- desktop environment and session type (`X11` or `Wayland`)
- distribution and display server details
- monitor arrangement and scaling
- capture mode and exact steps to reproduce
- terminal output or a short screen recording, when available

Please avoid attaching sensitive screenshots or OCR content unless it is safe to share.

## License

Snip is released under the MIT License. See [`LICENSE`](LICENSE).

