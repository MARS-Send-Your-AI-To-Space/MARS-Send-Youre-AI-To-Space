use mars_shell_tauri::{
    authority::{CallerContext, WindowKind},
    errors::{DesktopHostTransportError, TransportCode},
    events::AssistantDelta,
    history::{Chat, History, HistoryError, Message, Role},
    keychain::{Credentials, KeychainBackend, StorageOutcome, Unavailable},
    profile::TauriProfileConfig,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::Url;
use tempfile::tempdir;
use uuid::Uuid;

#[test]
fn only_the_settings_webview_has_the_settings_close_permission() {
    for (capability, allowed) in [
        (include_str!("../capabilities/settings.json"), true),
        (include_str!("../capabilities/primary.json"), false),
        (include_str!("../capabilities/login.json"), false),
    ] {
        let capability: serde_json::Value = serde_json::from_str(capability).unwrap();
        let permissions = capability["permissions"].as_array().unwrap();
        assert_eq!(
            permissions
                .iter()
                .any(|permission| permission == "allow-model-settings-close"),
            allowed
        );
        if allowed {
            assert_eq!(capability["webviews"], json!(["settings"]));
        }
    }
}

#[test]
fn capabilities_separate_settings_and_pending_login_from_primary() {
    for (kind, path) in [
        (WindowKind::Primary, "index.html"),
        (WindowKind::Settings, "settings.html"),
        (WindowKind::Login, "account.html"),
    ] {
        let url = Url::parse(&format!("tauri://localhost/{path}")).unwrap();
        let mut caller = CallerContext {
            label: kind.label(),
            url: &url,
            is_main_frame: true,
            managed_mode: false,
            login_pending: true,
        };
        assert!(caller.permits(kind, false));
        assert!(!caller.permits(kind, true));
        assert!(!caller.permits(
            if kind == WindowKind::Primary {
                WindowKind::Settings
            } else {
                WindowKind::Primary
            },
            false
        ));
        caller.is_main_frame = false;
        assert!(!caller.permits(kind, false));
        caller.is_main_frame = true;
        caller.login_pending = false;
        assert_eq!(caller.permits(kind, false), kind != WindowKind::Login);
    }
    assert!(
        WindowKind::Primary.allows_url(&Url::parse("http://tauri.localhost/index.html").unwrap())
    );
    for origin in [
        "https://tauri.localhost/index.html",
        "http://tauri.localhost:81/index.html",
        "tauri://localhost.evil.test/index.html",
        "tauri://localhost/settings.html",
        "tauri://localhost/index.html?fake=true",
    ] {
        assert!(!WindowKind::Primary.allows_url(&Url::parse(origin).unwrap()));
    }
}

#[test]
fn history_preserves_immutable_prefix_redacts_and_forks() {
    let base = tempdir().unwrap();
    let profile = TauriProfileConfig::new(base.path(), None, None)
        .create()
        .unwrap();
    let workspace = "a".repeat(64);
    let history = History::new(&profile, &workspace).unwrap();
    assert_eq!(history.list(&[]).unwrap(), []);
    assert!(matches!(
        History::new(&profile, "../outside"),
        Err(HistoryError::Invalid)
    ));
    let test_secret = format!("sk-{}", "a".repeat(25));
    let known = vec![test_secret.clone()];
    let mut chat = Chat {
        id: Uuid::new_v4().to_string(),
        title: "Title".into(),
        messages: vec![message("hello"), message(&format!("Debug: {test_secret}"))],
    };
    let sessions = history.commit_turn(chat.clone(), 0, &known).unwrap();
    assert!(sessions[0].chat.messages[1].content.contains("[redacted]"));
    assert_eq!(
        history.commit_turn(chat.clone(), 0, &known),
        Err(HistoryError::Stale)
    );
    chat.messages.push(message("next"));
    let mut stale = chat.clone();
    stale.messages[0] = message("rewrite");
    assert_eq!(
        history.commit_turn(stale, 2, &known),
        Err(HistoryError::Stale)
    );
    history.commit_turn(chat.clone(), 2, &known).unwrap();
    let mut divergent = chat.clone();
    let mut forks = Vec::new();
    divergent.messages[2] = message("offline");
    assert_eq!(
        history
            .merge_cloud_with_forks(vec![divergent.clone()], &known, &mut forks)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        history
            .merge_cloud_with_forks(vec![divergent], &known, &mut forks)
            .unwrap()
            .len(),
        2
    );
    let sessions = history.list(&known).unwrap();
    assert_eq!(
        forks,
        vec![serde_json::json!({"from":chat.id,"to":sessions[0].chat.id})]
    );
    assert_eq!(sessions[0].forked_from.as_deref(), Some(chat.id.as_str()));
    assert_eq!(sessions[0].chat.messages[2], message("next"));
    assert_eq!(sessions[1].chat.messages[2], message("offline"));
    let second = "c".repeat(64);
    let other = History::new(&profile, &second).unwrap();
    other
        .commit_turn(sessions[1].chat.clone(), 0, &known)
        .unwrap();
    let wire = sessions.iter().map(|s| s.chat.clone()).collect();
    assert_eq!(other.merge_cloud(wire, &known).unwrap().len(), 2);
    let path = profile
        .root()
        .join("assistant-history")
        .join(format!("{:x}.sqlite", Sha256::digest(workspace.as_bytes())));
    assert!(!fs::read(&path)
        .unwrap()
        .windows(test_secret.len())
        .any(|w| w == test_secret.as_bytes()));
    let db = rusqlite::Connection::open(path).unwrap();
    let data: String = db
        .query_row(
            "SELECT data FROM chats ORDER BY seq DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!data.contains("forkedFrom"));
}

fn message(text: &str) -> Message {
    Message {
        role: Role::User,
        content: text.into(),
        interaction: None,
    }
}

#[test]
fn oversized_merge_rolls_back_without_losing_local_chats() {
    let base = tempdir().unwrap();
    let profile = TauriProfileConfig::new(base.path(), None, None)
        .create()
        .unwrap();
    let workspace = "b".repeat(64);
    let history = History::new(&profile, &workspace).unwrap();
    let chat = || Chat {
        id: Uuid::new_v4().to_string(),
        title: "fixture".into(),
        messages: vec![message("hello")],
    };
    let before = history.commit_turn(chat(), 0, &[]).unwrap();
    assert_eq!(
        history.merge_cloud((0..50).map(|_| chat()).collect(), &[]),
        Err(HistoryError::Invalid)
    );
    assert_eq!(history.list(&[]).unwrap(), before);
}

#[test]
fn history_refuses_corruption_and_linked_electron_files() {
    let base = tempdir().unwrap();
    let electron = base.path().join("Electron");
    fs::create_dir(&electron).unwrap();
    assert!(
        TauriProfileConfig::new(base.path(), Some(electron.join("nested")), None)
            .create()
            .is_err()
    );
    let profile = TauriProfileConfig::new(base.path(), None, None)
        .create()
        .unwrap();
    let workspace = "b".repeat(64);
    let history = History::new(&profile, &workspace).unwrap();
    history.list(&[]).unwrap();
    let path = profile
        .root()
        .join("assistant-history")
        .join(format!("{:x}.sqlite", Sha256::digest(workspace.as_bytes())));
    fs::write(&path, b"not a database").unwrap();
    assert_eq!(history.list(&[]), Err(HistoryError::Unavailable));
    assert_eq!(fs::read(&path).unwrap(), b"not a database");
    #[cfg(unix)]
    {
        fs::remove_file(&path).unwrap();
        let live = electron.join("live.sqlite");
        fs::write(&live, b"do not open").unwrap();
        std::os::unix::fs::symlink(&live, &path).unwrap();
        assert_eq!(history.list(&[]), Err(HistoryError::Unavailable));
        fs::remove_file(&path).unwrap();
        fs::hard_link(&live, &path).unwrap();
        assert_eq!(history.list(&[]), Err(HistoryError::Unavailable));
        assert_eq!(fs::read(live).unwrap(), b"do not open");
    }
}

#[derive(Clone, Default)]
struct FakeKeychain {
    durable: Arc<Mutex<HashMap<String, String>>>,
    locked: Arc<AtomicBool>,
}

impl KeychainBackend for FakeKeychain {
    fn get(&self, account: &str) -> Result<Option<String>, Unavailable> {
        if self.locked.load(Ordering::Acquire) {
            return Err(Unavailable);
        }
        Ok(self.durable.lock().unwrap().get(account).cloned())
    }
    fn set(&self, account: &str, value: &str) -> Result<(), Unavailable> {
        self.durable
            .lock()
            .unwrap()
            .insert(account.into(), value.into());
        Ok(())
    }
    fn remove(&self, account: &str) -> Result<(), Unavailable> {
        self.durable.lock().unwrap().remove(account);
        Ok(())
    }
}

#[test]
fn keychain_profiles_never_share_keys_and_locked_storage_is_not_touched() {
    let root = tempdir().unwrap();
    let a = TauriProfileConfig::new(root.path(), Some(root.path().join("a")), None)
        .create()
        .unwrap();
    let b = TauriProfileConfig::new(root.path(), Some(root.path().join("b")), None)
        .create()
        .unwrap();
    let os = FakeKeychain::default();
    let first = Credentials::new(&a, os.clone());
    let second = Credentials::new(&b, os.clone());
    assert_eq!(
        first.set("openrouter", Some("fixture-a")),
        StorageOutcome::Saved
    );
    assert!(!first.has_key("openai"));
    assert!(!second.has_key("openrouter"));
    let before = os.durable.lock().unwrap().clone();
    os.locked.store(true, Ordering::Release);
    assert!(!first.secure_storage_available());
    assert_eq!(
        first.set("openrouter", Some("fixture-session")),
        StorageOutcome::Session
    );
    assert!(first.has_key("openrouter"));
    assert_eq!(first.set("openrouter", None), StorageOutcome::Unavailable);
    assert_eq!(*os.durable.lock().unwrap(), before);
    os.locked.store(false, Ordering::Release);
    assert!(first.has_key("openrouter"));
    assert_eq!(first.set("openrouter", None), StorageOutcome::Cleared);
    assert!(!first.has_key("openrouter"));
}

#[test]
fn events_and_transport_errors_have_bounded_safe_wire_shapes() {
    assert!(AssistantDelta::new("not-a-uuid", "hello", &[]).is_none());
    let turn = Uuid::new_v4().to_string();
    let delta = AssistantDelta::new(
        &turn,
        &format!("Bearer example_token {}", "a".repeat(32000)),
        &[],
    )
    .unwrap();
    let value = serde_json::to_value(delta).unwrap();
    assert_eq!(value["turnId"], turn);
    assert_eq!(value["text"].as_str().unwrap().len(), 32000);
    assert!(!value["text"].as_str().unwrap().contains("example_token"));
    assert_eq!(
        serde_json::to_value(DesktopHostTransportError::from(TransportCode::Refused)).unwrap(),
        json!({
            "kind": "desktop_host_transport", "code": "refused", "message": "The desktop host refused the request."
        })
    );
}
