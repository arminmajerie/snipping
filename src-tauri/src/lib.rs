use arboard::Clipboard;
use ashpd::desktop::{Color, screenshot::{AvailableTargets, Screenshot}};
use base64::{engine::general_purpose::STANDARD,Engine};
use image::{imageops, ImageBuffer, ImageEncoder, ImageReader, Rgba};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri::{image::Image as TauriImage, menu::{MenuBuilder, MenuEvent, MenuItem}, tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent}};
use tauri_plugin_global_shortcut::GlobalShortcutExt;
use tauri_plugin_global_shortcut::ShortcutState;
use xcap::{Monitor, Window};
use x11rb::{connection::Connection, protocol::{render, render::ConnectionExt as RenderConnectionExt, xproto::{self, ConnectionExt as _}}, rust_connection::RustConnection, CURRENT_TIME, NONE};
use std::{fs,io::{BufRead,BufReader,Cursor,Write},path::{Path,PathBuf},process::{Child,ChildStdin,Command,Stdio},sync::{atomic::{AtomicBool,Ordering},Arc,Mutex,OnceLock},thread::{self,JoinHandle},time::Duration};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};

#[derive(Clone, Serialize)]
struct CapturePayload { data_url: String, x: i32, y: i32, width: u32, height: u32, mode: String, windows: Vec<WindowBox>, interval_ms: u64 }
#[derive(Clone, Serialize)]
struct WindowBox { x: i32, y: i32, width: u32, height: u32, title: String }
struct ActiveRecording { stop: Arc<AtomicBool>, paused: Arc<AtomicBool>, input: Arc<Mutex<Option<ChildStdin>>>, join: JoinHandle<()> }
enum NativeSelection { Rectangle(i32, i32, u32, u32), Freeform(Vec<(i32, i32)>), Window(i32, i32, u32, u32) }
static RECORDING: OnceLock<Mutex<Option<ActiveRecording>>> = OnceLock::new();
static PENDING_CAPTURE: OnceLock<Mutex<Option<CapturePayload>>> = OnceLock::new();
static CLOSE_TO_TRAY: OnceLock<AtomicBool> = OnceLock::new();
static CAPTURE_SHORTCUT: OnceLock<Mutex<String>> = OnceLock::new();
static TRAY_ICON: OnceLock<Mutex<Option<TrayIcon>>> = OnceLock::new();
static LAST_GIF: OnceLock<Mutex<Option<Vec<u8>>>> = OnceLock::new();
static RECORDING_GENERATION: OnceLock<std::sync::atomic::AtomicU64> = OnceLock::new();
static CAPTURE_MODE: OnceLock<Mutex<String>> = OnceLock::new();
const DEFAULT_GIF_INTERVAL_MS: u64 = 500;
fn recording_slot() -> &'static Mutex<Option<ActiveRecording>> { RECORDING.get_or_init(|| Mutex::new(None)) }
fn pending_capture() -> &'static Mutex<Option<CapturePayload>> { PENDING_CAPTURE.get_or_init(|| Mutex::new(None)) }
fn close_to_tray() -> &'static AtomicBool { CLOSE_TO_TRAY.get_or_init(|| AtomicBool::new(false)) }
fn capture_shortcut() -> &'static Mutex<String> { CAPTURE_SHORTCUT.get_or_init(|| Mutex::new("super+shift+s".into())) }
fn tray_icon_handle() -> &'static Mutex<Option<TrayIcon>> { TRAY_ICON.get_or_init(|| Mutex::new(None)) }
fn last_gif() -> &'static Mutex<Option<Vec<u8>>> { LAST_GIF.get_or_init(|| Mutex::new(None)) }
fn recording_generation() -> &'static std::sync::atomic::AtomicU64 { RECORDING_GENERATION.get_or_init(|| std::sync::atomic::AtomicU64::new(0)) }
fn capture_mode_state() -> &'static Mutex<String> { CAPTURE_MODE.get_or_init(|| Mutex::new("rectangle".into())) }
fn gif_interval_ms(value: u64) -> u64 { if value == 0 { DEFAULT_GIF_INTERVAL_MS } else { value.clamp(10, 60_000) } }
fn gif_dimensions(width: u32, height: u32) -> Result<(u16, u16), String> {
    if width < 8 || height < 8 { return Err("GIF selection is too small".into()); }
    if width > u16::MAX as u32 || height > u16::MAX as u32 { return Err("GIF selection is too large".into()); }
    Ok((width as u16, height as u16))
}

#[cfg(unix)]
fn control_socket_path() -> PathBuf {
    // /run/user/<uid> is commonly mode 0700, which prevents a separately
    // launched local agent from connecting. The socket is protected by its
    // filesystem mode and carries no credentials or network exposure.
    std::env::var_os("SNIP_SOCKET_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("snip.sock"))
}

#[cfg(unix)]
fn control_reply(stream: &mut UnixStream, id: &serde_json::Value, result: serde_json::Value) {
    let response = serde_json::json!({"jsonrpc":"2.0", "id":id, "result":result});
    let _ = writeln!(stream, "{}", response);
}

#[cfg(unix)]
fn control_error(stream: &mut UnixStream, id: &serde_json::Value, message: impl Into<String>) {
    let response = serde_json::json!({"jsonrpc":"2.0", "id":id, "error":{"code":-32000,"message":message.into()}});
    let _ = writeln!(stream, "{}", response);
}

#[cfg(unix)]
fn control_text(value: serde_json::Value) -> serde_json::Value {
    serde_json::json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value})
}

#[cfg(unix)]
fn handle_control_call(app: &AppHandle, name: &str, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    match name {
        "get_state" => Ok(serde_json::json!({
            "main_window_visible": app.get_webview_window("main").map(|w| w.is_visible().unwrap_or(false)).unwrap_or(false),
            "overlay_visible": app.get_webview_window("overlay").map(|w| w.is_visible().unwrap_or(false)).unwrap_or(false),
            "close_to_tray": get_close_to_tray()?,
            "start_at_login": get_autostart()?,
            "capture_shortcut": get_capture_shortcut()?,
            "capture_mode": capture_mode_state().lock().map_err(|_| "capture mode unavailable")?.clone(),
            "pending_video_rect": pending_capture().lock().map_err(|_| "capture state unavailable")?.as_ref().filter(|capture| capture.mode == "video").map(|capture| serde_json::json!({"x":capture.x,"y":capture.y,"width":capture.width,"height":capture.height}))
        })),
        "set_setting" => {
            let key = args.get("key").and_then(|v| v.as_str()).ok_or("setting key is required")?;
            match key {
                "close_to_tray" => set_close_to_tray(args.get("value").and_then(|v| v.as_bool()).ok_or("value must be boolean")?)?,
                "start_at_login" => set_autostart(args.get("value").and_then(|v| v.as_bool()).ok_or("value must be boolean")?)?,
                "capture_shortcut" => set_capture_shortcut(app.clone(), args.get("value").and_then(|v| v.as_str()).ok_or("value must be a shortcut string")?.into())?,
                "capture_mode" | "delay_seconds" | "gif_interval_ms" | "gif_scale" | "color" | "brush_size" => {
                    if key == "capture_mode" { if let Some(mode) = args.get("value").and_then(|v| v.as_str()) { *capture_mode_state().lock().map_err(|_| "capture mode unavailable")? = mode.to_string(); } }
                    let _ = app.emit_to("main", "mcp-ui-setting", serde_json::json!({"key":key,"value":args.get("value").cloned().unwrap_or(serde_json::Value::Null)}));
                },
                _ => return Err(format!("unsupported setting: {key}")),
            }
            Ok(serde_json::json!({"key":key,"value":args.get("value").cloned().unwrap_or(serde_json::Value::Null)}))
        },
        "window_control" => {
            match args.get("action").and_then(|v| v.as_str()).ok_or("window action is required")? {
                "show" | "open_app" => restore_editor(app),
                "hide_to_tray" => if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; },
                "close" => if close_to_tray().load(Ordering::Relaxed) { if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; } } else { app.exit(0); },
                "quit" => app.exit(0),
                "open_settings" => { let _ = app.emit_to("main", "open-settings", ()); },
                action => return Err(format!("unsupported window action: {action}")),
            }
            Ok(serde_json::json!({"ok":true}))
        },
        "start_capture" => {
            let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("rectangle").to_string();
            let delay = args.get("delay_seconds").and_then(|v| v.as_u64()).unwrap_or(0);
            let interval = args.get("interval_ms").and_then(|v| v.as_u64()).unwrap_or(DEFAULT_GIF_INTERVAL_MS);
            begin_capture(app.clone(), mode.clone(), delay, interval)?;
            Ok(serde_json::json!({"started":true,"mode":mode,"delay_seconds":delay,"interval_ms":interval}))
        },
        "capture_rectangle" => {
            let x = args.get("x").and_then(|v| v.as_i64()).ok_or("x is required")? as i32;
            let y = args.get("y").and_then(|v| v.as_i64()).ok_or("y is required")? as i32;
            let width = args.get("width").and_then(|v| v.as_u64()).ok_or("width is required")? as u32;
            let height = args.get("height").and_then(|v| v.as_u64()).ok_or("height is required")? as u32;
            if width < 4 || height < 4 { return Err("rectangle must be at least 4x4 pixels".into()); }
            let data_url = capture_region(x, y, width, height)?;
            copy_image(data_url.clone())?;
            let bytes = STANDARD.decode(data_url.split_once(',').ok_or("invalid capture data")?.1).map_err(|e| e.to_string())?;
            let path = std::env::temp_dir().join(format!("snip-mcp-{}-{}.png", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()));
            fs::write(&path, bytes).map_err(|e| e.to_string())?;
            restore_editor(app);
            let _ = app.emit_to("main", "capture-complete", data_url);
            Ok(serde_json::json!({"path":path,"x":x,"y":y,"width":width,"height":height,"copied":true}))
        },
        "start_gif_recording" => {
            let x = args.get("x").and_then(|v| v.as_i64()).ok_or("x is required")? as i32;
            let y = args.get("y").and_then(|v| v.as_i64()).ok_or("y is required")? as i32;
            let width = args.get("width").and_then(|v| v.as_u64()).ok_or("width is required")? as u32;
            let height = args.get("height").and_then(|v| v.as_u64()).ok_or("height is required")? as u32;
            let interval = args.get("interval_ms").and_then(|v| v.as_u64()).unwrap_or(DEFAULT_GIF_INTERVAL_MS);
            start_recording(app.clone(), x, y, width, height, Some(interval), None)?;
            Ok(serde_json::json!({"started":true,"x":x,"y":y,"width":width,"height":height,"interval_ms":gif_interval_ms(interval)}))
        },
        "stop_gif_recording" => { stop_recording(app.clone())?; Ok(serde_json::json!({"stopped":true})) },
        "save_gif" => {
            let path = args.get("path").and_then(|v| v.as_str()).ok_or("path is required")?;
            let bytes = last_gif().lock().map_err(|_| "GIF result unavailable")?.clone().ok_or("GIF is not ready yet")?;
            fs::write(path, bytes).map_err(|e| e.to_string())?;
            Ok(serde_json::json!({"path":path,"saved":true}))
        },
        "pause_gif_recording" => { let paused = args.get("paused").and_then(|v| v.as_bool()).unwrap_or(true); set_recording_paused(paused)?; Ok(serde_json::json!({"paused":paused})) },
        "cancel_capture" => { cancel_capture(app.clone())?; Ok(serde_json::json!({"cancelled":true})) },
        "ui_action" => {
            let action = args.get("action").and_then(|v| v.as_str()).ok_or("UI action is required")?;
            let _ = app.emit_to("main", "mcp-ui-action", serde_json::json!({"action":action,"args":args}));
            Ok(serde_json::json!({"queued":true,"action":action}))
        },
        _ => Err(format!("unknown Snip control tool: {name}")),
    }
}

#[cfg(unix)]
fn start_control_server(app: AppHandle) {
    let path = control_socket_path();
    let _ = fs::remove_file(&path);
    thread::spawn(move || {
        let listener = match UnixListener::bind(&path) { Ok(listener) => listener, Err(_) => return };
        let _ = fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o660));
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            thread::spawn(move || {
                let mut writer = match stream.try_clone() { Ok(stream) => stream, Err(_) => return };
                for line in BufReader::new(stream).lines().flatten() {
                    let request: serde_json::Value = match serde_json::from_str(&line) { Ok(value) => value, Err(_) => continue };
                    let id = request.get("id").cloned().unwrap_or(serde_json::Value::Null);
                    if request.get("method").and_then(|v| v.as_str()) != Some("control") { control_error(&mut writer, &id, "expected control method"); continue; }
                    let params = request.get("params").cloned().unwrap_or_default();
                    let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    match handle_control_call(&app, name, params.get("arguments").unwrap_or(&serde_json::Value::Null)) { Ok(value) => control_reply(&mut writer, &id, control_text(value)), Err(error) => control_error(&mut writer, &id, error) }
                }
            });
        }
    });
}

fn restore_editor(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_always_on_top(true);
        let _ = main.set_focus();
        let _ = main.set_always_on_top(false);
    }
}

fn x11_desktop_bounds() -> Result<(i32, i32, u32, u32), String> {
    let monitors = Monitor::all().map_err(|e| e.to_string())?;
    let mut min_x = i32::MAX; let mut min_y = i32::MAX; let mut max_x = i32::MIN; let mut max_y = i32::MIN;
    for monitor in monitors {
        let x = monitor.x().map_err(|e| e.to_string())?; let y = monitor.y().map_err(|e| e.to_string())?;
        let w = monitor.width().map_err(|e| e.to_string())? as i32; let h = monitor.height().map_err(|e| e.to_string())? as i32;
        min_x = min_x.min(x); min_y = min_y.min(y); max_x = max_x.max(x + w); max_y = max_y.max(y + h);
    }
    if min_x == i32::MAX { return Err("No monitors found".into()); }
    Ok((min_x, min_y, (max_x - min_x) as u32, (max_y - min_y) as u32))
}

fn argb_visual(conn: &RustConnection, screen_num: usize) -> Result<(u8, xproto::Visualid, render::Pictformat), String> {
    let formats = conn.render_query_pict_formats().map_err(|e| e.to_string())?.reply().map_err(|e| e.to_string())?;
    let format = formats.formats.iter().find(|f| f.type_ == render::PictType::DIRECT && f.depth == 32 && f.direct.red_shift == 16 && f.direct.red_mask == 0xff && f.direct.green_shift == 8 && f.direct.green_mask == 0xff && f.direct.blue_shift == 0 && f.direct.blue_mask == 0xff && f.direct.alpha_shift == 24 && f.direct.alpha_mask == 0xff).ok_or("X11 ARGB visual is unavailable")?;
    for screen in &formats.screens { for depth in &screen.depths { for visual in &depth.visuals { if visual.format == format.id { return Ok((depth.depth, visual.visual, format.id)); } } } }
    let _ = screen_num; Err("X11 ARGB visual is unavailable".into())
}

fn draw_x11_overlay(conn: &RustConnection, picture: render::Picture, width: u32, height: u32, selected: Option<(i32, i32, i32, i32)>) -> Result<(), String> {
    let full = [xproto::Rectangle { x: 0, y: 0, width: width as u16, height: height as u16 }];
    conn.render_fill_rectangles(render::PictOp::SRC, picture, render::Color { red: 0, green: 0, blue: 0, alpha: 0xb000 }, &full).map_err(|e| e.to_string())?;
    if let Some((x, y, w, h)) = selected {
        let clear = [xproto::Rectangle { x: x as i16, y: y as i16, width: w as u16, height: h as u16 }];
        conn.render_fill_rectangles(render::PictOp::SRC, picture, render::Color { red: 0, green: 0, blue: 0, alpha: 0 }, &clear).map_err(|e| e.to_string())?;
        let border = render::Color { red: 0xff00, green: 0x6500, blue: 0x4e00, alpha: 0xffff };
        let t = 3i32; let rects = [
            xproto::Rectangle { x: x as i16, y: y as i16, width: w as u16, height: t as u16 },
            xproto::Rectangle { x: x as i16, y: (y + h - t) as i16, width: w as u16, height: t as u16 },
            xproto::Rectangle { x: x as i16, y: y as i16, width: t as u16, height: h as u16 },
            xproto::Rectangle { x: (x + w - t) as i16, y: y as i16, width: t as u16, height: h as u16 },
        ];
        conn.render_fill_rectangles(render::PictOp::SRC, picture, border, &rects).map_err(|e| e.to_string())?;
    }
    conn.flush().map_err(|e| e.to_string())?; Ok(())
}

fn draw_x11_path(conn: &RustConnection, overlay: xproto::Window, gc: xproto::Gcontext, points: &[(i32, i32)]) -> Result<(), String> {
    if points.len() < 2 { return Ok(()); }
    let points: Vec<xproto::Point> = points.iter().map(|(x, y)| xproto::Point { x: *x as i16, y: *y as i16 }).collect();
    conn.poly_line(xproto::CoordMode::ORIGIN, overlay, gc, &points).map_err(|e| e.to_string())?;
    conn.flush().map_err(|e| e.to_string())
}

fn native_x11_select(mode: &str) -> Result<Option<NativeSelection>, String> {
    let (origin_x, origin_y, width, height) = x11_desktop_bounds()?;
    let (conn, screen_num) = RustConnection::connect(None).map_err(|e| e.to_string())?;
    let screen = &conn.setup().roots[screen_num]; let (depth, visual, pict_format) = argb_visual(&conn, screen_num)?;
    let colormap = conn.generate_id().map_err(|e| e.to_string())?;
    conn.create_colormap(xproto::ColormapAlloc::NONE, colormap, screen.root, visual).map_err(|e| e.to_string())?;
    let cursor_font = conn.generate_id().map_err(|e| e.to_string())?; let cursor = conn.generate_id().map_err(|e| e.to_string())?;
    conn.open_font(cursor_font, b"cursor").map_err(|e| e.to_string())?;
    conn.create_glyph_cursor(cursor, cursor_font, cursor_font, 34, 34, 0xffff, 0xffff, 0xffff, 0, 0, 0).map_err(|e| e.to_string())?;
    let window_boxes: Vec<(i32, i32, u32, u32)> = if mode == "window" { Window::all().map_err(|e| e.to_string())?.into_iter().filter_map(|window| { let title = window.title().ok()?; let w = window.width().ok()?; let h = window.height().ok()?; if title.is_empty() || title.starts_with("Snip") || w < 8 || h < 8 { return None; } Some((window.x().ok()?, window.y().ok()?, w, h)) }).collect() } else { Vec::new() };
    let overlay = conn.generate_id().map_err(|e| e.to_string())?;
    let aux = xproto::CreateWindowAux::new().background_pixel(0).border_pixel(0).colormap(colormap).cursor(cursor).override_redirect(1).event_mask(xproto::EventMask::EXPOSURE | xproto::EventMask::BUTTON_PRESS | xproto::EventMask::BUTTON_RELEASE | xproto::EventMask::POINTER_MOTION | xproto::EventMask::KEY_PRESS);
    conn.create_window(depth, overlay, screen.root, origin_x as i16, origin_y as i16, width as u16, height as u16, 0, xproto::WindowClass::INPUT_OUTPUT, visual, &aux).map_err(|e| e.to_string())?;
    conn.map_window(overlay).map_err(|e| e.to_string())?;
    conn.configure_window(overlay, &xproto::ConfigureWindowAux::new().stack_mode(xproto::StackMode::ABOVE)).map_err(|e| e.to_string())?;
    conn.flush().map_err(|e| e.to_string())?;
    let pointer_grab = conn.grab_pointer(false, overlay, xproto::EventMask::BUTTON_PRESS | xproto::EventMask::BUTTON_RELEASE | xproto::EventMask::POINTER_MOTION, xproto::GrabMode::ASYNC, xproto::GrabMode::ASYNC, NONE, NONE, CURRENT_TIME).map_err(|e| e.to_string())?.reply().map_err(|e| e.to_string())?;
    if pointer_grab.status != xproto::GrabStatus::SUCCESS { return Err(format!("Could not grab the pointer for capture (X11 status {:?})", pointer_grab.status)); }
    let keyboard_grab = conn.grab_keyboard(false, overlay, CURRENT_TIME, xproto::GrabMode::ASYNC, xproto::GrabMode::ASYNC).map_err(|e| e.to_string())?.reply().map_err(|e| e.to_string())?;
    if keyboard_grab.status != xproto::GrabStatus::SUCCESS { let _ = conn.ungrab_pointer(CURRENT_TIME); return Err(format!("Could not grab the keyboard for capture (X11 status {:?})", keyboard_grab.status)); }
    let picture = conn.generate_id().map_err(|e| e.to_string())?;
    conn.render_create_picture(picture, overlay, pict_format, &render::CreatePictureAux::new()).map_err(|e| e.to_string())?;
    let line_gc = conn.generate_id().map_err(|e| e.to_string())?;
    conn.create_gc(line_gc, overlay, &xproto::CreateGCAux::new().foreground(0xffff00ff).line_width(3)).map_err(|e| e.to_string())?;
    draw_x11_overlay(&conn, picture, width, height, None)?;
    let mut start: Option<(i32, i32)> = None; let mut path: Vec<(i32, i32)> = Vec::new(); let mut hovered: Option<(i32, i32, u32, u32)> = None; let mut result = None;
    loop {
        match conn.wait_for_event().map_err(|e| e.to_string())? {
            x11rb::protocol::Event::ButtonPress(event) if event.detail == 1 => { let point = (event.event_x as i32, event.event_y as i32); start = Some(point); if mode == "freeform" { path.clear(); path.push(point); } }
            x11rb::protocol::Event::MotionNotify(event) => {
                let point = (event.event_x as i32, event.event_y as i32);
                if mode == "window" {
                    let absolute = (origin_x + point.0, origin_y + point.1);
                    hovered = window_boxes.iter().rev().find(|(x, y, w, h)| absolute.0 >= *x && absolute.0 <= *x + *w as i32 && absolute.1 >= *y && absolute.1 <= *y + *h as i32).copied();
                    let selected = hovered.map(|(x, y, w, h)| (x - origin_x, y - origin_y, w as i32, h as i32));
                    draw_x11_overlay(&conn, picture, width, height, selected)?;
                } else if let Some((sx, sy)) = start {
                    let x = sx.min(point.0); let y = sy.min(point.1); let w = (sx - point.0).unsigned_abs() as i32; let h = (sy - point.1).unsigned_abs() as i32;
                    draw_x11_overlay(&conn, picture, width, height, Some((x, y, w, h)))?;
                    if mode == "freeform" { path.push(point); draw_x11_path(&conn, overlay, line_gc, &path)?; }
                }
            }
            x11rb::protocol::Event::ButtonRelease(event) if event.detail == 1 => {
                let point = (event.event_x as i32, event.event_y as i32);
                if mode == "window" { if let Some((x, y, w, h)) = hovered { result = Some(NativeSelection::Window(x, y, w, h)); break; } }
                else if let Some((sx, sy)) = start.take() { let x = sx.min(point.0); let y = sy.min(point.1); let w = (sx - point.0).unsigned_abs(); let h = (sy - point.1).unsigned_abs(); if mode == "freeform" && path.len() >= 3 && w >= 4 && h >= 4 { result = Some(NativeSelection::Freeform(path.iter().map(|(px, py)| (origin_x + *px, origin_y + *py)).collect())); break; } if mode != "freeform" && w >= 4 && h >= 4 { result = Some(NativeSelection::Rectangle(origin_x + x, origin_y + y, w, h)); break; } }
            }
            x11rb::protocol::Event::KeyPress(event) if event.detail == 9 => break,
            _ => {}
        }
    }
    let _ = conn.ungrab_pointer(CURRENT_TIME); let _ = conn.ungrab_keyboard(CURRENT_TIME); let _ = conn.destroy_window(overlay); let _ = conn.free_gc(line_gc); let _ = conn.free_cursor(cursor); let _ = conn.close_font(cursor_font); let _ = conn.free_colormap(colormap); let _ = conn.flush();
    Ok(result)
}

fn capture_region(x: i32, y: i32, width: u32, height: u32) -> Result<String, String> {
    let mut output = ImageBuffer::from_pixel(width, height, Rgba([0, 0, 0, 255]));
    for monitor in Monitor::all().map_err(|e| e.to_string())? {
        let mx = monitor.x().map_err(|e| e.to_string())?; let my = monitor.y().map_err(|e| e.to_string())?; let mw = monitor.width().map_err(|e| e.to_string())?; let mh = monitor.height().map_err(|e| e.to_string())?;
        let ix0 = x.max(mx); let iy0 = y.max(my); let ix1 = (x + width as i32).min(mx + mw as i32); let iy1 = (y + height as i32).min(my + mh as i32); if ix1 <= ix0 || iy1 <= iy0 { continue; }
        let image = monitor.capture_image().map_err(|e| e.to_string())?; let crop = imageops::crop_imm(&image, (ix0 - mx) as u32, (iy0 - my) as u32, (ix1 - ix0) as u32, (iy1 - iy0) as u32).to_image(); imageops::overlay(&mut output, &crop, (ix0 - x) as i64, (iy0 - y) as i64);
    }
    let mut bytes = Cursor::new(Vec::new()); image::DynamicImage::ImageRgba8(output).write_to(&mut bytes, image::ImageFormat::Png).map_err(|e| e.to_string())?; Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes.into_inner())))
}

fn polygon_contains(points: &[(i32, i32)], x: f32, y: f32) -> bool {
    let mut inside = false; let mut previous = points.len().saturating_sub(1);
    for current in 0..points.len() { let (xi, yi) = (points[current].0 as f32, points[current].1 as f32); let (xj, yj) = (points[previous].0 as f32, points[previous].1 as f32); if ((yi > y) != (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi) { inside = !inside; } previous = current; }
    inside
}

fn capture_freeform(points: &[(i32, i32)]) -> Result<String, String> {
    if points.len() < 3 { return Err("Freeform selection is too small".into()); }
    let min_x = points.iter().map(|point| point.0).min().unwrap(); let min_y = points.iter().map(|point| point.1).min().unwrap();
    let max_x = points.iter().map(|point| point.0).max().unwrap(); let max_y = points.iter().map(|point| point.1).max().unwrap();
    let data = capture_region(min_x, min_y, (max_x - min_x + 1) as u32, (max_y - min_y + 1) as u32)?;
    let bytes = STANDARD.decode(data.split_once(',').ok_or("Invalid capture data")?.1).map_err(|e| e.to_string())?;
    let image = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|e| e.to_string())?.decode().map_err(|e| e.to_string())?.to_rgba8();
    let mut output = image;
    for y in 0..output.height() { for x in 0..output.width() { if !polygon_contains(points, (min_x + x as i32) as f32 + 0.5, (min_y + y as i32) as f32 + 0.5) { output.get_pixel_mut(x, y).0[3] = 0; } } }
    let mut encoded = Cursor::new(Vec::new()); image::DynamicImage::ImageRgba8(output).write_to(&mut encoded, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(encoded.into_inner())))
}

// Encode capture PNGs with fast compression: the default deflate settings
// spend several seconds on a full multi-monitor desktop, which turns a
// "3 second delay" into a much longer wait before the overlay appears.
fn encode_png_fast(image: &ImageBuffer<Rgba<u8>, Vec<u8>>) -> Result<Vec<u8>, String> {
    let mut bytes = Cursor::new(Vec::new());
    let encoder = image::codecs::png::PngEncoder::new_with_quality(&mut bytes, image::codecs::png::CompressionType::Fast, image::codecs::png::FilterType::NoFilter);
    encoder.write_image(image.as_raw(), image.width(), image.height(), image::ExtendedColorType::Rgba8).map_err(|e| e.to_string())?;
    Ok(bytes.into_inner())
}

fn capture_desktop(mode: &str) -> Result<CapturePayload, String> {
    let monitors = Monitor::all().map_err(|e| e.to_string())?;
    if monitors.is_empty() { return Err("No monitors found".into()); }
    let mut bounds = (i32::MAX, i32::MAX, i32::MIN, i32::MIN);
    let mut captures = Vec::new();
    for monitor in monitors {
        let x = monitor.x().map_err(|e| e.to_string())?;
        let y = monitor.y().map_err(|e| e.to_string())?;
        let width = monitor.width().map_err(|e| e.to_string())?;
        let height = monitor.height().map_err(|e| e.to_string())?;
        bounds.0 = bounds.0.min(x); bounds.1 = bounds.1.min(y);
        bounds.2 = bounds.2.max(x + width as i32); bounds.3 = bounds.3.max(y + height as i32);
        captures.push((x, y, monitor.capture_image().map_err(|e| e.to_string())?));
    }
    let (origin_x, origin_y, max_x, max_y) = bounds;
    let mut desktop = ImageBuffer::from_pixel((max_x - origin_x) as u32, (max_y - origin_y) as u32, Rgba([0, 0, 0, 255]));
    for (x, y, image) in captures { imageops::overlay(&mut desktop, &image, (x - origin_x) as i64, (y - origin_y) as i64); }
    let bytes = encode_png_fast(&desktop)?;
    let windows = if mode == "window" { Window::all().map_err(|e| e.to_string())?.into_iter().filter_map(|window| { let title = window.title().ok()?; let width = window.width().ok()?; let height = window.height().ok()?; if title.is_empty() || width < 8 || height < 8 { return None; } Some(WindowBox { x: window.x().ok()?, y: window.y().ok()?, width, height, title }) }).collect() } else { Vec::new() };
    Ok(CapturePayload { data_url: format!("data:image/png;base64,{}", STANDARD.encode(bytes)), x: origin_x, y: origin_y, width: (max_x - origin_x) as u32, height: (max_y - origin_y) as u32, mode: mode.to_string(), windows, interval_ms: DEFAULT_GIF_INTERVAL_MS })
}
fn capture_wayland_portal(app: &AppHandle, mode: &str) -> Result<(), String> {
    let main = app.get_webview_window("main");
    if mode == "video" {
        if let Some(window) = main { window.show().map_err(|e| e.to_string())?; window.set_focus().map_err(|e| e.to_string())?; }
        return Err(format!("Wayland portal does not expose {mode} selection in this compositor"));
    }
    if mode == "freeform" { if let Some(window) = main { let _ = window.show(); let _ = window.set_focus(); } return Err("Wayland freeform capture is unavailable through the active desktop portal".into()); }
    if mode == "color" {
        let color = tauri::async_runtime::block_on(async { Color::pick().send().await.map_err(|e| e.to_string())?.response().map_err(|e| e.to_string()) })?;
        let hex = format!("#{:02x}{:02x}{:02x}", (color.red().clamp(0.0, 1.0) * 255.0).round() as u8, (color.green().clamp(0.0, 1.0) * 255.0).round() as u8, (color.blue().clamp(0.0, 1.0) * 255.0).round() as u8);
        if let Some(window) = main { window.show().map_err(|e| e.to_string())?; window.set_focus().map_err(|e| e.to_string())?; }
        app.emit_to("main", "color-picked", hex).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let bytes = tauri::async_runtime::block_on(async {
        let request = Screenshot::request().interactive(mode != "freeform").modal(true).target(AvailableTargets::SCREEN | AvailableTargets::AREA | AvailableTargets::WINDOW).send().await.map_err(|e| e.to_string())?;
        let response = request.response().map_err(|e| e.to_string())?;
        let uri = url::Url::parse(response.uri().as_str()).map_err(|e| e.to_string())?;
        let path = uri.to_file_path().map_err(|_| "Portal returned a non-file screenshot URI".to_string())?;
        fs::read(path).map_err(|e| e.to_string())
    })?;
    let image = image::load_from_memory(&bytes).map_err(|e| e.to_string())?;
    let mut png = Cursor::new(Vec::new());
    image.write_to(&mut png, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    let payload = format!("data:image/png;base64,{}", STANDARD.encode(png.into_inner()));
    if let Some(window) = main { window.show().map_err(|e| e.to_string())?; window.set_focus().map_err(|e| e.to_string())?; }
    app.emit_to("main", "capture-complete", payload).map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command]
fn capture_screen()->Result<String,String>{let m=Monitor::all().map_err(|e|e.to_string())?.into_iter().next().ok_or("No screen found")?;let i=m.capture_image().map_err(|e|e.to_string())?;let mut b=Cursor::new(Vec::new());i.write_to(&mut b,image::ImageFormat::Png).map_err(|e|e.to_string())?;Ok(format!("data:image/png;base64,{}",STANDARD.encode(b.into_inner())))}
#[tauri::command]
fn begin_capture(app: AppHandle, mode: String, delay: u64, interval_ms: u64) -> Result<(), String> {
    if std::env::var_os("WAYLAND_DISPLAY").is_some() && std::env::var_os("DISPLAY").is_none() {
        if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; }
        if delay > 0 { thread::sleep(Duration::from_secs(delay)); }
        return capture_wayland_portal(&app, &mode);
    }
    // A delayed capture is specifically useful for menus, popovers, and other
    // transient X11 UI. Those windows own the X11 pointer grab while they are
    // open, so creating our native grab first dismisses them. Capture the
    // desktop at the end of the delay, before opening any selection surface,
    // and let the editor overlay select from that exact desktop image. The
    // normal zero-delay path remains the native live overlay path.
    if delay > 0 && matches!(mode.as_str(), "rectangle" | "freeform" | "window") {
        if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; }
        // Reset any stale overlay state before the countdown starts, and clear a
        // leftover pending payload so the overlay poll cannot resurrect a
        // previous video selection during the wait.
        let _ = app.emit("capture-started", ());
        if let Ok(mut pending) = pending_capture().lock() { pending.take(); }
        let worker_app = app.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(delay));
            let result = capture_desktop(&mode);
            let ui_app = worker_app.clone();
            let _ = worker_app.run_on_main_thread(move || match result {
                Ok(payload) => {
                    // Keep the frozen desktop available to the overlay's
                    // get_pending_capture poll. WebKit can recreate the overlay
                    // webview when the window is shown, which drops the
                    // capture-ready listener; the poll recovers that case.
                    if let Ok(mut pending) = pending_capture().lock() { *pending = Some(payload.clone()); }
                    if let Some(overlay) = ui_app.get_webview_window("overlay") {
                        let _ = overlay.set_fullscreen(false);
                        if let Err(error) = overlay.show().and_then(|_| overlay.set_always_on_top(true)) {
                            restore_editor(&ui_app);
                            let _ = ui_app.emit_to("main", "capture-error", format!("Could not show capture overlay: {error}"));
                            return;
                        }
                        let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(payload.x, payload.y)));
                        let size = Size::Physical(PhysicalSize::new(payload.width, payload.height));
                        let _ = overlay.set_size(size.clone());
                        let _ = overlay.set_size(size);
                        let _ = overlay.set_focus();
                        let _ = ui_app.emit("capture-ready", payload.clone());
                        let _ = overlay.emit("capture-ready", payload);
                    } else {
                        restore_editor(&ui_app);
                        let _ = ui_app.emit_to("main", "capture-error", "Capture overlay is unavailable");
                    }
                }
                Err(error) => {
                    restore_editor(&ui_app);
                    let _ = ui_app.emit_to("main", "capture-error", error);
                }
            });
        });
        return Ok(())
    }
    if matches!(mode.as_str(), "rectangle" | "freeform" | "window") {
        if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; }
        let worker_app = app.clone();
        let selection_mode = mode.clone();
        thread::spawn(move || {
            if delay > 0 { thread::sleep(Duration::from_secs(delay)); }
            let result = native_x11_select(&selection_mode).and_then(|selection| match selection {
                Some(NativeSelection::Rectangle(x, y, width, height)) | Some(NativeSelection::Window(x, y, width, height)) => capture_region(x, y, width, height),
                Some(NativeSelection::Freeform(points)) => capture_freeform(&points),
                None => Err("Capture cancelled".into()),
            });
            let ui_app = worker_app.clone();
            let _ = worker_app.run_on_main_thread(move || {
                restore_editor(&ui_app);
                match result { Ok(data_url) => { let _ = copy_image(data_url.clone()); let _ = ui_app.emit_to("main", "capture-complete", data_url); }, Err(error) => { let _ = ui_app.emit_to("main", "capture-error", error); } }
            });
        });
        return Ok(())
    }
    if mode == "fullscreen" {
        if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; }
        let worker_app = app.clone();
        thread::spawn(move || {
            if delay > 0 { thread::sleep(Duration::from_secs(delay)); }
            let result = capture_desktop("fullscreen").map(|payload| payload.data_url);
            let ui_app = worker_app.clone(); let _ = worker_app.run_on_main_thread(move || {
                restore_editor(&ui_app);
                match result { Ok(data_url) => { let _ = copy_image(data_url.clone()); let _ = ui_app.emit_to("main", "capture-complete", data_url); }, Err(error) => { let _ = ui_app.emit_to("main", "capture-error", error); } }
            });
        });
        return Ok(())
    }
    if mode == "video" {
        // Video selection is native X11, so the dimmed live desktop spans the
        // complete X11 virtual desktop instead of a single Tauri monitor.
        if app.get_webview_window("overlay").is_none() { return Err("Capture overlay is unavailable".into()); }
        // A new selection must not reuse the previous video payload while the
        // native selector is active.
        if let Ok(mut pending) = pending_capture().lock() { pending.take(); }
        if let Some(overlay) = app.get_webview_window("overlay") { let _ = overlay.hide(); }
        recording_generation().fetch_add(1, Ordering::Relaxed);
        let _ = app.emit("capture-started", ());
        // Keep the editor out of the selected desktop area while the native
        // selector and the video controls are active.
        if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; }
        // Keep the editor alive during selection. The native X11 surface is
        // above it, and this guarantees that a failed control surface cannot
        // leave the user with an apparently closed application.
        let worker_app = app.clone();
        thread::spawn(move || {
            if delay > 0 { thread::sleep(Duration::from_secs(delay)); }
            let result = native_x11_select("rectangle").and_then(|selection| match selection {
                Some(NativeSelection::Rectangle(x, y, width, height)) => capture_region(x, y, width, height).map(|data_url| CapturePayload {
                    data_url, x, y, width, height, mode: "video".into(), windows: Vec::new(), interval_ms: gif_interval_ms(interval_ms)
                }),
                _ => Err("Video capture cancelled".into()),
            });
            let ui_app = worker_app.clone(); let _ = worker_app.run_on_main_thread(move || {
                match result {
                    Ok(payload) => {
                        if let Ok(mut pending) = pending_capture().lock() { *pending = Some(payload.clone()); }
                        if let Some(overlay) = ui_app.get_webview_window("overlay") {
                            let _ = overlay.set_fullscreen(false);
                            // GTK/WebKit can ignore geometry changes made
                            // while a window is hidden/fullscreen. Show it
                            // first, then apply the exact physical selection
                            // geometry and apply the size once more after the
                            // position has been committed.
                            if let Err(error) = overlay.show().and_then(|_| overlay.set_always_on_top(true)) {
                                restore_editor(&ui_app);
                                let _ = ui_app.emit_to("main", "capture-error", format!("Could not show capture overlay: {error}"));
                                return;
                            }
                            let _ = overlay.set_position(Position::Physical(PhysicalPosition::new(payload.x, payload.y)));
                            // Keep the live selected rectangle transparent and put
                            // the recording controls in a strip below it. The
                            // strip is outside capture_region(), so controls stay
                            // visible without becoming GIF pixels.
                            let _ = overlay.set_size(Size::Physical(PhysicalSize::new(payload.width, payload.height.saturating_add(64))));
                            let _ = overlay.set_focus();
                            // Broadcast instead of targeting a webview label. The
                            // overlay may be recreated by WebView2/WebKit after
                            // the native selector returns; a broadcast reaches
                            // the live overlay listener reliably.
                            let _ = ui_app.emit("capture-ready", payload.clone());
                            if let Some(overlay_window) = ui_app.get_webview_window("overlay") {
                                let _ = overlay_window.emit("capture-ready", payload);
                            }
                        } else {
                            restore_editor(&ui_app);
                            let _ = ui_app.emit_to("main", "capture-error", "Capture overlay is unavailable");
                        }
                    }
                    Err(error) => { restore_editor(&ui_app); let _ = ui_app.emit_to("main", "capture-error", error); }
                }
            });
        });
        return Ok(())
    }
    if let Some(main) = app.get_webview_window("main") { main.hide().map_err(|e| e.to_string())?; }
    if delay > 0 { thread::sleep(Duration::from_secs(delay)); }
    std::thread::sleep(Duration::from_millis(120));
    let payload = match capture_desktop(&mode) { Ok(payload) => payload, Err(error) => { if let Some(main) = app.get_webview_window("main") { let _ = main.show(); } return Err(error); } };
    Err(format!("Capture mode '{}' is unavailable on this X11 build", payload.mode))
}
#[tauri::command]
fn save_image(path:String,data_url:String)->Result<(),String>{let b=STANDARD.decode(data_url.split_once(',').ok_or("Invalid image data")?.1).map_err(|e|e.to_string())?;if let Some(p)=Path::new(&path).parent(){fs::create_dir_all(p).map_err(|e|e.to_string())?}let ext=Path::new(&path).extension().and_then(|v|v.to_str()).unwrap_or("png").to_ascii_lowercase();if ext=="png"||ext=="gif"{return fs::write(path,b).map_err(|e|e.to_string())}let decoded=ImageReader::new(Cursor::new(b)).with_guessed_format().map_err(|e|e.to_string())?.decode().map_err(|e|e.to_string())?;let format=match ext.as_str(){"jpg"|"jpeg"=>image::ImageFormat::Jpeg,"webp"=>image::ImageFormat::WebP,_=>image::ImageFormat::Png};let mut output=Cursor::new(Vec::new());decoded.write_to(&mut output,format).map_err(|e|e.to_string())?;fs::write(path,output.into_inner()).map_err(|e|e.to_string())}
#[tauri::command]
fn copy_image(data_url:String)->Result<(),String>{let b=STANDARD.decode(data_url.split_once(',').ok_or("Invalid image data")?.1).map_err(|e|e.to_string())?;let i=ImageReader::new(Cursor::new(b)).with_guessed_format().map_err(|e|e.to_string())?.decode().map_err(|e|e.to_string())?.to_rgba8();let (w,h)=i.dimensions();Clipboard::new().map_err(|e|e.to_string())?.set_image(arboard::ImageData{width:w as usize,height:h as usize,bytes:i.into_raw().into()}).map_err(|e|e.to_string())}
#[tauri::command]
fn extract_text(data_url: String, language: String) -> Result<String, String> {
    let output = run_tesseract(data_url, language, "txt")?;
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}
#[derive(serde::Serialize)]
struct OcrTable { rows: Vec<Vec<String>> }
fn run_tesseract(data_url: String, language: String, format: &str) -> Result<std::process::Output, String> {
    let bytes = STANDARD.decode(data_url.split_once(',').ok_or("Invalid image data")?.1).map_err(|e| e.to_string())?;
    let selected_language = if language.is_empty() { "eng" } else { &language };
    let mut child = Command::new("tesseract").arg("stdin").arg("stdout").arg("-l").arg(selected_language).arg(format).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("OCR failure: Tesseract unavailable: {e}"))?;
    child.stdin.take().ok_or("OCR failure: could not open image input")?.write_all(&bytes).map_err(|e| format!("OCR failure: {e}"))?;
    let output = child.wait_with_output().map_err(|e| format!("OCR failure: {e}"))?;
    if !output.status.success() { let error = String::from_utf8_lossy(&output.stderr).trim().to_string(); if error.contains("traineddata") || error.contains("Failed loading language") { return Err(format!("OCR language data missing for '{selected_language}'")); } return Err(format!("OCR failure: {error}")); }
    Ok(output)
}
#[tauri::command]
fn extract_table(data_url: String, language: String) -> Result<OcrTable, String> {
    let output = run_tesseract(data_url, language, "tsv")?;
    let mut lines: std::collections::BTreeMap<(i32, i32, i32), Vec<(i32, String)>> = std::collections::BTreeMap::new();
    for row in String::from_utf8_lossy(&output.stdout).lines().skip(1) {
        let fields: Vec<&str> = row.split('\t').collect(); if fields.len() < 12 || fields[11].trim().is_empty() { continue; }
        let level = fields[0].parse::<i32>().unwrap_or(0); if level != 5 { continue; }
        let block = fields[2].parse::<i32>().unwrap_or(0); let paragraph = fields[3].parse::<i32>().unwrap_or(0); let line = fields[4].parse::<i32>().unwrap_or(0); let left = fields[6].parse::<i32>().unwrap_or(0);
        lines.entry((block, paragraph, line)).or_default().push((left, fields[11].replace("&quot;", "\"").replace("&amp;", "&")));
    }
    let rows = lines.into_values().map(|mut cells| { cells.sort_by_key(|cell| cell.0); cells.into_iter().map(|cell| cell.1).collect() }).collect();
    Ok(OcrTable { rows })
}
#[tauri::command]
fn print_image(data_url: String) -> Result<(), String> {
    let bytes = STANDARD.decode(data_url.split_once(',').ok_or("Invalid image data")?.1).map_err(|e| e.to_string())?;
    let path = std::env::temp_dir().join(format!("snip-print-{}.png", std::process::id()));
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    let result = Command::new("lp").arg(&path).output().map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&path);
    if result.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&result.stderr).trim().to_string()) }
}
#[tauri::command]
fn share_image(data_url: String) -> Result<(), String> {
    let bytes = STANDARD.decode(data_url.split_once(',').ok_or("Invalid image data")?.1).map_err(|e| e.to_string())?;
    let path = std::env::temp_dir().join(format!("snip-share-{}.png", std::process::id()));
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Command::new("xdg-open").arg(&path).spawn().map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command]
fn finish_capture(app: AppHandle, data_url: String) -> Result<(), String> {
    if let Ok(mut pending) = pending_capture().lock() { pending.take(); }
    copy_image(data_url.clone())?;
    if let Some(overlay) = app.get_webview_window("overlay") { overlay.hide().map_err(|e| e.to_string())?; }
    if let Some(main) = app.get_webview_window("main") { main.show().map_err(|e| e.to_string())?; main.set_focus().map_err(|e| e.to_string())?; }
    app.emit_to("main", "capture-complete", data_url).map_err(|e| e.to_string())
}
#[tauri::command]
fn finish_color(app: AppHandle, color: String) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") { overlay.hide().map_err(|e| e.to_string())?; }
    if let Some(main) = app.get_webview_window("main") { main.show().map_err(|e| e.to_string())?; main.set_focus().map_err(|e| e.to_string())?; }
    app.emit_to("main", "color-picked", color).map_err(|e| e.to_string())
}
#[tauri::command]
#[allow(non_snake_case)]
fn start_recording(app: AppHandle, x: i32, y: i32, width: u32, height: u32, interval_ms: Option<u64>, intervalMs: Option<u64>) -> Result<(), String> {
    gif_dimensions(width, height)?;
    let interval_ms = gif_interval_ms(interval_ms.or(intervalMs).unwrap_or(DEFAULT_GIF_INTERVAL_MS));
    let generation = recording_generation().fetch_add(1, Ordering::Relaxed) + 1;
    if let Some(main) = app.get_webview_window("main") { let _ = main.hide(); }
    if let Ok(mut pending) = pending_capture().lock() { pending.take(); }
    let mut slot = recording_slot().lock().map_err(|_| "GIF capture state unavailable")?;
    if slot.is_some() { return Err("GIF capture is already active".into()); }
    if Command::new("ffmpeg").arg("-version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_err() { return Err("GIF recording requires ffmpeg".into()); }
    let fps = (1000.0 / interval_ms as f64).clamp(1.0, 60.0);
    let fps_text = format!("{fps:.3}");
    let stem = format!("snip-recording-{}", std::process::id());
    let frame_dir = std::env::temp_dir().join(format!("{stem}-frames"));
    let gif_path = std::env::temp_dir().join(format!("{stem}.gif"));
    let palette_path = std::env::temp_dir().join(format!("{stem}-palette.png"));
    fs::create_dir_all(&frame_dir).map_err(|error| format!("Could not create GIF frame directory: {error}"))?;
    let stop = Arc::new(AtomicBool::new(false)); let stop_thread = stop.clone();
    let paused = Arc::new(AtomicBool::new(false)); let paused_thread = paused.clone();
    let frame_dir_thread = frame_dir.clone(); let gif_thread = gif_path.clone(); let palette_thread = palette_path.clone(); let app_thread = app.clone();
    let join = thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let started = std::time::Instant::now(); let mut frame_index = 0u32;
            while !stop_thread.load(Ordering::Relaxed) || frame_index == 0 {
                if paused_thread.load(Ordering::Relaxed) { thread::sleep(Duration::from_millis(40)); continue; }
                let capture = capture_region(x, y, width, height);
                let data_url = capture?; let bytes = STANDARD.decode(data_url.split_once(',').ok_or("Invalid captured frame")?.1).map_err(|error| error.to_string())?;
                let frame_path = frame_dir_thread.join(format!("frame-{frame_index:06}.png")); fs::write(frame_path, bytes).map_err(|error| format!("Could not save GIF frame: {error}"))?; frame_index += 1;
                let target = started.elapsed() + Duration::from_millis(interval_ms); if target > started.elapsed() { thread::sleep(target - started.elapsed()); }
            }
            let pattern = frame_dir_thread.join("frame-%06d.png");
            let palette_status = Command::new("ffmpeg").args(["-y", "-loglevel", "error", "-framerate", &fps_text, "-i", pattern.to_str().ok_or("Invalid frame path")?, "-vf", "palettegen", palette_thread.to_str().ok_or("Invalid palette path")?]).status().map_err(|error| format!("Could not generate GIF palette: {error}"))?;
            if !palette_status.success() { return Err("Could not generate GIF palette".into()); }
            let gif_status = Command::new("ffmpeg").args(["-y", "-loglevel", "error", "-framerate", &fps_text, "-i", pattern.to_str().ok_or("Invalid frame path")?, "-i", palette_thread.to_str().ok_or("Invalid palette path")?, "-lavfi", "paletteuse=dither=sierra2_4a", gif_thread.to_str().ok_or("Invalid GIF path")?]).status().map_err(|error| format!("Could not encode GIF: {error}"))?;
            if !gif_status.success() { return Err("Could not encode GIF".into()); }
            Ok(())
        })();
        let _ = fs::remove_dir_all(&frame_dir_thread); let _ = fs::remove_file(&palette_thread);
        let app_done = app_thread.clone();
        let _ = app_thread.run_on_main_thread(move || {
            let current = recording_generation().load(Ordering::Relaxed) == generation;
            if current {
                if let Some(overlay) = app_done.get_webview_window("overlay") { let _ = overlay.hide(); }
                if let Some(main) = app_done.get_webview_window("main") { let _ = main.show(); let _ = main.set_focus(); }
            }
            match result {
                Ok(()) if current => { if let Ok(bytes) = fs::read(&gif_thread) { if let Ok(mut last) = last_gif().lock() { *last = Some(bytes.clone()); } let data_url = format!("data:image/gif;base64,{}", STANDARD.encode(bytes)); let _ = app_done.emit_to("main", "recording-complete", data_url); } else { let _ = app_done.emit_to("main", "capture-error", "GIF file could not be read"); } let _ = fs::remove_file(&gif_thread); }
                Ok(()) => { let _ = fs::remove_file(&gif_thread); }
                Err(error) if current => { let _ = app_done.emit_to("main", "capture-error", error); }
                Err(_) => {}
            }
        });
        if recording_generation().load(Ordering::Relaxed) == generation {
            if let Ok(mut active) = recording_slot().lock() { active.take(); }
        }
    });
    *slot = Some(ActiveRecording { stop, paused, input: Arc::new(Mutex::new(None)), join }); Ok(())
}
#[tauri::command]
fn set_recording_paused(paused: bool) -> Result<(), String> { let slot = recording_slot().lock().map_err(|_| "Recording state unavailable")?; let recording = slot.as_ref().ok_or("No active recording")?; recording.paused.store(paused, Ordering::Relaxed); Ok(()) }
#[tauri::command]
fn stop_recording(_app: AppHandle) -> Result<(), String> {
    let recording = recording_slot().lock().map_err(|_| "Recording state unavailable")?.take().ok_or("No active recording")?;
    recording.stop.store(true, Ordering::Relaxed);
    if let Ok(mut input) = recording.input.lock() { if let Some(mut stdin) = input.take() { let _ = stdin.write_all(b"q\n"); let _ = stdin.flush(); } }
    // Do not join here: the worker posts the completion event back to the UI thread.
    // Joining from the UI command would prevent that event from being processed.
    drop(recording.join);
    Ok(())
}
#[tauri::command]
fn cancel_capture(app: AppHandle) -> Result<(), String> {
    if let Ok(mut pending) = pending_capture().lock() { pending.take(); }
    if let Some(overlay) = app.get_webview_window("overlay") { overlay.hide().map_err(|e| e.to_string())?; }
    if let Some(main) = app.get_webview_window("main") { main.show().map_err(|e| e.to_string())?; main.set_focus().map_err(|e| e.to_string())?; }
    Ok(())
}
#[tauri::command]
fn get_pending_capture() -> Result<Option<CapturePayload>, String> {
    Ok(pending_capture().lock().map_err(|_| "Capture state unavailable")?.clone())
}
fn tray_icon() -> Result<TauriImage<'static>, String> {
    let image = image::load_from_memory(include_bytes!("../icons/icon.png")).map_err(|error| error.to_string())?.into_rgba8();
    let (width, height) = image.dimensions();
    Ok(TauriImage::new_owned(image.into_raw(), width, height))
}

fn autostart_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("HOME is not available")?;
    Ok(PathBuf::from(home).join(".config/autostart/com.snip.linux.desktop"))
}

fn preferences_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("HOME is not available")?;
    Ok(PathBuf::from(home).join(".config/snip/preferences"))
}

#[tauri::command]
fn get_autostart() -> Result<bool, String> { Ok(autostart_path()?.exists()) }

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<(), String> {
    let path = autostart_path()?;
    if enabled {
        if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|error| error.to_string())?; }
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        let icon = executable.parent().map(|path| path.join("../../icons/icon.svg")).unwrap_or_else(|| PathBuf::from("snip"));
        let entry = format!("[Desktop Entry]\nType=Application\nName=Snip\nComment=Snip screen capture tray service\nExec={} --background\nIcon={}\nTerminal=false\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n", executable.display(), icon.display());
        fs::write(path, entry).map_err(|error| error.to_string())
    } else if path.exists() { fs::remove_file(path).map_err(|error| error.to_string()) } else { Ok(()) }
}

#[tauri::command]
fn get_close_to_tray() -> Result<bool, String> { let path = preferences_path()?; Ok(path.is_file() && fs::read_to_string(path).map_err(|error| error.to_string())?.trim() == "close-to-tray=true") }

#[tauri::command]
fn set_close_to_tray(enabled: bool) -> Result<(), String> {
    close_to_tray().store(enabled, Ordering::Relaxed);
    if let Ok(tray) = tray_icon_handle().lock() { if let Some(icon) = tray.as_ref() { icon.set_visible(enabled).map_err(|error| error.to_string())?; } }
    let path = preferences_path()?;
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|error| error.to_string())?; }
    fs::write(path, format!("close-to-tray={enabled}\n")).map_err(|error| error.to_string())
}

#[tauri::command]
fn get_capture_shortcut() -> Result<String, String> { Ok(capture_shortcut().lock().map_err(|_| "Shortcut state unavailable")?.clone()) }

#[tauri::command]
fn set_capture_shortcut(app: AppHandle, shortcut: String) -> Result<(), String> {
    let normalized = shortcut.trim().to_ascii_lowercase();
    if normalized.is_empty() { return Err("Shortcut cannot be empty".into()); }
    let current = capture_shortcut().lock().map_err(|_| "Shortcut state unavailable")?.clone();
    if normalized == current { return Ok(()); }
    app.global_shortcut().unregister(current.as_str()).map_err(|error| error.to_string())?;
    if let Err(error) = app.global_shortcut().register(normalized.as_str()) {
        let _ = app.global_shortcut().register(current.as_str());
        return Err(error.to_string());
    }
    *capture_shortcut().lock().map_err(|_| "Shortcut state unavailable")? = normalized;
    Ok(())
}

fn handle_tray_menu(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "snip" => { let _ = begin_capture(app.clone(), "rectangle".into(), 0, 500); }
        "open-app" | "about" => {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
            if event.id().as_ref() == "about" { let _ = app.emit_to("main", "show-about", ()); }
        }
        "quit" => app.exit(0),
        _ => {}
    }
}

pub fn run(){tauri::Builder::default().plugin(tauri_plugin_dialog::init()).setup(|app| {
    // Create the capture surface explicitly as well as declaring it in the config.
    // This keeps video capture working on Linux builds where hidden secondary
    // windows are not materialized until they are created by the application.
    if app.get_webview_window("overlay").is_none() {
        WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html".into()))
            .title("Snip capture overlay")
            .inner_size(1.0, 1.0)
            .transparent(true)
            .decorations(false)
            .visible(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(true)
            .build()?;
    }
    if let Ok(true) = get_close_to_tray() { close_to_tray().store(true, Ordering::Relaxed); }
    if let Some(overlay) = app.get_webview_window("overlay") { let _ = overlay.hide(); }
    if std::env::args().any(|argument| argument == "--background") && close_to_tray().load(Ordering::Relaxed) { if let Some(main) = app.get_webview_window("main") { let _ = main.hide(); } }
    if let Some(main) = app.get_webview_window("main") {
        let app_handle = app.handle().clone();
        main.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if close_to_tray().load(Ordering::Relaxed) {
                    api.prevent_close();
                    if let Some(window) = app_handle.get_webview_window("main") { let _ = window.hide(); }
                } else {
                    // A tray icon keeps the Tauri process alive even when the
                    // main window is allowed to close. Explicitly terminate
                    // the application when tray mode is disabled.
                    api.prevent_close();
                    app_handle.exit(0);
                }
            }
        });
    }
    let snip = MenuItem::with_id(app, "snip", "Snip", true, Some("PrintScreen"))?;
    let open_app = MenuItem::with_id(app, "open-app", "Open App", true, None::<&str>)?;
    let about = MenuItem::with_id(app, "about", "About", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu_items: [&dyn tauri::menu::IsMenuItem<_>; 4] = [&snip, &open_app, &about, &quit];
    let menu = MenuBuilder::new(app).items(&menu_items).build()?;
    let icon = tray_icon()?;
    if std::env::var_os("SNIP_DISABLE_TRAY").is_none() {
    let tray_result = TrayIconBuilder::with_id("snip-tray").icon(icon).menu(&menu).tooltip("Snip — screen capture").show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
            let _ = begin_capture(tray.app_handle().clone(), "rectangle".into(), 0, 500);
        }
    }).on_menu_event(handle_tray_menu).build(app);
    if let Ok(tray) = tray_result {
        tray.set_visible(close_to_tray().load(Ordering::Relaxed))?;
        if let Ok(mut handle) = tray_icon_handle().lock() { *handle = Some(tray); }
    }
    }
    #[cfg(unix)]
    start_control_server(app.handle().clone());
    let shortcut = tauri_plugin_global_shortcut::Builder::new().with_shortcuts(["super+shift+s", "printscreen"]).map_err(|e| e.to_string())?.with_handler(|app, _shortcut, event| { if event.state == ShortcutState::Pressed { let _ = app.emit("global-shortcut", "capture"); } }).build();
    app.handle().plugin(shortcut)?;
    Ok(())
}).invoke_handler(tauri::generate_handler![capture_screen,begin_capture,finish_capture,finish_color,start_recording,set_recording_paused,stop_recording,cancel_capture,get_pending_capture,save_image,copy_image,extract_text,extract_table,print_image,share_image,get_autostart,set_autostart,get_close_to_tray,set_close_to_tray,get_capture_shortcut,set_capture_shortcut]).run(tauri::generate_context!()).expect("error while running Snip")}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gif_interval_defaults_to_half_second() {
        assert_eq!(gif_interval_ms(0), 500);
        assert_eq!(gif_interval_ms(500), 500);
        assert_eq!(gif_interval_ms(1), 10);
    }

    #[test]
    fn gif_dimensions_reject_invalid_capture_sizes() {
        assert!(gif_dimensions(7, 100).is_err());
        assert!(gif_dimensions(100, 7).is_err());
        assert!(gif_dimensions(u16::MAX as u32 + 1, 100).is_err());
        assert_eq!(gif_dimensions(320, 240).unwrap(), (320, 240));
    }

    #[test]
    fn fast_png_encoder_round_trips() {
        let image = ImageBuffer::from_fn(64, 48, |x, y| Rgba([(x % 256) as u8, (y % 256) as u8, 40, 255]));
        let bytes = encode_png_fast(&image).expect("fast PNG encode must succeed");
        let decoded = ImageReader::new(Cursor::new(bytes))
            .with_guessed_format().expect("PNG format must be detectable")
            .decode().expect("fast PNG must decode")
            .to_rgba8();
        assert_eq!(decoded.dimensions(), (64, 48));
        assert_eq!(decoded.as_raw(), image.as_raw());
    }

    #[test]
    fn x11_virtual_desktop_bounds_cover_the_connected_desktop() {
        if std::env::var_os("DISPLAY").is_none() { return; }
        let (_, _, width, height) = x11_desktop_bounds().expect("X11 desktop bounds must be readable");
        assert!(width >= 320 && height >= 200, "invalid virtual desktop: {width}x{height}");
    }
}
