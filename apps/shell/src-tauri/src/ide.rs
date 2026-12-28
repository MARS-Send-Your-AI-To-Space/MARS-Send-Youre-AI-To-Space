use crate::{
    authority::WindowKind,
    commands::{payload, permits, run_service_until, Busy, DesktopHost},
    history::valid_workspace,
};
use serde_json::{json, Value};
use std::{
    path::{Component, Path},
    sync::atomic::Ordering,
    time::Duration,
};
use tauri::{ipc::Request, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

fn valid(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    let Some(action) = value["action"].as_str() else {
        return false;
    };
    if action == "workspace" {
        return fields.len() == 1;
    }
    if !value["workspace"].as_str().is_some_and(valid_workspace) {
        return false;
    }
    let has_text = |key: &str, min, max, trim| {
        value[key].as_str().is_some_and(|text| {
            let text = if trim { text.trim() } else { text };
            (min..=max).contains(&text.encode_utf16().count())
        })
    };
    let path = || {
        has_text("path", 0, 4096, false)
            && value["path"].as_str().is_some_and(|p| {
                !p.contains(['\\', '\0'])
                    && Path::new(p)
                        .components()
                        .all(|component| matches!(component, Component::Normal(_)))
            })
    };
    match action {
        "list" => fields.len() == 3 && path(),
        "read" | "diff" => fields.len() == 3 && path() && value["path"] != "",
        "save" | "previewRewind" => {
            fields.len() == 5
                && path()
                && value["path"] != ""
                && value["hash"].as_str().is_some_and(valid_workspace)
                && has_text("text", 0, 524_288, false)
        }
        "find" => {
            fields.len() == 4 && has_text("query", 1, 200, true) && value["contents"].is_boolean()
        }
        "changes" | "stop" => fields.len() == 2,
        "run" => fields.len() == 3 && has_text("command", 1, 4096, true),
        "copy" => fields.len() == 3 && has_text("text", 0, 524_288, false),
        _ => false,
    }
}

#[tauri::command]
pub(crate) async fn ide_call(window: WebviewWindow, request: Request<'_>) -> Result<Value, ()> {
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(failure("The desktop host refused the editor request."));
    }
    let Some(value) = payload(&request).filter(|value| valid(value)).cloned() else {
        return Ok(failure("Invalid editor request."));
    };
    Ok(
        tauri::async_runtime::spawn_blocking(move || dispatch(&window, value))
            .await
            .unwrap_or_else(|_| failure("The local editor is unavailable.")),
    )
}

fn failure(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

fn dispatch(window: &WebviewWindow, mut value: Value) -> Value {
    let host = window.state::<DesktopHost>();
    let action = value["action"].as_str().unwrap_or_default();
    if action == "workspace" {
        return json!({"ok":true,"kind":"workspace","workspace":{
            "id":host.workspace_id(), "label":host.source.file_name().and_then(|s| s.to_str()).unwrap_or("MARS")
        }});
    }
    if value["workspace"] != host.workspace_id() {
        return failure("The project changed. Refresh the editor before continuing.");
    }
    let stop_file = host.profile.root().join("ide-stop");
    if action == "stop" {
        if host.ide_run.load(Ordering::Acquire) {
            host.ide_cancel.store(true, Ordering::Release);
            let _ = std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(stop_file);
        }
        return json!({"ok":true,"kind":"done"});
    }
    let mut _running = None;
    if action == "run" {
        let Some(busy) = Busy::claim(&host.ide_run) else {
            return failure("A command is already running or awaiting confirmation.");
        };
        _running = Some(busy);
        let _ = std::fs::remove_file(&stop_file);
        host.ide_cancel.store(false, Ordering::Release);
        let command = value["command"].as_str().unwrap_or_default().trim();
        if !window
            .dialog()
            .message(format!(
                "Run this command in the local project?\n\n{command}"
            ))
            .title("MARS Code Editor")
            .parent(window)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show()
            || host.ide_cancel.load(Ordering::Acquire)
        {
            return failure("Command cancelled. Nothing was run.");
        }
    }
    let running = _running.is_some();
    value["workspace"] = json!(null);
    let mut result = run_service_until(
        "ide",
        value,
        window.app_handle(),
        Duration::from_secs(if running { 35 } else { 30 }),
        || false,
    )
    .unwrap_or_else(|_| failure("The local editor is unavailable."));
    if running {
        let _ = std::fs::remove_file(stop_file);
        if let Some(output) = result["output"].as_str() {
            result["output"] = json!(crate::history::redact(output, &[]));
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::valid;
    use serde_json::json;

    #[test]
    fn ide_rejects_host_paths_wrong_workspaces_and_extra_fields() {
        let workspace = "a".repeat(64);
        assert!(valid(&json!({ "action": "workspace" })));
        assert!(valid(
            &json!({ "action": "list", "workspace": workspace, "path": "" })
        ));
        assert!(valid(
            &json!({ "action": "run", "workspace": workspace, "command": " git status " })
        ));
        assert!(!valid(&json!({ "action": "workspace", "path": "" })));
        assert!(!valid(
            &json!({ "action": "read", "workspace": workspace, "path": "../another-project" })
        ));
        assert!(!valid(&json!({ "action": "stop", "workspace": "wrong" })));
    }
}
