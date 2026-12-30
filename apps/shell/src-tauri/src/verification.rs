use crate::{
    commands::{run_project_service, DesktopHost},
    project::{self, Project},
};
use serde_json::{json, Value};
use std::{sync::atomic::Ordering, time::Duration};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};

fn call(
    window: &WebviewWindow,
    project: &Project,
    input: Value,
    seconds: u64,
) -> Result<Value, ()> {
    let host = window.state::<DesktopHost>();
    run_project_service(
        "verification",
        input,
        window.app_handle(),
        project,
        Duration::from_secs(seconds),
        || host.closing.load(Ordering::Acquire) || host.current_project() != *project,
    )
    .map_err(|_| ())
}

pub(crate) fn message(window: &WebviewWindow, title: &str, detail: &str) {
    if !window
        .state::<DesktopHost>()
        .closing
        .load(Ordering::Acquire)
    {
        window
            .dialog()
            .message(detail)
            .title(title)
            .parent(window)
            .blocking_show();
    }
}

fn choose(
    window: &WebviewWindow,
    title: &str,
    detail: String,
    buttons: MessageDialogButtons,
) -> MessageDialogResult {
    if window
        .state::<DesktopHost>()
        .closing
        .load(Ordering::Acquire)
    {
        return MessageDialogResult::Cancel;
    }
    window
        .dialog()
        .message(detail)
        .title(title)
        .parent(window)
        .buttons(buttons)
        .blocking_show_with_result()
}

fn confirm(window: &WebviewWindow, title: &str, detail: String) -> bool {
    matches!(
        choose(window, title, detail, MessageDialogButtons::YesNo),
        MessageDialogResult::Yes
    )
}

fn all_tasks_idle(tasks: &Value) -> bool {
    tasks["ok"] == true
        && tasks["result"].as_array().is_some_and(|tasks| {
            tasks.iter().all(|task| {
                task["status"].as_str().is_some_and(|s| {
                    matches!(
                        s,
                        "pending" | "paused" | "completed" | "cancelled" | "failed"
                    )
                })
            })
        })
}

pub(crate) fn idle(window: &WebviewWindow, project: &Project) -> bool {
    run_project_service(
        "workbench",
        json!({"method":"tasks.list","params":{}}),
        window.app_handle(),
        project,
        Duration::from_secs(15),
        || {
            window
                .state::<DesktopHost>()
                .closing
                .load(Ordering::Acquire)
        },
    )
    .is_ok_and(|tasks| all_tasks_idle(&tasks))
}

#[derive(Debug, PartialEq, Eq)]
enum Probe {
    MissingCli,
    MissingDaemon,
    Present,
    NeedsDownload,
}

impl Probe {
    fn parse(value: &Value) -> Option<Self> {
        Some(match value["status"].as_str()? {
            "missing-cli" => Self::MissingCli,
            "missing-daemon" => Self::MissingDaemon,
            "present" => Self::Present,
            "needs-download" => Self::NeedsDownload,
            _ => return None,
        })
    }
}

fn download(window: &WebviewWindow, project: &Project) -> Result<bool, ()> {
    let target = |action| json!({"action":action,"demo":project.demo,"example":project.example});
    let info = call(window, project, target("probe"), 25)?;
    let title = match Probe::parse(&info).ok_or(())? {
        Probe::MissingCli => {
            if confirm(
                window,
                "Install Docker to run verification checks",
                "Install and start Docker, then try again. Open the Docker installation guide?"
                    .into(),
            ) {
                let _ = open::that("https://docs.docker.com/get-docker/");
            }
            return Ok(false);
        }
        Probe::MissingDaemon => {
            message(
                window,
                "Start Docker to run verification checks",
                "Make sure the local Docker daemon is running and try again.",
            );
            return Ok(false);
        }
        Probe::Present => "Verification sandbox is already downloaded",
        Probe::NeedsDownload => {
            let references = info["references"]
                .as_array()
                .ok_or(())?
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            if !confirm(window, "Download the verification sandbox?",
                format!("Docker will try these pinned image references:\n{references}\n\nVerification checks run without network access.")) {
                return Ok(false);
            }
            match call(window, project, target("pull"), 1220)?.as_str() {
                Some("downloaded") => "Verification sandbox downloaded",
                Some("present") => "Verification sandbox is already downloaded",
                _ => {
                    message(window, "Sandbox download failed", &format!("Docker could not pull any of these pinned image references:\n{references}"));
                    return Ok(false);
                }
            }
        }
    };
    let detail = if project::reconnect(window, Some(project), || Ok(())).is_ok() {
        "See the task composer for verification readiness and available checks."
    } else {
        "Verification was not refreshed. Finish any running tasks and check the sandbox again."
    };
    message(window, title, detail);
    Ok(true)
}

fn install_dependencies(window: &WebviewWindow, project: &Project, info: &Value) -> Result<(), ()> {
    let Some(token) = info["token"].as_str() else {
        return Ok(());
    };
    if confirm(window, "Install dependencies for verification?", format!(
        "{}\n\n{} declared packages. MARS uses bun install --ignore-scripts inside the pinned sandbox with only the declared manifests and lockfiles. Only this install uses the network; checks use a read-only dependency mount and run offline.",
        project.source.display(), info["count"],
    )) {
        let installed = call(window, project, json!({"action":"dependencies","token":token}), 320)?;
        if !installed.is_object() {
            return Err(());
        }
        project::reconnect(window, Some(project), || {
            (call(window, project, json!({"action":"attach-dependencies","token":token,
                "digest":installed["digest"],"mountDir":installed["mountDir"]}), 15)? == true)
                .then_some(()).ok_or(())
        })?;
    }
    Ok(())
}

fn import_checks(window: &WebviewWindow, project: &Project, info: &Value) -> Result<(), ()> {
    let picker = window
        .dialog()
        .file()
        .set_title("Import host checks from outside the project")
        .add_filter("Host checks", &["json"]);
    #[cfg(not(target_os = "linux"))]
    let picker = picker.set_parent(window);
    let Some(file) = picker.blocking_pick_file() else {
        return Ok(());
    };
    let file = file.into_path().map_err(|_| ())?;
    let plan = call(window, project, json!({"action":"prepare","file":file}), 15)?;
    let mut selected = Vec::new();
    for check in plan["checks"].as_array().ok_or(())? {
        let result = choose(window, "Approve host check", format!(
            "{}\n\nProject: {}\nCommand: {}\n\nApprove only if you trust the check and its protected files. Verification runs in Docker without network access.",
            check["label"].as_str().ok_or(())?, project.source.display(), check["argv"]
        ), MessageDialogButtons::YesNoCancel);
        match result {
            MessageDialogResult::Yes => selected.push(check["id"].as_str().ok_or(())?),
            MessageDialogResult::No => {}
            _ => return Ok(()),
        }
    }
    if selected.is_empty() {
        return Ok(());
    }
    project::reconnect(window, Some(project), || {
        (call(
            window,
            project,
            json!({"action":"save","file":file,"token":plan["token"],"selected":selected}),
            15,
        )? == true)
            .then_some(())
            .ok_or(())
    })?;
    if download(window, project)? && info["dependencies"]["installed"] != true {
        install_dependencies(window, project, &info["dependencies"])?;
    }
    Ok(())
}

fn setup_project(window: &WebviewWindow, project: &Project) -> Result<(), ()> {
    if project.example || project.demo {
        download(window, project)?;
        return Ok(());
    }
    let info = call(window, project, json!({"action":"info"}), 15)?;
    if info["checks"] == true {
        match choose(
            window,
            "Manage project verification",
            project.source.display().to_string(),
            MessageDialogButtons::YesNoCancelCustom(
                "Check Sandbox".into(),
                "Manage Host Checks".into(),
                "Cancel".into(),
            ),
        ) {
            MessageDialogResult::Custom(action) if action == "Check Sandbox" => {
                if download(window, project)? {
                    install_dependencies(window, project, &info["dependencies"])?;
                }
                return Ok(());
            }
            MessageDialogResult::Custom(action) if action == "Manage Host Checks" => {
                match choose(
                    window,
                    "Manage host checks",
                    project.source.display().to_string(),
                    MessageDialogButtons::YesNoCancelCustom(
                        "Import New Host Checks".into(),
                        "Remove Checks".into(),
                        "Cancel".into(),
                    ),
                ) {
                    MessageDialogResult::Custom(action) if action == "Import New Host Checks" => {}
                    MessageDialogResult::Custom(action) if action == "Remove Checks" => {
                        return project::reconnect(window, Some(project), || {
                            (call(window, project, json!({"action":"remove"}), 15)? == true)
                                .then_some(())
                                .ok_or(())
                        });
                    }
                    _ => return Ok(()),
                }
            }
            _ => return Ok(()),
        }
    }
    import_checks(window, project, &info)
}

pub(crate) fn setup(window: &WebviewWindow) {
    let project = window.state::<DesktopHost>().current_project();
    if setup_project(window, &project).is_err() {
        message(window, "Verification setup failed", "Finish any running tasks before changing verification. Import a valid checks JSON file with protected files outside the project.");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        io::Write,
        path::{Path, PathBuf},
        process::{Command, Stdio},
    };

    fn verification_service(profile: &Path, source: &Path, input: Value) -> Value {
        let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let mut child = Command::new("bun")
            .arg("--no-env-file")
            .arg(directory.join("service-bridge.ts"))
            .args(["verification", "unused"])
            .arg(source)
            .arg(profile)
            .current_dir(directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&input).unwrap())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }

    #[test]
    fn approves_only_the_reviewed_check_snapshot_and_removes_it() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = root.join("project");
        let profile = root.join("profile");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&profile).unwrap();
        let file = root.join("checks.json");
        let asset = root.join("check.sh");
        fs::write(&asset, "exit 0\n").unwrap();
        fs::write(
            &file,
            json!({
                "schema_version": 1,
                "checks": [{"id":"totals","label":"Totals","argv":["sh","check.sh"],
                            "protected_files":[{"path":"check.sh","source":"check.sh"}]}]
            })
            .to_string(),
        )
        .unwrap();
        let request = |input| verification_service(&profile, &source, input);
        let plan = request(json!({"action":"prepare","file":file}));
        assert_eq!(plan["checks"][0]["label"], "Totals");
        let approved =
            json!({"action":"save","file":file,"token":plan["token"],"selected":["totals"]});
        fs::write(&asset, "exit 1\n").unwrap();
        assert_eq!(request(approved.clone()), false);
        fs::write(&asset, "exit 0\n").unwrap();
        assert_eq!(request(approved), true);
        assert_eq!(request(json!({"action":"info"}))["checks"], true);
        assert_eq!(request(json!({"action":"remove"})), true);
        assert_eq!(request(json!({"action":"info"}))["checks"], false);
    }

    #[test]
    fn sandbox_probe_distinguishes_missing_prerequisites_and_download() {
        for (status, expected) in [
            ("missing-cli", Probe::MissingCli),
            ("missing-daemon", Probe::MissingDaemon),
            ("present", Probe::Present),
            ("needs-download", Probe::NeedsDownload),
        ] {
            assert_eq!(Probe::parse(&json!({"status":status})), Some(expected));
        }
        assert_eq!(Probe::parse(&json!({"status":"unknown"})), None);
    }

    #[test]
    fn verification_refresh_requires_proof_no_tasks_are_running() {
        assert!(all_tasks_idle(
            &json!({"ok":true,"result":[{"status":"pending"},{"status":"completed"}]})
        ));
        assert!(!all_tasks_idle(
            &json!({"ok":true,"result":[{"status":"running"}]})
        ));
        assert!(!all_tasks_idle(&json!({"ok":true,"result":[{}]})));
        assert!(!all_tasks_idle(&json!({"ok":false,"result":[]})));
    }
}
