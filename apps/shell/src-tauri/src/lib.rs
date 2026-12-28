mod account;
mod assistant;
pub mod authority;
mod cloud;
mod commands;
mod diagnostics;
pub mod errors;
pub mod events;
mod extensions;
pub mod history;
mod ide;
pub mod keychain;
pub mod profile;
mod settings;
mod windows;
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
        .plugin(tauri_plugin_dialog::init())
        .manage(ManagedWorkbench::default())
        .invoke_handler(tauri::generate_handler![
            commands::workbench_rpc,
            commands::team_chat_call,
            commands::patch_handoff_save,
            assistant::assistant_request,
            assistant::assistant_setup,
            ide::ide_call,
            diagnostics::pilot_diagnostics_request,
            account::account_call,
            cloud::cloud_request,
            account::login_submit,
            extensions::extensions_call,
            windows::welcome_claim,
            windows::welcome_present,
            windows::welcome_finish,
            windows::menu_act,
            settings::model_settings_has_key,
            settings::model_settings_set_key,
            settings::model_settings_open_key_page,
            settings::model_settings_list_providers,
            settings::model_settings_set_active_chat_provider,
            settings::model_settings_add_custom_provider,
            settings::model_settings_remove_custom_provider,
        ])
        .setup(|app| {
            let config_dir = app.path().config_dir()?;
            let profile = TauriProfileConfig::from_env(&config_dir, None).create()?;
            windows::prepare_intro(profile.root());
            let webview_data = profile.private_subdir(Path::new("webview"))?;
            let source = profile.private_subdir(Path::new("demo-project"))?;
            let state = profile.workbench_dir()?;
            let resources = workbench_resources()?;
            let help = windows::help_menu(app)?;
            app.set_menu(help)?;
            let mut spec = WorkbenchSpec::bun(resources.clone());
            spec.init = Some(serde_json::to_value(WorkbenchInit {
                source: source.clone(),
                state: state.clone(),
            })?);
            let workbench = WorkbenchSupervisor::start(spec)?;
            let handle = app.handle().clone();
            workbench.on_extension_expired(move || {
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if let Some(main) =
                        app.get_webview_window(authority::WindowKind::Primary.label())
                    {
                        let _ = events::emit(&main, events::EXTENSIONS_CHANGED, ());
                    }
                });
            });
            app.manage(commands::DesktopHost::new(
                profile, resources, source, state,
            ));

            let main = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::NotFound, "Main window is not configured")
                })?;
            let needs_login = !app
                .state::<commands::DesktopHost>()
                .account
                .permits_primary();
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
            let primary = window
                .visible(!needs_login)
                .initialization_script(windows::ADAPTER)
                .devtools(false)
                .on_navigation(move |url| {
                    authority::WindowKind::Primary.allows_url(url)
                        || (url.host_str().is_some_and(|host| {
                            matches!(host, "localhost" | "127.0.0.1" | "[::1]")
                        }) && matches!(url.scheme(), "http" | "https")
                            && allowed_navigation(url, dev_url.as_ref()))
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            if needs_login {
                let _ = account::open_login(&primary, false)?;
            }
            *app.state::<ManagedWorkbench>()
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(workbench);
            Ok(())
        })
        .on_menu_event(|app, event| {
            if let Some(main) = app.get_webview_window(authority::WindowKind::Primary.label()) {
                windows::help_action(&main, event.id().as_ref());
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && matches!(
                    event,
                    WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                )
            {
                window
                    .state::<commands::DesktopHost>()
                    .model_generation
                    .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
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
    if cfg!(all(debug_assertions, not(feature = "custom-protocol"))) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .canonicalize();
    }
    Ok(std::env::current_exe()?.with_file_name("workbench"))
}
