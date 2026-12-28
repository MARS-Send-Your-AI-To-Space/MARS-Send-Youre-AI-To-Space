pub mod profile;
pub mod workbench;

use profile::TauriProfileConfig;
use serde::Serialize;
use std::{
    io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{webview::NewWindowResponse, Manager, RunEvent, WebviewWindowBuilder, WindowEvent};
use workbench::{WorkbenchSpec, WorkbenchSupervisor};

type ManagedWorkbench = Mutex<Option<WorkbenchSupervisor>>;

#[derive(Serialize)]
struct WorkbenchInit {
    source: PathBuf,
    state: PathBuf,
}

pub fn run() {
    tauri::Builder::default()
        .manage(ManagedWorkbench::default())
        .setup(|app| {
            let config_dir = app.path().config_dir()?;
            let profile = TauriProfileConfig::from_env(&config_dir, None).create()?;
            let webview_data = profile.private_subdir(Path::new("webview"))?;
            let source = profile.private_subdir(Path::new("demo-project"))?;
            let state = profile.workbench_dir()?;
            let mut spec = WorkbenchSpec::bun(workbench_resources()?);
            spec.init = Some(serde_json::to_value(WorkbenchInit { source, state })?);
            let workbench = WorkbenchSupervisor::start(spec)?;

            let main = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, "Main window is not configured")
                })?;
            let dev_url = app.config().build.dev_url.clone();
            let window = WebviewWindowBuilder::from_config(app, main)?;
            #[cfg(not(target_os = "macos"))]
            let window = window.data_directory(webview_data);
            #[cfg(target_os = "macos")]
            let window = if objc2::available!(macos = 14.0) {
                use sha2::{Digest, Sha256};
                let hash = Sha256::digest(webview_data.as_os_str().as_encoded_bytes());
                window.profile_identifier(hash[..16].try_into().unwrap())
            } else {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "The Tauri pilot requires macOS 14 or later for isolated persistent profiles",
                )
                .into());
            };
            window
                .devtools(false)
                .on_navigation(move |url| allowed_navigation(url, dev_url.as_ref()))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            *app.state::<ManagedWorkbench>()
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(workbench);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && matches!(
                    event,
                    WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                )
            {
                stop_workbench(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("could not build the MARS Tauri shell")
        .run(|app, event| {
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                stop_workbench(app);
            }
        });
}

fn stop_workbench(app: &tauri::AppHandle) {
    let workbench = app
        .state::<ManagedWorkbench>()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    if let Some(mut workbench) = workbench {
        if let Err(error) = workbench.stop() {
            eprintln!("Could not stop the MARS workbench: {error}");
        }
    }
}

fn allowed_navigation(url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
    ) && url.port().is_none()
    {
        return true;
    }
    cfg!(all(debug_assertions, not(feature = "custom-protocol")))
        && matches!(url.scheme(), "http" | "https")
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        && dev_url.is_some_and(|dev| dev.origin() == url.origin())
}

#[test]
fn only_the_configured_loopback_origin_is_allowed_in_development() {
    let dev = tauri::Url::parse("http://127.0.0.1:1430").unwrap();
    let allowed = |url| allowed_navigation(&tauri::Url::parse(url).unwrap(), Some(&dev));
    assert!(allowed("tauri://localhost/"));
    assert_eq!(
        allowed("http://127.0.0.1:1430/index.html"),
        cfg!(all(debug_assertions, not(feature = "custom-protocol")))
    );
    assert!(!allowed("http://127.0.0.1:1431"));
    assert!(!allowed("https://example.org"));
    assert!(!allowed_navigation(&dev, None));
}

fn workbench_resources() -> io::Result<PathBuf> {
    let resources = std::env::current_exe()?.with_file_name("workbench");
    Ok(
        if cfg!(all(debug_assertions, not(feature = "custom-protocol")))
            && !resources
                .join("apps/shell/src/runtime/workbench.ts")
                .is_file()
        {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../..")
                .canonicalize()?
        } else {
            resources
        },
    )
}
