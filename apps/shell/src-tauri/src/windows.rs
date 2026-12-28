use crate::{
    authority::WindowKind,
    commands::{payload, permits, DesktopHost},
    errors::{DesktopHostTransportError, TransportCode},
    events,
};
use serde_json::Value;
use std::{
    fs::{self, OpenOptions},
    path::Path,
    sync::atomic::Ordering,
};
use tauri::{
    ipc::Request,
    menu::{Menu, MenuItem, Submenu},
    webview::NewWindowResponse,
    Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};

pub(crate) const ADAPTER: &str = include_str!("../desktop-adapter.js");

pub(crate) fn secondary_window<'a>(
    app: &'a tauri::AppHandle,
    kind: WindowKind,
    directory: std::path::PathBuf,
) -> WebviewWindowBuilder<'a, Wry, tauri::AppHandle> {
    let builder = WebviewWindowBuilder::new(app, kind.label(), WebviewUrl::App(kind.page().into()))
        .devtools(false)
        .on_navigation(move |url| kind.allows_url(url))
        .on_new_window(|_, _| NewWindowResponse::Deny);
    #[cfg(not(target_os = "macos"))]
    return builder.data_directory(directory);
    #[cfg(target_os = "macos")]
    {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(directory.as_os_str().as_encoded_bytes());
        builder.profile_identifier(hash[..16].try_into().unwrap())
    }
}

pub(crate) fn prepare_intro(root: &Path) {
    let is_new = fs::read_dir(root).is_ok_and(|mut entries| entries.next().is_none());
    if is_new {
        let _ = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(root.join("welcome-intro.pending"));
    }
}

pub(crate) fn help_menu(app: &tauri::App) -> tauri::Result<Menu<Wry>> {
    let replay = MenuItem::with_id(app, "mars-replay", "Replay Welcome", true, None::<&str>)?;
    let sample = MenuItem::with_id(app, "mars-sample", "Recorded Sample", true, None::<&str>)?;
    let help = Submenu::with_items(app, "Help", true, &[&replay, &sample])?;
    Menu::with_items(app, &[&help])
}

pub(crate) fn help_action(window: &WebviewWindow, action: &str) {
    if permits(window, WindowKind::Primary, true, false) {
        match action {
            "mars-replay" => {
                let _ = replay(window);
            }
            "mars-sample" => {
                let _ = events::emit(window, events::HELP_RECORDED_SAMPLE, ());
            }
            _ => {}
        }
    }
}

fn replay(window: &WebviewWindow) -> tauri::Result<()> {
    let host = window.state::<DesktopHost>();
    if host
        .welcome_claimed
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        events::emit(window, events::HELP_REPLAY_INTRO, ())
    } else {
        Ok(())
    }
}

pub(crate) fn open_settings(primary: &WebviewWindow) -> tauri::Result<()> {
    let kind = WindowKind::Settings;
    let app = primary.app_handle();
    if let Some(window) = app.get_webview_window(kind.label()) {
        return window.set_focus();
    }
    let directory = app
        .state::<DesktopHost>()
        .profile
        .private_subdir(Path::new("settings-webview"))?;
    secondary_window(app, kind, directory)
        .title("MARS Model Settings")
        .inner_size(760.0, 640.0)
        .parent(primary)?
        .initialization_script(ADAPTER)
        .build()?;
    Ok(())
}

#[tauri::command]
pub(crate) fn welcome_claim(window: WebviewWindow) -> bool {
    if !permits(&window, WindowKind::Primary, true, false) {
        return false;
    }
    let host = window.state::<DesktopHost>();
    host.profile.root().join("welcome-intro.pending").is_file()
        && host
            .welcome_claimed
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
}

#[tauri::command]
pub(crate) fn welcome_present(window: WebviewWindow) {
    if permits(&window, WindowKind::Primary, true, false)
        && window
            .state::<DesktopHost>()
            .welcome_claimed
            .load(Ordering::Acquire)
    {
        let _ = window.show();
    }
}

#[tauri::command]
pub(crate) fn welcome_finish(window: WebviewWindow) {
    if !permits(&window, WindowKind::Primary, true, false) {
        return;
    }
    let host = window.state::<DesktopHost>();
    if host.welcome_claimed.swap(false, Ordering::AcqRel) {
        let root = host.profile.root();
        let _ = std::fs::rename(
            root.join("welcome-intro.pending"),
            root.join("welcome-intro.seen"),
        );
    }
}

const MENU_ACTIONS: &[&str] = &[
    "open-project",
    "open-demo",
    "open-verification-example",
    "setup-verification",
    "model-settings",
    "close-window",
    "undo",
    "redo",
    "cut",
    "copy",
    "paste",
    "select-all",
    "replay-intro",
];

#[tauri::command]
pub(crate) fn menu_act(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<(), DesktopHostTransportError> {
    if !permits(&window, WindowKind::Primary, true, false) {
        return Err(TransportCode::Refused.into());
    }
    let Some(action) = payload(&request)
        .and_then(Value::as_str)
        .filter(|action| MENU_ACTIONS.contains(action))
    else {
        return Err(TransportCode::Refused.into());
    };
    let run = window.clone();
    let work = match action {
        "model-settings" => window.run_on_main_thread(move || {
            let _ = open_settings(&run);
        }),
        "close-window" => window.run_on_main_thread(move || {
            let _ = run.close();
        }),
        action @ ("undo" | "redo") => events::emit(&window, events::IDE_EDIT, action),
        "cut" => window.eval("document.execCommand('cut')"),
        "copy" => window.eval("document.execCommand('copy')"),
        "paste" => window.eval("document.execCommand('paste')"),
        "select-all" => window.eval("document.execCommand('selectAll')"),
        "replay-intro" => replay(&window),
        _ => return Err(TransportCode::Unavailable.into()),
    };
    work.map_err(|_| TransportCode::Internal.into())
}
