use crate::{
    authority::WindowKind,
    commands::{payload, permits, run_service, run_service_until, Busy, DesktopHost},
    history::{redact, valid_workspace, Chat, History},
    profile::TauriProfilePaths,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    fs,
    io::{self, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{ipc::Request, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use uuid::Uuid;

#[derive(Default)]
pub(crate) struct Cloud {
    busy: AtomicBool,
    cancellation: AtomicU64,
    status: Mutex<Status>,
}

#[derive(Clone, Default)]
struct Status {
    pending: Option<String>,
    account: Option<Account>,
    providers: Vec<String>,
    available: bool,
}

#[derive(Clone, Deserialize)]
struct Account {
    user: User,
    origin: String,
    access_token: String,
    refresh_token: String,
    #[serde(skip)]
    generation: Option<u64>,
}

#[derive(Clone, Deserialize)]
struct User {
    id: String,
    email: String,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    origin: String,
    owner: String,
    workspace: String,
}

impl Binding {
    fn for_account(account: &Account, workspace: &str) -> Self {
        Self {
            origin: account.origin.clone(),
            owner: account.user.id.clone(),
            workspace: workspace.into(),
        }
    }

    fn read(path: &Path) -> io::Result<Option<Self>> {
        match fs::symlink_metadata(path) {
            Ok(metadata) if metadata.is_file() && metadata.len() <= 4096 => {
                Ok(Some(serde_json::from_slice(&fs::read(path)?)?))
            }
            Ok(_) => Err(io::ErrorKind::InvalidData.into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn bind(&self, path: &Path) -> io::Result<bool> {
        if let Some(existing) = Self::read(path)? {
            return Ok(existing == *self);
        }
        let temp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        let result = (|| {
            file.write_all(&serde_json::to_vec(self)?)?;
            file.sync_all()?;
            fs::hard_link(&temp, path)
        })();
        drop(file);
        let _ = fs::remove_file(&temp);
        match result {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                Ok(Self::read(path)?.as_ref() == Some(self))
            }
            Err(error) => Err(error),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Status,
    Sync,
    Disconnect,
    CancelOAuth,
    DeleteHistory,
    Resume,
    #[serde(rename = "oauth")]
    OAuth {
        provider: String,
        workspace: String,
    },
    Email {
        email: String,
    },
    Verify {
        code: String,
        workspace: String,
    },
}

fn parse(value: Value) -> Option<Action> {
    let fields = value.as_object()?.len();
    let action = serde_json::from_value::<Action>(value).ok()?;
    match &action {
        Action::Status
        | Action::Sync
        | Action::Disconnect
        | Action::CancelOAuth
        | Action::DeleteHistory
        | Action::Resume
            if fields != 1 =>
        {
            return None
        }
        Action::OAuth {
            provider,
            workspace,
        } if !valid_workspace(workspace)
            || !matches!(provider.as_str(), "google" | "github" | "apple" | "azure") =>
        {
            None
        }
        Action::Verify { code, workspace }
            if !valid_workspace(workspace)
                || !(6..=10).contains(&code.len())
                || !code.bytes().all(|b| b.is_ascii_digit()) =>
        {
            None
        }
        Action::Email { email }
            if email.trim().len() > 254
                || email.trim().chars().any(char::is_whitespace)
                || !email.trim().split_once('@').is_some_and(|(name, domain)| {
                    !name.is_empty() && domain.contains('.') && !domain.contains('@')
                }) =>
        {
            None
        }
        _ => Some(action),
    }
}

impl Cloud {
    fn bind(
        &self,
        profile: &TauriProfilePaths,
        workspace: &str,
        account: &Account,
    ) -> io::Result<bool> {
        let directory = profile.private_subdir(Path::new("local-account"))?;
        Binding::for_account(account, workspace).bind(&directory.join("cloud-account.json"))
    }

    pub(crate) fn begin_project_switch(&self) -> Option<Busy<'_>> {
        Busy::claim(&self.busy)
    }

    pub(crate) fn unlink_project(&self) {
        let mut state = self.status.lock().unwrap_or_else(|e| e.into_inner());
        state.account = None;
        state.pending = None;
    }

    fn cancelled(&self, operation: &str, generation: u64) -> bool {
        operation == "oauth" && self.cancellation.load(Ordering::Acquire) != generation
    }

    fn snapshot(&self, message: &str, tasks: Value) -> Value {
        let state = self
            .status
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let phase = match &state.account {
            Some(account) if account.generation.is_none() => "paused",
            Some(_) => "connected",
            None if state.pending.is_some() => "code",
            None if state.available => "off",
            None => "unavailable",
        };
        json!({ "phase": phase, "message": message, "providers": state.providers, "tasks": tasks })
    }
}

fn confirm(window: &WebviewWindow, message: String) -> bool {
    window
        .dialog()
        .message(message)
        .title("MARS Cloud")
        .parent(window)
        .buttons(MessageDialogButtons::OkCancel)
        .blocking_show()
}

fn task_title(text: &str) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 100
        })
        .collect()
}

fn snapshot(mut chats: Vec<Chat>, tasks: &[&Value]) -> Value {
    chats.sort_by_cached_key(|chat| (chat.id.to_ascii_lowercase(), Reverse(chat.id.clone())));
    json!({"version":1,"chats":chats,"tasks":tasks})
}

fn dispatch(window: &WebviewWindow, action: Action, forks: &mut Vec<Value>) -> Option<Value> {
    let host = window.state::<DesktopHost>();
    host.account.current()?;
    let cloud = &host.cloud;

    let result = |message| Some(cloud.snapshot(message, json!([])));
    if matches!(action, Action::CancelOAuth) {
        cloud.cancellation.fetch_add(1, Ordering::AcqRel);
        return result("Sign-in cancelled.");
    }
    let generation = cloud.cancellation.load(Ordering::Acquire);
    let call = |value: Value, seconds| {
        let operation = value["action"].as_str()?.to_owned();
        run_service_until(
            "cloud",
            value,
            window.app_handle(),
            Duration::from_secs(seconds),
            || cloud.cancelled(&operation, generation),
        )
        .ok()
    };
    if matches!(action, Action::Status) {
        if let Some(config) = call(json!({"action":"status"}), 15) {
            let mut status = cloud.status.lock().ok()?;
            status.available = config.is_array();
            status.providers = serde_json::from_value(config).unwrap_or_default();
        }
        return result("");
    }
    let Some(_busy) = Busy::claim(&cloud.busy) else {
        return result("Cloud sync is busy.");
    };
    let workspace = host.workspace_id();
    let status = cloud.status.lock().ok()?.clone();
    let mut account = status.account;
    match &action {
        Action::Disconnect => {
            cloud.unlink_project();
            return result("Disconnected.");
        }
        Action::Email { email } if account.is_none() => {
            let email = email.trim();
            if call(json!({"action":"email","email":email}), 15) != Some(json!(true)) {
                return result("Could not send a verification code.");
            }
            cloud.status.lock().ok()?.pending = Some(email.to_owned());
            return result("Enter the verification code sent to your email.");
        }
        Action::Verify {
            code,
            workspace: requested,
        } if requested == &workspace && account.is_none() => {
            let Some(email) = status.pending else {
                return result("Request a new verification code.");
            };
            account = call(json!({"action":"verify","email":email,"code":code}), 15)
                .and_then(|value| serde_json::from_value::<Account>(value).ok())
                .filter(|account| account.user.email.eq_ignore_ascii_case(&email));
            if account.is_none() {
                return result("The verification code was not accepted.");
            }
        }
        Action::OAuth {
            provider,
            workspace: requested,
        } if requested == &workspace && account.is_none() && status.pending.is_none() => {
            let linked = call(json!({"action":"oauth","provider":provider}), 195)
                .and_then(|value| serde_json::from_value::<Account>(value).ok());
            let Some(linked) = linked else {
                return result("Cloud sign-in did not complete.");
            };
            if cloud.cancellation.load(Ordering::Acquire) != generation
                || !confirm(
                    window,
                    format!(
                        "Link {} to this MARS workspace and upload chats and personal tasks?",
                        linked.user.email
                    ),
                )
                || cloud.cancellation.load(Ordering::Acquire) != generation
            {
                return result("Cloud sign-in cancelled.");
            }
            account = Some(linked);
        }
        Action::Sync | Action::DeleteHistory | Action::Resume => {}
        _ => return result("The cloud request does not match the current workspace or sign-in."),
    }
    let Some(mut account) = account else {
        return result("Sign in to sync.");
    };
    let failure = || result("Could not sync. Local history is unchanged by cloud removal.");
    if matches!(action, Action::OAuth { .. } | Action::Verify { .. }) {
        let Some(current) = call(
            json!({"action":"generation","token":account.access_token}),
            15,
        )
        .and_then(|value| value.as_u64()) else {
            cloud.status.lock().ok()?.pending = None;
            return result("Could not check cloud history. Sign in again to retry.");
        };
        let binding = cloud.bind(&host.profile, &workspace, &account);
        if !matches!(binding, Ok(true)) {
            cloud.status.lock().ok()?.pending = None;
            return result(match binding {
                Ok(false) => "This profile is linked to another cloud account or project. Use the original account and project, or a separate profile.",
                _ => "Could not open the cloud account binding. Local history was not uploaded.",
            });
        }
        // Reauthorization does not imply consent to republish after deletion.
        account.generation = (current == 0).then_some(current);
        let mut state = cloud.status.lock().ok()?;
        state.pending = None;
        state.available = true;
        state.account = Some(account.clone());
    } else {
        let Some(mut refreshed) = call(
            json!({"action":"refresh","token":account.refresh_token}),
            15,
        )
        .and_then(|value| serde_json::from_value::<Account>(value).ok())
        .filter(|updated| updated.user.id == account.user.id && updated.origin == account.origin) else {
            return failure();
        };
        refreshed.generation = account.generation;
        account = refreshed;
        cloud.status.lock().ok()?.account = Some(account.clone());
    }
    if matches!(action, Action::DeleteHistory | Action::Resume) {
        if matches!(action, Action::Resume) && account.generation.is_some() {
            return result("");
        }
        let Some(current) = call(
            json!({"action":"generation","token":account.access_token}),
            15,
        )
        .and_then(|value| value.as_u64()) else {
            return failure();
        };
        let deleting = matches!(action, Action::DeleteHistory);
        if !confirm(
            window,
            if deleting {
                "Remove cloud history? Local history is unchanged."
            } else {
                "Resume sharing this workspace’s history with MARS Cloud?"
            }
            .into(),
        ) {
            return result("Cancelled.");
        }
        account.generation = (!deleting).then_some(current);
        cloud.status.lock().ok()?.account = Some(account.clone());
        if deleting {
            return if call(
                json!({"action":"delete","token":account.access_token,"generation":current}),
                15,
            ) == Some(json!(true))
            {
                result("Cloud history removed. Sync is paused.")
            } else {
                failure()
            };
        }
    }
    let Some(current) = account.generation else {
        return result("Cloud sync is paused.");
    };
    let history = History::new(&host.profile, &workspace).ok()?;
    let known: Vec<_> = host
        .settings
        .providers()
        .iter()
        .filter_map(|provider| host.credentials.get(&provider.id))
        .chain([account.access_token.clone(), account.refresh_token.clone()])
        .collect();
    let Ok(Value::Array(mut local)) = run_service("cloud-tasks", json!({}), window.app_handle())
    else {
        return result("Could not read local tasks. Retry sync.");
    };
    for task in &mut local {
        let title = task["title"].as_str().unwrap_or(task["request"].as_str()?);
        task["title"] = json!(task_title(&redact(title, &known)));
        task["request"] = json!(redact(task["request"].as_str()?, &known));
    }
    for _ in 0..3 {
        let Some(row) = call(json!({"action":"pull","token":account.access_token}), 15) else {
            return failure();
        };
        if row["generation"].as_u64().unwrap_or_default() != current {
            account.generation = None;
            cloud.status.lock().ok()?.account = Some(account);
            return result("Cloud history changed. Sync is paused.");
        }
        let remote = row["payload"]["tasks"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut merged = std::collections::BTreeMap::new();
        for task in remote.iter().chain(&local) {
            let id = task["id"].as_str()?;
            let prior = merged.entry(id).or_insert(task);
            if task["revision"].as_u64()? > prior["revision"].as_u64()? {
                *prior = task;
            }
        }
        if merged.len() > 200 {
            return result("Sync exceeds the 200-task limit.");
        }
        let tasks: Vec<_> = merged.into_values().collect();
        let incoming: Vec<Chat> = if row["payload"].is_null() {
            vec![]
        } else {
            serde_json::from_value(row["payload"]["chats"].clone()).ok()?
        };
        let project = |chats: &[Chat]| -> Option<Vec<Chat>> {
            if chats.is_empty() {
                return Some(Vec::new());
            }
            let projected = call(json!({"action":"project","chats":chats}), 15)?;
            serde_json::from_value(projected).ok()
        };
        let originals: Vec<_> = history
            .list(&known)
            .ok()?
            .into_iter()
            .map(|s| s.chat)
            .filter(|c| incoming.iter().any(|r| r.id == c.id))
            .collect();
        let wire = project(&originals)?;
        let projections: Vec<_> = originals.into_iter().zip(wire).collect();
        let chats = match history.merge_projected(incoming, &known, forks, &projections) {
            Ok(chats) => chats,
            Err(_) => return result("Could not merge chats. Check the 50-chat sync limit."),
        };
        let snapshot = snapshot(project(&chats)?, &tasks);
        if serde_json::to_vec(&snapshot).ok()?.len() > 8_000_000 {
            return result("The cloud snapshot exceeds the size limit.");
        }
        if row["payload"] == snapshot
            || call(
                json!({
                    "action":"save","token":account.access_token,"revision":row["revision"].as_u64().unwrap_or_default(),
                    "generation":current,"snapshot":snapshot
                }),
                15,
            ) == Some(json!(true))
        {
            let others: Vec<_> = tasks
                .into_iter()
                .filter(|task| !local.iter().any(|t| t["id"] == task["id"]))
                .collect();
            return Some(cloud.snapshot(
                "Synced chats and tasks. Sign in again after restarting MARS.",
                json!(others),
            ));
        }
    }
    failure()
}

#[tauri::command]
pub(crate) async fn cloud_request(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Option<Value>, ()> {
    if !permits(&window, WindowKind::Primary, true, false) {
        return Ok(None);
    }
    let host = window.state::<DesktopHost>();
    if host.account.current().is_none() {
        return Ok(None);
    }
    let Some(action) = payload(&request).cloned().and_then(parse) else {
        return Ok(Some(
            host.cloud.snapshot("Invalid cloud request.", json!([])),
        ));
    };
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let mut forks = Vec::new();
        let result = dispatch(&window, action, &mut forks);
        if forks.is_empty() {
            return result;
        }
        let mut state = result.unwrap_or_else(|| {
            window
                .state::<DesktopHost>()
                .cloud
                .snapshot("Sync interrupted.", json!([]))
        });
        state["forks"] = Value::Array(forks);
        Some(state)
    })
    .await
    .ok()
    .flatten())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::TauriProfileConfig;

    fn profile(dir: &tempfile::TempDir) -> TauriProfilePaths {
        TauriProfileConfig::new(dir.path(), None, None)
            .create()
            .unwrap()
    }

    fn account() -> Account {
        serde_json::from_value(json!({
            "user": {"id": "00000000-0000-4000-8000-000000000001", "email": "test@example.com"},
            "origin": "https://fixture.example",
            "access_token": "access",
            "refresh_token": "refresh",
        }))
        .unwrap()
    }

    #[test]
    fn cloud_binding_survives_sign_out_and_rejects_another_owner_or_project() {
        let dir = tempfile::tempdir().unwrap();
        let profile = profile(&dir);
        let workspace = "a".repeat(64);
        let account = account();
        let cloud = Cloud::default();
        assert!(cloud.bind(&profile, &workspace, &account).unwrap());
        cloud.status.lock().unwrap().account = Some(account.clone());
        cloud.unlink_project();
        assert!(cloud.status.lock().unwrap().account.is_none());

        let path = profile.root().join("local-account/cloud-account.json");
        let binding: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            binding,
            json!({"origin": account.origin, "owner": account.user.id, "workspace": workspace})
        );

        let restarted = Cloud::default();
        let mut other_owner = account.clone();
        other_owner.user.id = "00000000-0000-4000-8000-000000000002".into();
        let mut other_origin = account.clone();
        other_origin.origin = "https://another.example".into();
        assert!(!restarted.bind(&profile, &workspace, &other_owner).unwrap());
        assert!(!restarted.bind(&profile, &workspace, &other_origin).unwrap());
        assert!(!restarted.bind(&profile, &"b".repeat(64), &account).unwrap());
        assert!(restarted.bind(&profile, &workspace, &account).unwrap());
    }

    #[test]
    fn cloud_binding_fails_closed_if_its_file_is_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let profile = profile(&dir);
        let directory = profile.private_subdir(Path::new("local-account")).unwrap();
        let path = directory.join("cloud-account.json");
        fs::write(&path, b"not JSON").unwrap();
        assert!(Cloud::default()
            .bind(&profile, &"a".repeat(64), &account())
            .is_err());
        assert_eq!(fs::read(path).unwrap(), b"not JSON");
    }

    #[test]
    fn snapshot_serialization_sorts_chats_by_id_independent_of_recency() {
        let chat = |id: &str| Chat {
            id: format!("{id}0000000-0000-4000-8000-000000000000"),
            title: id.into(),
            messages: vec![],
        };
        let a = chat("a");
        let b = chat("B");
        let c = chat("c");
        let first = snapshot(vec![c.clone(), a.clone(), b.clone()], &[]);
        let second = snapshot(vec![b, c, a], &[]);
        assert_eq!(
            serde_json::to_vec(&first).unwrap(),
            serde_json::to_vec(&second).unwrap()
        );
        assert_eq!(
            first["chats"]
                .as_array()
                .unwrap()
                .iter()
                .map(|chat| chat["title"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["a", "B", "c"]
        );
        assert_eq!(
            snapshot(vec![], &[]),
            json!({"version":1,"chats":[],"tasks":[]})
        );
    }

    #[test]
    fn switching_excludes_sync_and_unlinks_the_previous_workspace() {
        let cloud = Cloud::default();
        let sync = Busy::claim(&cloud.busy).unwrap();
        assert!(cloud.begin_project_switch().is_none());
        drop(sync);
        let switch = cloud.begin_project_switch().unwrap();
        assert!(Busy::claim(&cloud.busy).is_none());
        {
            let mut status = cloud.status.lock().unwrap();
            status.pending = Some("test@example.com".into());
            status.account = Some(
                serde_json::from_value(json!({
                    "user":{"id":"test","email":"test@example.com"},
                    "origin":"https://fixture.example",
                    "access_token":"test","refresh_token":"test"
                }))
                .unwrap(),
            );
        }
        cloud.unlink_project();
        drop(switch);
        let status = cloud.status.lock().unwrap();
        assert!(status.account.is_none() && status.pending.is_none());
    }

    #[test]
    fn task_titles_fit_utf16_without_splitting_surrogates() {
        let prefix = "a".repeat(99);
        assert_eq!(task_title(&format!("{prefix}🛰")), prefix);
        assert_eq!(task_title(&"🛰".repeat(70)), "🛰".repeat(50));
    }

    #[test]
    fn cancellation_only_interrupts_the_pending_browser_exchange() {
        let cloud = Cloud::default();
        assert!(!cloud.cancelled("oauth", 0));
        cloud.cancellation.fetch_add(1, Ordering::AcqRel);
        assert!(cloud.cancelled("oauth", 0));
        assert!(!cloud.cancelled("oauth", 1));
        for operation in [
            "status",
            "verify",
            "generation",
            "refresh",
            "pull",
            "save",
            "delete",
        ] {
            assert!(!cloud.cancelled(operation, 0));
        }
    }

    #[test]
    fn accepts_contract_oauth_spelling_and_rejects_extra_fields() {
        assert!(matches!(
            parse(json!({"action":"oauth","provider":"google","workspace":"a".repeat(64)})),
            Some(Action::OAuth { .. })
        ));
        assert!(parse(json!({"action":"sync","workspace":"other"})).is_none());
    }

    #[test]
    fn verify_accepts_only_workspace_and_numeric_code() {
        let workspace = "a".repeat(64);
        assert!(matches!(
            parse(json!({"action":"verify","workspace":workspace,"code":"007123"})),
            Some(Action::Verify { .. })
        ));
        assert!(parse(json!({"action":"verify","workspace":workspace,"code":"007123","email":"other@example.com"})).is_none());
        assert!(parse(json!({"action":"verify","workspace":workspace,"code":"007abc"})).is_none());
        assert!(
            parse(json!({"action":"oauth","workspace":workspace,"provider":"unknown"})).is_none()
        );
        assert!(parse(json!({"action":"cancelOAuth"})).is_some());
    }
}
