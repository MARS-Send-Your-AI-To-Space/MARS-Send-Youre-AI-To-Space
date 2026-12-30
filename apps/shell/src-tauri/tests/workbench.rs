use mars_shell_tauri::workbench::{
    StopOutcome, WorkbenchError, WorkbenchSpec, WorkbenchSupervisor,
};
use serde_json::json;
use std::{env, fs, io, process::Command, time::Duration};
use tempfile::tempdir;

const WAIT_FOR_EOF: &str = r#"
    import { createInterface } from "node:readline";
    const stdin = createInterface({ input: process.stdin });
    stdin.on("line", line => {
      if (JSON.parse(line).state === "test-state") console.log("MARS_WORKBENCH_READY");
    });
    stdin.on("close", () => {
      if (process.env.EXIT_FILE) Bun.write(process.env.EXIT_FILE, "EOF");
    });
"#;

fn spec(script: &str) -> WorkbenchSpec {
    let mut spec = WorkbenchSpec::bun(env::current_dir().unwrap());
    spec.program = "bun".into();
    spec.args = ["--no-env-file", "-e", script].map(Into::into).to_vec();
    spec.ready_timeout = Duration::from_secs(5);
    spec.shutdown_timeout = Duration::from_secs(2);
    spec
}

#[test]
fn runs_the_runtime_bundled_in_the_workbench_resources() {
    let resources = tempdir().unwrap();
    let name = if cfg!(windows) { "bun.exe" } else { "bun" };
    fs::write(resources.path().join(name), "").unwrap();
    let bundled = WorkbenchSpec::bun(resources.path().to_owned());
    assert_eq!(bundled.program, resources.path().join(name));
    assert_eq!(bundled.cwd, resources.path());
    assert_eq!(
        bundled.args[1],
        resources
            .path()
            .join("apps/shell/src/runtime/workbench.ts")
            .into_os_string()
    );
}

#[test]
fn starts_a_healthy_child_after_json_init_and_gracefully_stops_on_eof() {
    let mut spec = spec(WAIT_FOR_EOF);
    spec.init = Some(json!({ "state": "test-state" }));
    let mut child = WorkbenchSupervisor::start(spec).unwrap();
    assert!(child.pid() > 0);
    assert!(child.is_healthy());
    assert_eq!(child.stop().unwrap(), StopOutcome::Graceful);
    assert!(!child.is_healthy());
}

#[test]
fn forces_shutdown_if_the_child_ignores_eof() {
    let mut spec = spec(r#"console.log("MARS_WORKBENCH_READY"); setInterval(() => {}, 1000);"#);
    spec.shutdown_timeout = Duration::from_millis(80);
    let mut child = WorkbenchSupervisor::start(spec).unwrap();
    assert_eq!(child.stop().unwrap(), StopOutcome::ForcedKill);
    assert!(!child.is_healthy());
}

#[test]
fn times_out_and_reaps_a_hung_child_even_with_blocked_init() {
    let directory = tempdir().unwrap();
    let pid_file = directory.path().join("pid");
    let mut spec = spec(
        r#"
        require("node:fs").writeFileSync(process.env.PID_FILE, String(process.pid));
        console.log("not MARS_WORKBENCH_READY");
        setInterval(() => {}, 1000);
    "#,
    );
    let bun = spec.program.clone();
    spec.env
        .insert("PID_FILE".into(), pid_file.clone().into_os_string());
    spec.init = Some(json!({ "large": "x".repeat(1024 * 1024) }));
    spec.ready_timeout = Duration::from_secs(2);
    assert!(matches!(
        WorkbenchSupervisor::start(spec),
        Err(WorkbenchError::ReadyTimeout)
    ));
    let pid = fs::read_to_string(pid_file).unwrap();
    let status = Command::new(bun)
        .args([
            "--no-env-file",
            "-e",
            r#"
            try { process.kill(Number(process.argv.at(-1)), 0); }
            catch (error) { process.exit(error.code === "ESRCH" ? 0 : 2); }
            process.exit(1);
        "#,
            "--",
            &pid,
        ])
        .status()
        .unwrap();
    assert!(
        status.success(),
        "PID {pid} survived or could not be checked: {status}"
    );
}

#[test]
fn reports_an_exit_before_readiness() {
    let error = WorkbenchSupervisor::start(spec("process.exit(42)")).unwrap_err();
    assert!(matches!(error, WorkbenchError::EarlyExit(status) if status.code() == Some(42)));
}

#[test]
fn reports_spawn_failure() {
    let directory = tempdir().unwrap();
    let mut spec = spec("");
    spec.program = directory.path().join("missing-bun");
    let error = WorkbenchSupervisor::start(spec).unwrap_err();
    assert!(matches!(error, WorkbenchError::Io(error) if error.kind() == io::ErrorKind::NotFound));
}

#[test]
fn drop_delivers_stdin_eof_to_a_running_bun_process() {
    let directory = tempdir().unwrap();
    let exit_file = directory.path().join("exit");
    let mut spec = spec(WAIT_FOR_EOF);
    spec.env
        .insert("EXIT_FILE".into(), exit_file.clone().into_os_string());
    spec.init = Some(json!({ "state": "test-state" }));
    let mut child = WorkbenchSupervisor::start(spec).unwrap();
    assert!(child.is_healthy());
    drop(child);
    assert_eq!(fs::read_to_string(exit_file).unwrap(), "EOF");
}
