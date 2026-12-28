use crate::{
    authority::WindowKind,
    commands::{payload, permits, run_service, Busy, DesktopHost},
    errors::{DesktopHostTransportError, TransportCode},
    ManagedWorkbench,
};
use serde_json::{json, Value};
use tauri::{ipc::Request, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

fn operator(window: &WebviewWindow, request: Value) -> Option<Value> {
    let workbench = window.state::<ManagedWorkbench>();
    let mut slot = workbench.lock().ok()?;
    slot.as_mut()?.extension(request)
}

fn call(window: &WebviewWindow, request: Value) -> Result<Value, DesktopHostTransportError> {
    let app = window.app_handle();
    if run_service("extension-validate", request.clone(), app)? != true {
        return Err(TransportCode::Refused.into());
    }
    if request["action"] == "list" {
        let status = operator(window, request.clone()).ok_or(TransportCode::Unavailable)?;
        return run_service(
            "extension-plan",
            json!({ "action": request, "status": status }),
            app,
        );
    }
    let host = window.state::<DesktopHost>();
    let Some(_busy) = Busy::claim(&host.extension_busy) else {
        return Ok(json!("unavailable"));
    };
    let removing = request["action"] == "remove";
    let status = operator(
        window,
        if removing {
            json!({ "action": "preview-remove", "id": request["id"] })
        } else {
            json!({ "action": "list" })
        },
    );
    let Some(status) = status else {
        return Ok(json!("unavailable"));
    };
    let plan = run_service(
        "extension-plan",
        json!({ "action": request, "status": status }),
        app,
    )?;
    let (Some(message), Some(operation)) = (plan["message"].as_str(), plan.get("operation")) else {
        return Ok(json!("unavailable"));
    };
    let confirmation = app
        .dialog()
        .message(message)
        .title("Review project extension")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancel)
        .parent(window)
        .blocking_show();
    if !confirmation {
        return Ok(json!("cancelled"));
    }
    if !permits(window, WindowKind::Primary, true, false)
        || operator(window, operation.clone()).is_none()
    {
        return Ok(json!("unavailable"));
    }
    Ok(json!(if removing { "removed" } else { "installed" }))
}

#[tauri::command]
pub(crate) async fn extensions_call(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, DesktopHostTransportError> {
    if !permits(&window, WindowKind::Primary, true, false) {
        return Err(TransportCode::Refused.into());
    }
    let request = payload(&request).cloned().ok_or(TransportCode::Refused)?;
    tauri::async_runtime::spawn_blocking(move || call(&window, request))
        .await
        .map_err(|_| TransportCode::Internal)?
}
