// Native persistence: rounds saved as JSON files in the app data dir.
// Filenames are the round id; contents are the full Round object.

mod cmbridge;
mod file_index;
mod flowapp;
use file_index::scan_library_roots;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager};

/// ⚠ 1.7.7: the file commands below are `#[tauri::command(async)]` - they run on
/// a background thread, not the main one. On the main thread a slow disk (a
/// cloud-only Dropbox/iCloud file, a file locked mid-sync) froze the whole window
/// ("Not Responding"). The main thread did give one guarantee worth keeping:
/// one file operation at a time. This lock keeps it - two writes of the same
/// round can never collide on its `.tmp` file. ORDER is kept by the queue in
/// src/lib/model/ipc.ts, which sends them here one at a time in call order.
static IO_LOCK: Mutex<()> = Mutex::new(());

fn io_lock() -> std::sync::MutexGuard<'static, ()> {
    // A panic mid-write poisons the lock; the data it guards is `()`, so carry on.
    IO_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Holds a `.nimbus` file the app was launched with (or asked to open) until
/// the frontend is ready to load it.
struct PendingFile(Mutex<Option<String>>);

#[tauri::command]
fn take_pending_file(state: tauri::State<PendingFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

/// Quit the whole app — reliable close that can't be blocked by the window's
/// close-request guard.
#[tauri::command]
fn force_quit(app: tauri::AppHandle) {
    app.exit(0);
}

/// Windows/Linux pass the opened file as a CLI argument.
fn file_from_args() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|a| a.to_lowercase().ends_with(".nimbus"))
}

/// Renaming the app changes its data dir. On first launch under a new
/// identifier, carry over rounds/config from a previous install so users never
/// "lose" their flows and settings across a rename.
fn migrate_old_data(app: &tauri::AppHandle) {
    let Ok(new_dir) = app.path().app_data_dir() else {
        return;
    };
    // If we already have data here, leave everything alone.
    if new_dir.join("rounds").exists() || new_dir.join("config").exists() {
        return;
    }
    let Some(parent) = new_dir.parent() else {
        return;
    };
    for old in ["com.avisawhney.debate-flow"] {
        let old_dir = parent.join(old);
        if old_dir.exists() && old_dir != new_dir {
            let _ = fs::create_dir_all(&new_dir);
            copy_dir(&old_dir, &new_dir);
            return;
        }
    }
}

fn copy_dir(from: &Path, to: &Path) {
    let Ok(entries) = fs::read_dir(from) else {
        return;
    };
    for entry in entries.flatten() {
        let src = entry.path();
        let dst = to.join(entry.file_name());
        if src.is_dir() {
            let _ = fs::create_dir_all(&dst);
            copy_dir(&src, &dst);
        } else {
            let _ = fs::copy(&src, &dst);
        }
    }
}

fn rounds_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("rounds");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn round_path(app: &tauri::AppHandle, id: &str) -> Result<PathBuf, String> {
    // Guard against path traversal in ids.
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("invalid round id".into());
    }
    Ok(rounds_dir(app)?.join(format!("{id}.json")))
}

#[tauri::command(async)]
fn save_round(app: tauri::AppHandle, id: String, json: String) -> Result<(), String> {
    let _io = io_lock();
    let path = round_path(&app, &id)?;

    // Keep ONE previous generation alongside the round.
    //
    // The temp-file dance below protects against a crash MID-write, but nothing
    // protected against a *successful* write of bad content — and that is the
    // failure that actually cost a flow: opening a stale .nimbus mirrored its
    // old content over a fully flowed round, with no way back. A single rolling
    // backup makes that recoverable.
    //
    // Rotated at most every 10 minutes: autosave runs on a 400ms debounce plus a
    // 5s heartbeat, so copying megabytes on every flush would be real overhead
    // on the flowing path. `.json.bak` is ignored by list_rounds, which only
    // picks up files whose extension is exactly "json".
    let bak = path.with_extension("json.bak");
    if path.exists() {
        let due = fs::metadata(&bak)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .map(|age| age.as_secs() >= 600)
            .unwrap_or(true);
        if due {
            let _ = fs::copy(&path, &bak); // best effort; never block a save
        }
    }

    // Write via temp file + rename so a crash mid-save can't corrupt a round.
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn load_round(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let _io = io_lock();
    let path = round_path(&app, &id)?;
    fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn delete_round(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let _io = io_lock();
    let path = round_path(&app, &id)?;
    fs::remove_file(path).map_err(|e| e.to_string())
}

/// Write text to any path the user chose in a save dialog (save-to-location).
#[tauri::command(async)]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let _io = io_lock();
    fs::write(path, contents).map_err(|e| e.to_string())
}

/// Read text from a user-chosen path (open a flow file).
#[tauri::command(async)]
fn read_text_file(path: String) -> Result<String, String> {
    let _io = io_lock();
    fs::read_to_string(path).map_err(|e| e.to_string())
}

/// Binary read/write for .xlsx flow files.
#[tauri::command(async)]
fn write_binary_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let _io = io_lock();
    fs::write(path, bytes).map_err(|e| e.to_string())
}

// ---- tournament folders (real directories of flow files) ------------------

#[derive(serde::Serialize)]
struct FlowFile {
    name: String,
    path: String,
    ext: String,
    modified: u64,
    /// Sub-folder inside the tournament this flow sits in ("" when it's directly
    /// in the tournament folder). Adam files rounds into per-round subfolders
    /// ("04---Divya and Grace vs me and Akash"), and a non-recursive listing
    /// simply could not see them — the flow then matched nothing on the
    /// dashboard and showed up under "not in a tournament" as a phantom copy.
    rel: String,
}

#[tauri::command(async)]
fn create_dir(path: String) -> Result<(), String> {
    let _io = io_lock();
    fs::create_dir_all(path).map_err(|e| e.to_string())
}

/// The user's Documents directory, for the default auto-save flow library.
#[tauri::command]
fn documents_dir(app: tauri::AppHandle) -> Result<String, String> {
    app.path()
        .document_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

/// List the .nimbus/.xlsx flows inside a folder (newest first).
#[tauri::command(async)]
fn list_flows(path: String) -> Result<Vec<FlowFile>, String> {
    let root = std::path::Path::new(&path).to_path_buf();
    let mut out = Vec::new();
    // Depth-limited so a tournament folder that happens to sit near a huge tree
    // can't turn the dashboard into a full-disk scan.
    collect_flows(&root, &root, 0, &mut out)?;
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    Ok(out)
}

const FLOW_SCAN_MAX_DEPTH: usize = 4;

fn collect_flows(
    dir: &std::path::Path,
    root: &std::path::Path,
    depth: usize,
    out: &mut Vec<FlowFile>,
) -> Result<(), String> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        // A subfolder we can't read (permissions, a Dropbox placeholder that
        // won't hydrate) must not abort the whole listing.
        Err(e) if depth > 0 => {
            eprintln!("list_flows: skipping {}: {}", dir.display(), e);
            return Ok(());
        }
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // Skip dot-folders and the usual sync/system noise.
            if name.starts_with('.') || name.eq_ignore_ascii_case("node_modules") {
                continue;
            }
            if depth < FLOW_SCAN_MAX_DEPTH {
                collect_flows(&p, root, depth + 1, out)?;
            }
            continue;
        }
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_lowercase())
            .unwrap_or_default();
        if ext == "nimbus" || ext == "xlsx" {
            let name = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            let modified = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let rel = p
                .parent()
                .and_then(|d| d.strip_prefix(root).ok())
                .map(|r| r.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push(FlowFile {
                name,
                path: p.to_string_lossy().to_string(),
                ext,
                modified,
                rel,
            });
        }
    }
    Ok(())
}

#[derive(serde::Serialize)]
struct SubDir {
    name: String,
    path: String,
}

/// Immediate sub-folders of a directory (non-recursive), skipping dot- and
/// system folders. Used to discover tournament folders that live inside the
/// home library's `tournaments/` folder — including empty ones, which a flow
/// listing can't see. Returns an empty list if the folder doesn't exist yet.
#[tauri::command(async)]
fn list_subdirs(path: String) -> Result<Vec<SubDir>, String> {
    let root = Path::new(&path);
    let mut out = Vec::new();
    let entries = match fs::read_dir(root) {
        Ok(e) => e,
        Err(_) => return Ok(out), // no folder yet = no tournaments
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name.eq_ignore_ascii_case("node_modules") {
            continue;
        }
        out.push(SubDir {
            name,
            path: entry.path().to_string_lossy().to_string(),
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// Move (or rename) a file or folder — used to move a flow between tournament
/// folders, and to rename the home library folder in the one-time migration.
#[tauri::command(async)]
fn move_path(from: String, to: String) -> Result<(), String> {
    let _io = io_lock();
    fs::rename(from, to).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn delete_path(path: String) -> Result<(), String> {
    let _io = io_lock();
    fs::remove_file(path).map_err(|e| e.to_string())
}

/// Whether a folder still exists (a linked tournament may have been deleted).
#[tauri::command(async)]
fn dir_exists(path: String) -> bool {
    Path::new(&path).is_dir()
}

/// Is there already a file at this exact path? Used to stop a rename from
/// silently writing over a DIFFERENT flow that happens to share the new name —
/// both rename paths write-then-delete, so a collision destroyed the other file
/// outright with no error.
#[tauri::command(async)]
fn file_exists(path: String) -> bool {
    Path::new(&path).is_file()
}

#[tauri::command(async)]
fn read_binary_file(path: String) -> Result<Vec<u8>, String> {
    let _io = io_lock();
    fs::read(path).map_err(|e| e.to_string())
}

/// Returns the raw JSON of every saved round; the frontend derives metadata.
#[tauri::command(async)]
fn list_rounds(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = rounds_dir(&app)?;
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("json") {
            if let Ok(contents) = fs::read_to_string(&path) {
                out.push(contents);
            }
        }
    }
    Ok(out)
}

/// The dashboard's listing of every saved round - only the fields it shows
/// (`RoundMeta` in types.ts), not the rounds themselves.
///
/// ⚠ Speed, not behaviour: `list_rounds` shipped every round in full (59 MB
/// across 143 rounds on Adam's machine) over IPC to be JSON-parsed in the
/// webview, on every trip to the home screen and after every delete - and it
/// grew with every round flowed. This reads each file here, keeps the result
/// per file until its modified time changes, and returns a few KB.
#[tauri::command(async)]
fn list_round_metas(app: tauri::AppHandle) -> Result<Vec<serde_json::Value>, String> {
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::OnceLock;
    use std::time::SystemTime;
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (SystemTime, u64, Value)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));

    let dir = rounds_dir(&app)?;
    let mut out = Vec::new();
    let mut seen = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(md) = entry.metadata() else { continue };
        let stamp = md.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let len = md.len();
        seen.push(path.clone());
        if let Some((t, l, meta)) = cache.lock().unwrap().get(&path) {
            if *t == stamp && *l == len {
                out.push(meta.clone());
                continue;
            }
        }
        // Same rule as before: a file that isn't valid JSON is skipped.
        let Ok(contents) = fs::read_to_string(&path) else { continue };
        let Ok(r) = serde_json::from_str::<Value>(&contents) else { continue };
        let sheets: Vec<Value> = r
            .get("sheets")
            .and_then(|s| s.as_array())
            .map(|a| {
                a.iter()
                    .map(|s| json!({ "title": s.get("title"), "kind": s.get("kind"), "color": s.get("color") }))
                    .collect()
            })
            .unwrap_or_default();
        let meta = json!({
            "id": r.get("id"),
            "name": r.get("name"),
            "tournament": r.get("tournament"),
            "opponent": r.get("opponent"),
            "templateName": r.get("template").and_then(|t| t.get("name")),
            "sheets": sheets,
            "updatedAt": r.get("updatedAt"),
            "filePath": r.get("filePath"),
        });
        cache.lock().unwrap().insert(path, (stamp, len, meta.clone()));
        out.push(meta);
    }
    // Forget deleted rounds so the cache can't grow without bound.
    cache.lock().unwrap().retain(|p, _| seen.contains(p));
    Ok(out)
}

// ---- config blobs (settings, macros, snippets, folders) -------------------
// Stored as JSON files so user customization survives webview storage wipes.

fn config_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("invalid blob name".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("config");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{name}.json")))
}

#[tauri::command(async)]
fn save_blob(app: tauri::AppHandle, name: String, json: String) -> Result<(), String> {
    let _io = io_lock();
    let path = config_path(&app, &name)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn load_blob(app: tauri::AppHandle, name: String) -> Result<String, String> {
    let _io = io_lock();
    let path = config_path(&app, &name)?;
    fs::read_to_string(path).map_err(|e| e.to_string())
}

/// Write an export bundle into the user's Downloads folder; returns the path.
#[tauri::command(async)]
fn export_to_downloads(
    app: tauri::AppHandle,
    filename: String,
    json: String,
) -> Result<String, String> {
    let _io = io_lock();
    if !filename
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        || filename.contains("..")
    {
        return Err("invalid filename".into());
    }
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let path = dir.join(filename);
    fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
// Zoom gestures on Windows. WebView2 has TWO switches, and they work differently:
//
//   IsZoomControlEnabled — Ctrl + mouse wheel and Ctrl +/-. Off: the page still
//       gets those events, WebView2 just doesn't zoom by itself.
//   IsPinchZoomEnabled   — touchpad / touchscreen pinch. It must be ON: when it
//       is off the pinch is thrown away and the page is told NOTHING. On, a
//       touchpad pinch arrives as ctrl+wheel (src/lib/util/pinch.ts), and
//       `guardPageZoom` there stops it magnifying the whole window.
//
// wry turns both off when it creates the webview, and a change only counts if it
// is made before the first page loads - on_page_load is already too late. So
// this runs from a plugin's on_webview_ready. (Checked 2026-12-11 with injected
// touchpad pinches: off = 0 events, on = one per frame.)
#[cfg(windows)]
fn own_zoom_gestures<R: tauri::Runtime>(win: &tauri::Webview<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings5;
    use windows::core::Interface;

    let _ = win.with_webview(|webview| unsafe {
        if let Ok(core) = webview.controller().CoreWebView2() {
            if let Ok(settings) = core.Settings() {
                let _ = settings.SetIsZoomControlEnabled(false);
                // IsPinchZoomEnabled lives on the Settings5 interface, so it has
                // to be queried for; older runtimes simply won't have it.
                if let Ok(s5) = settings.cast::<ICoreWebView2Settings5>() {
                    let _ = s5.SetIsPinchZoomEnabled(true);
                }
            }
        }
    });
}

/// Applies the zoom switches to EVERY webview the moment it exists, including
/// the pop-out windows JS creates later.
fn zoom_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("nimbus-zoom")
        .on_webview_ready(|_webview| {
            #[cfg(windows)]
            own_zoom_gestures(&_webview);
        })
        .build()
}

/// ⛔ "---" must stay "---" (Verbatim separator: 1NC---K, Adv---Costs).
/// macOS "smart dashes" makes WebKit rewrite "--"/"---" into an em/en dash
/// inside our webview. WebKit's TextChecker asks the app's own preferences
/// for `WebAutomaticDashSubstitutionEnabled` first (falling back to the
/// system-wide NSSpellChecker setting only when it's absent), so writing
/// false into Nimbus's OWN domain switches it off for Nimbus alone - the
/// user's system setting and every other app are untouched. Must run before
/// the webview is created. Plain CoreFoundation C calls: no new dependency.
#[cfg(target_os = "macos")]
fn disable_smart_dashes() {
    use std::ffi::{c_char, c_void};
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanFalse: *const c_void;
        static kCFPreferencesCurrentApplication: *const c_void;
        fn CFStringCreateWithCString(alloc: *const c_void, s: *const c_char, enc: u32) -> *const c_void;
        fn CFPreferencesSetAppValue(key: *const c_void, value: *const c_void, app: *const c_void);
        fn CFPreferencesAppSynchronize(app: *const c_void) -> u8;
        fn CFRelease(cf: *const c_void);
    }
    const UTF8: u32 = 0x0800_0100; // kCFStringEncodingUTF8
    unsafe {
        for key in [
            c"WebAutomaticDashSubstitutionEnabled",
            c"NSAutomaticDashSubstitutionEnabled",
        ] {
            let k = CFStringCreateWithCString(std::ptr::null(), key.as_ptr(), UTF8);
            if !k.is_null() {
                CFPreferencesSetAppValue(k, kCFBooleanFalse, kCFPreferencesCurrentApplication);
                CFRelease(k);
            }
        }
        CFPreferencesAppSynchronize(kCFPreferencesCurrentApplication);
    }
}

/// Keep Nimbus's webviews running at full speed in the background (Windows).
///
/// In a round Nimbus usually sits BEHIND CardMirror/Word. WebView2 then slows the
/// page's timers - to about once a minute after a while - so partner pings stop,
/// the connection's own "is it still alive?" check misfires, and a reconnect
/// waits until someone clicks back into Nimbus. That was the "Partner ·
/// disconnected" that wasn't (Adam, 1.7.7).
///
/// ⚠ Set through WebView2's own environment variable, NOT `additionalBrowserArgs`
/// in tauri.conf: every webview in the process must be created with identical
/// arguments, and the pop-out doc/timer windows are made from JS, which can't
/// pass them - a mismatch makes the pop-out fail to open. The variable applies to
/// every environment this process creates, so they always match. wry's own
/// defaults (`--disable-features=msWebOOUI,…`) are repeated here so they hold
/// whether WebView2 merges the variable with them or lets it take precedence.
/// A user who has set the variable themselves is left alone.
#[cfg(windows)]
fn keep_webviews_awake() {
    const KEY: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
    if std::env::var_os(KEY).is_none() {
        std::env::set_var(
            KEY,
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,IntensiveWakeUpThrottling \
             --disable-background-timer-throttling --disable-renderer-backgrounding",
        );
    }
}

pub fn run() {
    #[cfg(target_os = "macos")]
    disable_smart_dashes();
    // Before the Builder: the variable must be set before any webview exists.
    #[cfg(windows)]
    keep_webviews_awake();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Start/pause and reset for the POPPED-OUT timer while another app
        // (CardMirror) has focus. The timer window registers its shortcuts only
        // while it is open, so they are never held otherwise.
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Remember a .nimbus file passed on the command line (Windows/Linux).
        .manage(PendingFile(Mutex::new(file_from_args())))
        .plugin(zoom_plugin())
        .setup(|app| {
            migrate_old_data(app.handle());
            // Register Nimbus as a CardMirror "flow app": a queue plus a loopback
            // server the Nimbus CardMirror plugin pulls cards from. Best effort —
            // if the bind fails, sends simply fall back to the clipboard, and the
            // built-in speech doc is unaffected either way.
            let queue =
                std::sync::Arc::new(std::sync::Mutex::new(Vec::<flowapp::QueuedCard>::new()));
            app.manage(flowapp::FlowQueue(queue.clone()));
            flowapp::start(app.handle().clone(), queue);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            save_round,
            load_round,
            delete_round,
            list_rounds,
            list_round_metas,
            save_blob,
            load_blob,
            export_to_downloads,
            write_text_file,
            read_text_file,
            write_binary_file,
            read_binary_file,
            take_pending_file,
            force_quit,
            create_dir,
            documents_dir,
            list_flows,
            list_subdirs,
            move_path,
            delete_path,
            dir_exists,
            file_exists,
            scan_library_roots,
            cmbridge::cm_ping,
            cmbridge::cm_list_docs,
            cmbridge::cm_insert,
            cmbridge::cm_insert_html,
            cmbridge::cm_jump,
            flowapp::cm_queue_card
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, _event| {
            // On quit, remove our bridge session file so CardMirror stops seeing
            // Nimbus as running. The identity file (nimbus.json) is left in place
            // by design — it advertises that Nimbus exists, not that it's up.
            if let tauri::RunEvent::Exit = _event {
                // Ownership-checked: a quick restart would otherwise have the
                // OLD process delete the NEW one's session file (see flowapp).
                flowapp::remove_session_if_ours(_app_handle);
            }
            // macOS delivers "open with" as an Opened event (app cold or warm).
            // The Opened variant doesn't exist on Windows/Linux, so gate it.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                for url in urls {
                    if let Ok(path) = url.to_file_path() {
                        let p = path.to_string_lossy().to_string();
                        if let Some(state) = _app_handle.try_state::<PendingFile>() {
                            *state.0.lock().unwrap() = Some(p.clone());
                        }
                        // If the webview is already up, tell it to load now.
                        let _ = _app_handle.emit("open-file", p);
                    }
                }
            }
        });
}
