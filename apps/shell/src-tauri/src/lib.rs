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
            let resources = std::env::current_exe()?.with_file_name("workbench");
            let resources = if cfg!(all(debug_assertions, not(feature = "custom-protocol")))
                && !resources
                    .join("apps/shell/src/runtime/workbench.ts")
                    .is_file()
            {
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../../..")
                    .canonicalize()?
            } else {
                resources
            };
            let mut spec = WorkbenchSpec::bun(resources);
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
            WebviewWindowBuilder::from_config(app, main)?
                .data_directory(webview_data)
                .devtools(false)
                .on_navigation(|url| {
                    matches!(
                        (url.scheme(), url.host_str()),
                        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
                    ) && url.port().is_none()
                })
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
