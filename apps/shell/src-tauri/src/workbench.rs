use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    error::Error,
    ffi::OsString,
    fmt,
    io::{self, BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, ExitStatus, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

const READY_MARKER: &str = "MARS_WORKBENCH_READY";
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const EXTENSION_REPLY: &[u8] = b"MARS_EXTENSIONS ";
const EXTENSION_EXPIRED: &[u8] = b"MARS_EXTENSION_EXPIRED ";

pub struct WorkbenchSpec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: BTreeMap<OsString, OsString>,
    pub init: Option<Value>,
    pub ready_marker: String,
    pub ready_timeout: Duration,
    pub shutdown_timeout: Duration,
}

impl WorkbenchSpec {
    pub fn bun(resources: PathBuf) -> Self {
        let bun = if cfg!(windows) { "bun.exe" } else { "bun" };
        let bundled = resources.join(bun);
        Self {
            program: if bundled.is_file()
                || !cfg!(debug_assertions)
                || cfg!(feature = "custom-protocol")
            {
                bundled
            } else {
                bun.into()
            },
            args: vec![
                "--no-env-file".into(),
                resources
                    .join("apps/shell/src/runtime/workbench.ts")
                    .into_os_string(),
            ],
            cwd: resources,
            env: BTreeMap::new(),
            init: None,
            ready_marker: READY_MARKER.into(),
            ready_timeout: Duration::from_secs(20),
            shutdown_timeout: Duration::from_millis(7500),
        }
    }
}

#[derive(Debug)]
pub enum WorkbenchError {
    Io(io::Error),
    EarlyExit(ExitStatus),
    ReadyTimeout,
}

impl fmt::Display for WorkbenchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(f, "Workbench I/O failed: {error}"),
            Self::EarlyExit(status) => write!(f, "Workbench exited before readiness: {status}"),
            Self::ReadyTimeout => f.write_str("Workbench readiness timed out"),
        }
    }
}

impl Error for WorkbenchError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for WorkbenchError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum StopOutcome {
    Graceful,
    ForcedKill,
}

enum StartupEvent {
    Ready,
    Init(io::Result<ChildStdin>),
}

pub struct WorkbenchSupervisor {
    child: Child,
    shutdown_timeout: Duration,
    stopped: bool,
    replies: Option<mpsc::Receiver<Value>>,
    expired: Arc<Mutex<Option<Box<dyn Fn() + Send>>>>,
}

impl fmt::Debug for WorkbenchSupervisor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkbenchSupervisor")
            .field("pid", &self.pid())
            .field("stopped", &self.stopped)
            .finish()
    }
}

impl WorkbenchSupervisor {
    pub fn start(spec: WorkbenchSpec) -> Result<Self, WorkbenchError> {
        Self::start_until(spec, || false)
    }

    pub(crate) fn start_until(
        spec: WorkbenchSpec,
        cancelled: impl Fn() -> bool,
    ) -> Result<Self, WorkbenchError> {
        let mut command = Command::new(spec.program);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let child = command
            .args(spec.args)
            .current_dir(spec.cwd)
            .envs(spec.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut supervisor = Self {
            child,
            shutdown_timeout: spec.shutdown_timeout,
            stopped: false,
            replies: None,
            expired: Arc::default(),
        };
        let result = supervisor.wait_until_ready(
            spec.init,
            spec.ready_marker,
            spec.ready_timeout,
            cancelled,
        );
        if let Err(error) = result {
            supervisor.kill_and_wait()?;
            return Err(error);
        }
        Ok(supervisor)
    }

    fn wait_until_ready(
        &mut self,
        init: Option<Value>,
        marker: String,
        timeout: Duration,
        cancelled: impl Fn() -> bool,
    ) -> Result<(), WorkbenchError> {
        let started = Instant::now();
        let (send, receive) = mpsc::channel();
        let stdout = self.child.stdout.take().expect("piped stdout");
        let stderr = self.child.stderr.take().expect("piped stderr");
        let output = send.clone();
        let (extension_tx, extension_rx) = mpsc::sync_channel(8);
        self.replies = Some(extension_rx);
        let expired = Arc::clone(&self.expired);
        thread::Builder::new().spawn(move || {
            let mut stdout = BufReader::new(stdout);
            if matches!(read_ready(&mut stdout, marker.as_bytes()), Ok(true)) {
                let _ = output.send(StartupEvent::Ready);
                let _ = read_extension_events(&mut stdout, extension_tx, expired);
            }
        })?;
        thread::Builder::new().spawn(move || {
            let _ = io::copy(&mut BufReader::new(stderr), &mut io::sink());
        })?;
        let mut initialized = init.is_none();
        if let Some(init) = init {
            let mut stdin = self.child.stdin.take().expect("piped stdin");
            let input = send.clone();
            thread::Builder::new().spawn(move || {
                let result = serde_json::to_writer(&mut stdin, &init)
                    .map_err(io::Error::from)
                    .and_then(|()| stdin.write_all(b"\n"))
                    .map(|()| stdin);
                let _ = input.send(StartupEvent::Init(result));
            })?;
        }
        let mut ready = false;
        loop {
            if let Some(status) = self.child.try_wait()? {
                return Err(WorkbenchError::EarlyExit(status));
            }
            if cancelled() {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "Workbench startup cancelled",
                )
                .into());
            }
            if ready && initialized {
                return Ok(());
            }
            let remaining = timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Err(WorkbenchError::ReadyTimeout);
            }
            match receive.recv_timeout(remaining.min(POLL_INTERVAL)) {
                Ok(StartupEvent::Ready) => ready = true,
                Ok(StartupEvent::Init(result)) => {
                    self.child.stdin = Some(result?);
                    initialized = true;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => unreachable!("startup sender is live"),
            }
        }
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub(crate) fn on_extension_expired(&self, callback: impl Fn() + Send + 'static) {
        if let Ok(mut expired) = self.expired.lock() {
            *expired = Some(Box::new(callback));
        }
    }

    pub(crate) fn extension(&mut self, request: Value) -> Option<Value> {
        if !self.is_healthy() {
            return None;
        }
        let token = uuid::Uuid::new_v4().to_string();
        let stdin = self.child.stdin.as_mut()?;
        serde_json::to_writer(&mut *stdin, &json!({ "token": token, "request": request })).ok()?;
        stdin.write_all(b"\n").ok()?;
        stdin.flush().ok()?;
        let started = Instant::now();
        let replies = self.replies.as_ref()?;
        while let Ok(reply) =
            replies.recv_timeout(Duration::from_secs(15).saturating_sub(started.elapsed()))
        {
            if reply["token"] == token {
                return reply
                    .get("status")
                    .filter(|status| status.is_object())
                    .cloned();
            }
        }
        None
    }

    pub fn is_healthy(&mut self) -> bool {
        !self.stopped && matches!(self.child.try_wait(), Ok(None))
    }

    pub fn stop(&mut self) -> Result<StopOutcome, WorkbenchError> {
        drop(self.child.stdin.take());
        let started = Instant::now();
        loop {
            if self.child.try_wait()?.is_some() {
                self.stopped = true;
                return Ok(StopOutcome::Graceful);
            }
            let remaining = self.shutdown_timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return self.kill_and_wait();
            }
            thread::sleep(remaining.min(POLL_INTERVAL));
        }
    }

    fn kill_and_wait(&mut self) -> Result<StopOutcome, WorkbenchError> {
        if self.child.try_wait()?.is_some() {
            self.stopped = true;
            return Ok(StopOutcome::Graceful);
        }
        if let Err(error) = self.child.kill() {
            if self.child.try_wait()?.is_none() {
                return Err(error.into());
            }
            self.stopped = true;
            return Ok(StopOutcome::Graceful);
        }
        self.child.wait()?;
        self.stopped = true;
        Ok(StopOutcome::ForcedKill)
    }
}

fn read_extension_events(
    stdout: &mut impl BufRead,
    replies: mpsc::SyncSender<Value>,
    expired: Arc<Mutex<Option<Box<dyn Fn() + Send>>>>,
) -> io::Result<()> {
    const LIMIT: u64 = 64 * 1024;
    let mut line = Vec::new();
    loop {
        line.clear();
        if stdout.take(LIMIT).read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if !line.ends_with(b"\n") && line.len() == LIMIT as usize {
            stdout.skip_until(b'\n')?;
        } else if let Some(data) = line.strip_prefix(EXTENSION_REPLY) {
            if let Ok(reply) = serde_json::from_slice::<Value>(data) {
                let _ = replies.try_send(reply);
            }
        } else if line.starts_with(EXTENSION_EXPIRED) {
            if let Ok(callback) = expired.lock() {
                if let Some(callback) = callback.as_ref() {
                    callback();
                }
            }
        }
    }
}

impl Drop for WorkbenchSupervisor {
    fn drop(&mut self) {
        if !self.stopped && self.stop().is_err() {
            let _ = self.kill_and_wait();
        }
    }
}

fn read_ready(reader: &mut impl BufRead, marker: &[u8]) -> io::Result<bool> {
    let mut line = Vec::new();
    let limit = marker.len() + 3;
    loop {
        line.clear();
        if reader.take(limit as u64).read_until(b'\n', &mut line)? == 0 {
            return Ok(false);
        }
        if let Some(content) = line.strip_suffix(b"\n") {
            if content.strip_suffix(b"\r").unwrap_or(content) == marker {
                return Ok(true);
            }
        } else if line.len() == limit {
            reader.skip_until(b'\n')?;
        }
    }
}

#[test]
fn closing_during_startup_interrupts_the_readiness_wait() {
    let mut spec = WorkbenchSpec::bun(std::env::current_dir().unwrap());
    spec.program = "bun".into();
    spec.args = ["--no-env-file", "-e", "setInterval(() => {}, 1000)"]
        .map(Into::into)
        .to_vec();
    spec.ready_timeout = Duration::from_secs(2);
    let polls = std::cell::Cell::new(0);
    let result = WorkbenchSupervisor::start_until(spec, || {
        polls.set(polls.get() + 1);
        polls.get() > 1
    });
    assert!(
        matches!(result, Err(WorkbenchError::Io(error)) if error.kind() == io::ErrorKind::Interrupted)
    );
}
