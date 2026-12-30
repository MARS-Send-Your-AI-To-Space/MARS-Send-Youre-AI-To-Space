use crate::{
    authority::WindowKind,
    history::{redact, valid_uuid, MESSAGE_TEXT_LIMIT},
};
use serde::Serialize;
use tauri::{Emitter, EventTarget, Manager, WebviewWindow};

pub const ASSISTANT_DELTA: &str = "mars-shell:assistant-delta";
pub const WORKBENCH_CHANGED: &str = "mars-shell:workbench-changed";
pub const IDE_EDIT: &str = "mars-shell:ide-edit";
pub const HELP_REPLAY_INTRO: &str = "mars:help-replay-intro";
pub const HELP_RECORDED_SAMPLE: &str = "mars:help-recorded-sample";
pub const EXTENSIONS_CHANGED: &str = "mars-shell:extensions-changed";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantDelta {
    turn_id: String,
    text: String,
}

impl AssistantDelta {
    pub fn new(turn_id: &str, complete_text: &str, known: &[String]) -> Option<Self> {
        if !valid_uuid(turn_id) {
            return None;
        }
        let mut length = 0;
        let text = redact(complete_text, known)
            .chars()
            .take_while(|c| {
                length += c.len_utf16();
                length <= MESSAGE_TEXT_LIMIT
            })
            .collect();
        Some(Self {
            turn_id: turn_id.to_owned(),
            text,
        })
    }
}

pub(crate) fn emit<T: Clone + Serialize>(
    window: &WebviewWindow,
    event: &str,
    payload: T,
) -> tauri::Result<()> {
    let primary = WindowKind::Primary;
    if window.label() == primary.label() && window.url().is_ok_and(|url| primary.allows_url(&url)) {
        window.app_handle().emit_to(
            EventTarget::webview_window(primary.label()),
            event,
            payload,
        )?;
    }
    Ok(())
}
