//! Lifetime and pipe protocol of the bundled Headscale helper.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
#[cfg(target_os = "macos")]
use url::Url;

const POLL_SHUTDOWN: Duration = Duration::from_millis(15);
const MAX_READY_BYTES: u64 = 4096;
#[cfg(unix)]
const PRIVATE_BINARY_MODE: u32 = 0o700;

include!(concat!(env!("OUT_DIR"), "/embedded_network.rs"));

#[derive(Deserialize)]
pub(super) struct Ready {
    pub(super) address: SocketAddr,
    pub(super) password: String,
}

pub(super) struct Running {
    child: Child,
    input: Arc<Mutex<Option<ChildStdin>>>,
    _executable: Option<tempfile::TempDir>,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Ok(mut input) = self.input.lock() {
            input.take();
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => std::thread::sleep(POLL_SHUTDOWN),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn helper_binary() -> Result<(PathBuf, Option<tempfile::TempDir>), String> {
    #[cfg(target_os = "macos")]
    if let Ok(executable) = std::env::current_exe()
        && let Some(macos) = executable.parent().filter(|path| path.ends_with("MacOS"))
        && let Some(contents) = macos.parent().filter(|path| path.ends_with("Contents"))
    {
        let helper = contents.join("Helpers/subspace-network");
        if helper.is_file() {
            return Ok((helper, None));
        }
    }
    let image =
        EMBEDDED_NETWORK.ok_or("This build does not contain the embedded network client.")?;
    let executable = tempfile::Builder::new()
        .prefix("subspace-network-")
        .tempdir()
        .map_err(|_| "Could not prepare the embedded network client.")?;
    let binary = executable.path().join(if cfg!(windows) {
        "network.exe"
    } else {
        "network"
    });
    write_executable(&binary, image)
        .map_err(|_| "Could not prepare the embedded network client.")?;
    Ok((binary, Some(executable)))
}

pub(super) fn start(initial: &serde_json::Value) -> Result<(Running, Ready), String> {
    let (binary, executable) = helper_binary()?;
    let mut child = Command::new(binary)
        .env("TS_NO_LOGS_NO_SUPPORT", "true")
        .env("TS_FORCE_NOISE_443", "true")
        .env("TS_DISABLE_PORTMAPPER", "1")
        .env_remove("TS_AUTHKEY")
        .env_remove("TS_AUTH_KEY")
        .env_remove("TS_CLIENT_ID")
        .env_remove("TS_CLIENT_SECRET")
        .env_remove("TS_ID_TOKEN")
        .env_remove("TS_AUDIENCE")
        .env_remove("TSNET_FORCE_LOGIN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Could not start the embedded network client.")?;
    let input = child.stdin.take();
    let output = child.stdout.take();
    let _reports = child
        .stderr
        .take()
        .map(|reports| std::thread::spawn(move || browser_reports(reports)));
    let running = Running {
        child,
        input: Arc::new(Mutex::new(None)),
        _executable: executable,
    };
    let mut input = input.ok_or("Could not open the embedded network configuration pipe.")?;
    let output = output.ok_or("Could not open the embedded network readiness pipe.")?;
    let ready = initialise(&mut input, output, initial)?;
    *running
        .input
        .lock()
        .map_err(|_| "Could not retain the private network connection.")? = Some(input);
    Ok((running, ready))
}

fn initialise(
    input: &mut ChildStdin,
    output: impl Read,
    initial: &serde_json::Value,
) -> Result<Ready, String> {
    serde_json::to_writer(&mut *input, initial)
        .map_err(|_| "Could not initialise the embedded network client.")?;
    input
        .write_all(b"\n")
        .map_err(|_| "Could not initialise the embedded network client.")?;
    let mut line = String::new();
    BufReader::new(output)
        .take(MAX_READY_BYTES)
        .read_line(&mut line)
        .map_err(|_| "Could not read embedded network readiness.")?;
    serde_json::from_str(&line).map_err(|_| {
        "Could not join the private network. Check the coordinator and enrolment key.".into()
    })
}

fn browser_reports(report: impl Read) {
    use subspace_framework::core::log::{Level, Logger};

    let log = Logger::new("embedded-network");
    for report in BufReader::new(report).lines().map_while(Result::ok) {
        let level = match report.as_str() {
            "cannot open the private browser" => Level::Warn,
            "private browser loaded the HTTPS page" => Level::Info,
            _ => continue,
        };
        log.record(level, report, &[]);
    }
}

#[cfg(target_os = "macos")]
pub(super) fn configure_browser(running: &Running) -> Result<(), String> {
    let input = Arc::downgrade(&running.input);
    if !subspace_framework::dashboard::links::configure_external_opener(move |raw| {
        let Ok(url) = Url::parse(raw) else {
            return false;
        };
        if subspace_client_fleet::operator_proxy(&url).is_none() {
            return false;
        }
        if let Some(input) = input.upgrade()
            && let Ok(mut input) = input.lock()
            && let Some(input) = input.as_mut()
            && let Ok(mut request) = serde_json::to_vec(&serde_json::json!({"open_url": raw}))
        {
            request.push(b'\n');
            let _ = input.write_all(&request);
        }
        // A private link must never fall back to the normal browser.
        true
    }) {
        return Err("Could not configure the private browser.".into());
    }
    Ok(())
}

fn write_executable(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(PRIVATE_BINARY_MODE);
    }
    options.open(path)?.write_all(bytes)
}
