use crate::{
    authority::WindowKind,
    commands::{payload, permits, run_service_until, Busy, DesktopHost},
};
use serde_json::Value;
use std::{sync::atomic::Ordering, time::Duration};
use tauri::{ipc::Request, Manager, WebviewWindow};

fn valid(value: &Value) -> bool {
    match value {
        Value::String(action) => matches!(action.as_str(), "preview" | "enable" | "disable"),
        Value::Object(fields) if fields.len() == 1 => fields
            .get("send")
            .and_then(Value::as_str)
            .is_some_and(|text| text.encode_utf16().count() <= 2048),
        _ => false,
    }
}

#[tauri::command]
pub(crate) async fn pilot_diagnostics_request(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Option<Value>, ()> {
    if !permits(&window, WindowKind::Primary, false, false) {
        return Ok(None);
    }
    let Some(input) = payload(&request).filter(|value| valid(value)).cloned() else {
        return Ok(None);
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        let host = window.state::<DesktopHost>();
        let send = input.is_object();
        let _busy = if send {
            Some(Busy::claim(&host.diagnostic_send)?)
        } else {
            None
        };
        if input == "disable" {
            host.diagnostic_generation.fetch_add(1, Ordering::AcqRel);
        }
        let generation = host.diagnostic_generation.load(Ordering::Acquire);
        let _gate = host.journal_gate.lock().ok()?;
        run_service_until(
            "pilot",
            input,
            window.app_handle(),
            Duration::from_secs(if send { 10 } else { 15 }),
            || send && generation != host.diagnostic_generation.load(Ordering::Acquire),
        )
        .ok()
    })
    .await
    .ok()
    .flatten();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::valid;
    use serde_json::json;

    #[test]
    fn pilot_only_accepts_consent_actions_and_bounded_exact_review() {
        assert!(valid(&json!("preview")));
        assert!(valid(&json!("enable")));
        assert!(valid(&json!("disable")));
        assert!(!valid(&json!("send")));
        assert!(valid(&json!({ "send": "" })));
        assert!(valid(&json!({ "send": "a".repeat(2048) })));
        assert!(!valid(&json!({ "send": "a".repeat(2049) })));
        assert!(!valid(&json!({ "send": "x", "other": 1 })));
    }
}
