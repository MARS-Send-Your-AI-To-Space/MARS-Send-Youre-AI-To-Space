use crate::{
    authority::{CallerContext, WindowKind},
    errors::{DesktopHostTransportError, TransportCode},
    keychain::{Credentials, OsKeychain},
    profile::TauriProfilePaths,
    project::Project,
    settings::Settings,
};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, RwLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    ipc::{InvokeBody, Request},
    Manager, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;

const RESPONSE_LIMIT: usize = 4 * 1024 * 1024 + 64 * 1024;
const WORKBENCH_METHODS: &[&str] = &[
    "workbench.describe",
    "tasks.list",
    "tasks.inspect",
    "tasks.events",
    "tasks.artifact",
    "tasks.diff",
    "tasks.changes",
    "tasks.verification",
    "tasks.evidence",
    "tasks.journal",
    "tasks.create",
    "tasks.combine",
    "tasks.start",
    "tasks.resume",
    "tasks.steer",
    "tasks.cancel",
    "tasks.export",
    "tasks.gitHandoff",
    "models.list",
    "skills.list",
    "folders.list",
    "folders.create",
    "folders.update",
    "folders.reorder",
    "folders.delete",
    "folders.assign_session",
];
const TEAM_METHODS: &[&str] = &[
    "team.state",
    "team.open",
    "team.send",
    "team.markRead",
    "team.setPinned",
    "team.setReaction",
    "team.resolveReference",
    "team.search",
    "team.searchCode",
    "team.switchViewer",
];

pub(crate) struct DesktopHost {
    pub profile: TauriProfilePaths,
    pub project: RwLock<Project>,
    pub project_busy: AtomicBool,
    pub closing: AtomicBool,
    pub workbench_change: Mutex<()>,
    pub task_launch: RwLock<()>,
    pub credentials: Credentials,
    pub settings: Settings,
    pub model_generation: AtomicU64,
    pub assistant_busy: AtomicBool,
    pub welcome: Mutex<crate::windows::Welcome>,
    pub journal_gate: Mutex<()>,
    pub diagnostic_send: AtomicBool,
    pub diagnostic_generation: AtomicU64,
    pub extension_busy: AtomicBool,
    pub account: crate::account::AccountState,
    pub cloud: crate::cloud::Cloud,
    pub ide_command: Mutex<crate::ide::CommandPhase>,
    pub resources: PathBuf,
    patch_busy: AtomicBool,
}

impl DesktopHost {
    pub fn new(profile: TauriProfilePaths, resources: PathBuf, project: Project) -> Self {
        let credentials = Credentials::new(&profile, OsKeychain);
        let settings = Settings::new(&profile);
        let account = crate::account::AccountState::new(&profile);
        let cloud = crate::cloud::Cloud::default();
        Self {
            profile,
            project: RwLock::new(project),
            project_busy: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            workbench_change: Mutex::new(()),
            task_launch: RwLock::new(()),
            credentials,
            settings,
            model_generation: AtomicU64::new(0),
            assistant_busy: AtomicBool::new(false),
            welcome: Mutex::default(),
            journal_gate: Mutex::new(()),
            diagnostic_send: AtomicBool::new(false),
            diagnostic_generation: AtomicU64::new(0),
            extension_busy: AtomicBool::new(false),
            account,
            cloud,
            ide_command: Mutex::default(),
            resources,
            patch_busy: AtomicBool::new(false),
        }
    }

    pub(crate) fn workspace_id(&self) -> String {
        self.current_project().id()
    }

    pub(crate) fn current_project(&self) -> Project {
        self.project
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

pub(crate) fn permits(
    window: &WebviewWindow,
    kind: WindowKind,
    managed: bool,
    login_pending: bool,
) -> bool {
    if kind != WindowKind::Login && !window.state::<DesktopHost>().account.permits_primary() {
        return false;
    }
    // Tauri command arguments do not expose a frame identifier. Exact navigation
    // and frame-src 'none' restrict this app's IPC to its top-level document.
    window.url().is_ok_and(|url| {
        CallerContext {
            label: window.label(),
            url: &url,
            is_main_frame: true,
            managed_mode: true,
            login_pending,
        }
        .permits(kind, managed)
    })
}

pub(crate) fn payload<'a>(request: &'a Request<'_>) -> Option<&'a Value> {
    let InvokeBody::Json(value) = request.body() else {
        return None;
    };
    let object = value.as_object()?;
    if object.len() == 1 {
        object.get("payload")
    } else {
        None
    }
}

fn envelope(value: &Value) -> Option<&str> {
    let object = value.as_object()?;
    if object.len() != 2 || !object.contains_key("params") {
        return None;
    }
    object.get("method")?.as_str()
}

fn workbench_failure(kind: &str, message: &'static str) -> Value {
    json!({ "ok": false, "error": { "kind": kind, "message": message } })
}

pub(crate) fn run_service(
    channel: &str,
    payload: Value,
    app: &tauri::AppHandle,
) -> Result<Value, DesktopHostTransportError> {
    let seconds = match channel {
        "assistant-complete" => 60,
        "patch" => 55,
        "workbench"
            if matches!(
                payload["method"].as_str(),
                Some("tasks.gitHandoff" | "tasks.combine" | "tasks.changes")
            ) =>
        {
            120
        }
        _ => 15,
    };
    run_service_until(channel, payload, app, Duration::from_secs(seconds), || {
        false
    })
}

pub(crate) fn run_service_until(
    channel: &str,
    payload: Value,
    app: &tauri::AppHandle,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Result<Value, DesktopHostTransportError> {
    let project = app.state::<DesktopHost>().current_project();
    run_project_service(channel, payload, app, &project, timeout, cancelled)
}

pub(crate) fn run_project_service(
    channel: &str,
    payload: Value,
    app: &tauri::AppHandle,
    project: &Project,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Result<Value, DesktopHostTransportError> {
    let started = Instant::now();
    if cancelled() {
        return Err(TransportCode::Unavailable.into());
    }
    let data = serde_json::to_vec(&payload).map_err(|_| TransportCode::Internal)?;
    let response_limit = if matches!(channel, "cloud" | "cloud-tasks") {
        8_000_000
    } else {
        RESPONSE_LIMIT
    };
    let host = app.state::<DesktopHost>();
    let name = if cfg!(windows) { "bun.exe" } else { "bun" };
    let bundled = host.resources.join(name);
    let bun = if bundled.is_file() {
        bundled
    } else {
        PathBuf::from(name)
    };
    let staged = host.resources.join("desktop-service.js");
    let service = if staged.is_file() {
        staged
    } else {
        host.resources
            .join("apps/shell/src-tauri/service-bridge.ts")
    };
    let mut child = Command::new(bun)
        .arg("--no-env-file")
        .arg(service)
        .arg(channel)
        .arg(project.state.join("connection.json"))
        .arg(&project.source)
        .arg(host.profile.root())
        .current_dir(&host.resources)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| TransportCode::Unavailable)?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let reply = thread::scope(|scope| {
        let input = scope.spawn(move || stdin.write_all(&data));
        let output = scope.spawn(move || {
            let mut bytes = Vec::new();
            stdout
                .take(response_limit as u64 + 1)
                .read_to_end(&mut bytes)?;
            Ok::<_, std::io::Error>(bytes)
        });
        let status = loop {
            if cancelled() || started.elapsed() >= timeout {
                break Err(TransportCode::Unavailable);
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => thread::sleep(Duration::from_millis(10)),
                Err(_) => break Err(TransportCode::Unavailable),
            }
        };
        if status.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let output = output
            .join()
            .map_err(|_| TransportCode::Internal)?
            .map_err(|_| TransportCode::Unavailable)?;
        let sent = input.join().map_err(|_| TransportCode::Internal)?;
        if output.len() > response_limit {
            return Err(TransportCode::InvalidResponse);
        }
        if !status?.success() || sent.is_err() {
            return Err(TransportCode::Unavailable);
        }
        serde_json::from_slice(&output).map_err(|_| TransportCode::InvalidResponse)
    });
    reply.map_err(Into::into)
}

async fn service(
    channel: &'static str,
    value: Value,
    app: tauri::AppHandle,
) -> Result<Value, DesktopHostTransportError> {
    tauri::async_runtime::spawn_blocking(move || run_service(channel, value, &app))
        .await
        .map_err(|_| TransportCode::Internal)?
}

fn renderer_export(params: &Value) -> bool {
    params
        .as_object()
        .is_some_and(|params| !params.contains_key("review_destination"))
}

#[tauri::command]
pub(crate) async fn workbench_rpc(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    let refused =
        || workbench_failure("refused", "The desktop host refused the Workbench request.");
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(refused());
    }
    let Some((value, method)) = payload(&request).and_then(|v| envelope(v).map(|m| (v, m))) else {
        return Ok(refused());
    };
    if !WORKBENCH_METHODS.contains(&method) {
        return Ok(refused());
    }
    if !value["params"].is_object()
        || (method == "tasks.export" && !renderer_export(&value["params"]))
    {
        return Ok(workbench_failure("protocol", "Invalid Workbench request."));
    }
    if matches!(method, "tasks.start" | "tasks.resume") {
        let value = value.clone();
        let project = window.state::<DesktopHost>().current_project();
        return tauri::async_runtime::spawn_blocking(move || {
            let host = window.state::<DesktopHost>();
            let unavailable = || workbench_failure("unavailable", "The Workbench is changing.");
            let Ok(_launch) = host.task_launch.try_read() else {
                return Ok(unavailable());
            };
            if host.closing.load(Ordering::Acquire) || host.current_project() != project {
                return Ok(unavailable());
            }
            run_project_service(
                "workbench",
                value,
                window.app_handle(),
                &project,
                Duration::from_secs(15),
                || host.closing.load(Ordering::Acquire),
            )
        })
        .await
        .map_err(|_| TransportCode::Internal)?;
    }
    service("workbench", value.clone(), window.app_handle().clone()).await
}

#[tauri::command]
pub(crate) async fn team_chat_call(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    let failure = |code| json!({ "ok": false, "code": code });
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(failure("forbidden"));
    }
    let Some((value, method)) = payload(&request).and_then(|v| envelope(v).map(|m| (v, m))) else {
        return Ok(failure("invalid"));
    };
    if !TEAM_METHODS.contains(&method) {
        return Ok(failure("forbidden"));
    }
    if !value["params"].is_object() {
        return Ok(failure("invalid"));
    }
    Ok(service("team", value.clone(), window.app_handle().clone())
        .await
        .unwrap_or_else(|_| failure("unavailable")))
}

pub(crate) struct Busy<'a>(&'a AtomicBool);

impl<'a> Busy<'a> {
    pub(crate) fn claim(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()?;
        Some(Self(flag))
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn choose_folder(window: &WebviewWindow) -> Option<PathBuf> {
    let app = window.app_handle();
    let builder = app.dialog().file().set_title("Save verified patch handoff");
    #[cfg(not(target_os = "linux"))]
    let builder = builder.set_parent(window);
    builder.blocking_pick_folder()?.into_path().ok()
}

fn blocked(reason: &str) -> Value {
    json!({ "status": "blocked", "reason": reason })
}

#[tauri::command]
pub(crate) async fn patch_handoff_save(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(blocked("The desktop host refused the patch handoff."));
    }
    let Some(params) = payload(&request)
        .filter(|params| renderer_export(params))
        .cloned()
    else {
        return Ok(blocked("Invalid patch handoff request."));
    };
    tauri::async_runtime::spawn_blocking(move || {
        let host = window.state::<DesktopHost>();
        let project = host.current_project();
        let Some(_busy) = Busy::claim(&host.patch_busy) else {
            return blocked("A patch handoff is already open.");
        };
        if run_service("patch-validate", params.clone(), window.app_handle())
            != Ok(Value::Bool(true))
        {
            return blocked("Invalid patch handoff request.");
        }
        let Some(destination) = choose_folder(&window) else {
            return json!({ "status": "cancelled" });
        };
        if !permits(&window, WindowKind::Primary, false, false)
            || !destination.is_absolute()
            || project != host.current_project()
        {
            return blocked("The patch handoff is no longer active.");
        }
        run_project_service(
            "patch",
            json!({ "params": params, "destination": destination }),
            window.app_handle(),
            &project,
            Duration::from_secs(55),
            || project != host.current_project(),
        )
        .unwrap_or_else(|_| blocked("Could not save the patch handoff."))
    })
    .await
    .map_err(|_| TransportCode::Internal.into())
}
