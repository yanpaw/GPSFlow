// Prevents a console window from appearing alongside the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;

// Both traits are only needed by the macOS file-open path below, so gate the
// imports to keep other platforms warning-free.
#[cfg(any(target_os = "macos", target_os = "ios"))]
use tauri::{Emitter, Manager};

/// A track file handed to the app, already read into memory.
///
/// `name` is the file name; the frontend strips the extension and uses the
/// rest as the session label.
/// `kind` is the lowercase file extension. For "gpx" `contents` is the XML
/// text; every other format is binary and can't travel through the JSON
/// bridge as text, so `contents` is base64.
#[derive(Clone, Serialize)]
struct OpenedFile {
    name: String,
    kind: String,
    contents: String,
}

/// Holds a file that arrived before the web view was ready to receive it.
/// The frontend drains this once on startup via `take_opened_file`.
struct PendingFile(Mutex<Option<OpenedFile>>);

impl PendingFile {
    /// Lock the slot. A poisoned lock only means another thread panicked
    /// while holding it; an `Option` can't be left half-written, so the
    /// value is still safe to use.
    fn slot(&self) -> MutexGuard<'_, Option<OpenedFile>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Minimal base64 encoder, so binary track files can cross the JSON bridge without
/// pulling in a dependency for thirty lines of work.
fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Binary track formats the frontend can parse. Keep in sync with
/// TRACK_FORMATS in dist/index.html and the file associations in
/// tauri.conf.json.
const BINARY_FORMATS: &[&str] = &["sbp", "sbn", "fit", "ubx", "oao", "gpy"];

/// Read a track file, if it is one we understand.
///
/// The OS can pass anything through a file association or the command line,
/// so the extension is checked before touching the contents.
fn read_track(path: &Path) -> Option<OpenedFile> {
    let ext = path.extension().and_then(|e| e.to_str())?.to_ascii_lowercase();

    // Only used as the session label in the UI. Nothing depends on it: every
    // format carries its own timestamps.
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Session")
        .to_string();

    let contents = if ext == "gpx" {
        std::fs::read_to_string(path).ok()?
    } else if BINARY_FORMATS.contains(&ext.as_str()) {
        base64(&std::fs::read(path).ok()?)
    } else {
        return None;
    };
    Some(OpenedFile { name, kind: ext, contents })
}

/// Windows and Linux pass the double-clicked file as the first argument.
fn file_from_args() -> Option<OpenedFile> {
    let path: PathBuf = std::env::args_os().nth(1)?.into();
    read_track(&path)
}

/// Store a file for the frontend to collect.
///
/// `state` is bound to a named local on purpose: the guard borrows from it,
/// so a temporary `State` would be dropped while still borrowed (E0597).
#[cfg(any(target_os = "macos", target_os = "ios"))]
fn stash(app: &tauri::AppHandle, file: OpenedFile) {
    let state = app.state::<PendingFile>();
    *state.slot() = Some(file);
}

/// Called once by the frontend when it loads. Returns a file if the app was
/// launched by opening one, otherwise `None` (the normal dropzone flow).
#[tauri::command]
fn take_opened_file(pending: tauri::State<'_, PendingFile>) -> Option<OpenedFile> {
    pending.slot().take()
}

fn main() {
    // Read argv before the builder starts, so the initial file can simply be
    // handed to `manage()`. This avoids touching app state inside `setup()`,
    // which is where the lifetime problem came from.
    let initial = PendingFile(Mutex::new(file_from_args()));

    let app = tauri::Builder::default()
        .manage(initial)
        .invoke_handler(tauri::generate_handler![take_opened_file])
        .build(tauri::generate_context!())
        .expect("error building GPSFlow");

    app.run(move |_app_handle, _event| {
        // macOS delivers file opens as an event rather than an argv entry,
        // both at launch and while the app is already running.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = &_event {
            for url in urls {
                let Some(file) = url.to_file_path().ok().and_then(|p| read_track(&p)) else {
                    continue;
                };

                // If a window is up, hand it over directly; if not, park it
                // for the frontend to collect on startup.
                if _app_handle.webview_windows().is_empty() {
                    stash(_app_handle, file);
                } else if let Err(e) = _app_handle.emit("gpx-opened", file) {
                    eprintln!("failed to emit gpx-opened: {e}");
                }
            }
        }
    });
}
