use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        JobObjects::IsProcessInJob,
        Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, ResumeThread,
            SuspendThread, TerminateProcess, WaitForSingleObject,
        },
    },
};

use super::{Tree, configure, thread};
use crate::bound::packages::git::{environment, tests::fixture::Repository};

const FIXTURE: &str = "bound::packages::git::process::platform::windows::tests::job_child_fixture";
const ROOT: &str = "SUBSPACE_TEST_GIT_JOB_ROOT";
const MODE: &str = "SUBSPACE_TEST_GIT_JOB_MODE";
const PROCESS_SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_MS: u32 = 5_000;

struct FixtureChild(Child);

impl Drop for FixtureChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn pid_path(root: &Path, mode: &str) -> PathBuf {
    root.join(format!("{mode}.pid"))
}

fn fixture(root: &Path, mode: &str) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", FIXTURE, "--nocapture"])
        .env_clear()
        .envs(environment::inherited())
        .env(ROOT, root)
        .env(MODE, mode)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

#[test]
fn job_child_fixture() {
    let Some(root) = std::env::var_os(ROOT) else {
        return;
    };
    let root = Path::new(&root);
    let mode = std::env::var(MODE).unwrap();
    std::fs::write(pid_path(root, &mode), std::process::id().to_string()).unwrap();
    if mode == "parent" {
        wait_for(&root.join("go"));
        let mut helper = fixture(root, "descendant").spawn().unwrap();
        assert!(helper.wait().is_ok());
    } else {
        assert_eq!(mode, "descendant");
        std::thread::sleep(Duration::from_secs(30));
    }
}

fn wait_for(path: &Path) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !path.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        path.exists(),
        "Windows fixture did not reach its bounded checkpoint"
    );
}

fn process(root: &Path, mode: &str) -> OwnedHandle {
    let path = pid_path(root, mode);
    wait_for(&path);
    let pid = std::fs::read_to_string(path).unwrap().parse().unwrap();
    open_process(pid).expect("fixture process is still running")
}

// qual:allow(unsafe) reason: "Test-only OpenProcess wrapper checks the fixture PID's handle before transferring its unique ownership to OwnedHandle."
fn open_process(pid: u32) -> Option<OwnedHandle> {
    // SAFETY: the PID comes from the isolated fixture. No handle is inherited.
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if handle.is_null() {
        return None;
    }
    // SAFETY: OpenProcess returned this uniquely owned, valid handle.
    Some(unsafe { OwnedHandle::from_raw_handle(handle) })
}

// qual:allow(unsafe) reason: "Test-only membership query borrows two live handles and a local Boolean output; no ownership moves."
fn in_job(process: HANDLE, tree: &Tree) -> bool {
    let mut member = 0;
    // SAFETY: process and job handles remain live and the output is local.
    let result = unsafe { IsProcessInJob(process, tree.0, &mut member) };
    assert_ne!(result, 0);
    member != 0
}

fn initial_suspend_count(child: &Child) -> u32 {
    let primary = thread::primary(child.id()).unwrap();
    // SAFETY: this is the fixture's suspended primary thread. The paired
    // resume undoes only our additional suspend and leaves creation suspension.
    let prior = unsafe { SuspendThread(primary.as_raw_handle()) };
    // SAFETY: the live owned thread handle is the same one just suspended.
    let restored = unsafe { ResumeThread(primary.as_raw_handle()) };
    assert_eq!(restored, prior + 1);
    prior
}

#[test]
fn job_is_installed_before_execution_and_owns_the_immediate_descendant() {
    let repo = Repository::new();
    let mut command = fixture(&repo.root, "parent");
    configure(&mut command);
    let mut child = FixtureChild(command.spawn().unwrap());
    let suspend_count = initial_suspend_count(&child.0);
    let ran_before_assignment = repo.root.join("parent.pid").exists();
    let tree = Tree::attach(&child.0).unwrap();
    std::fs::write(repo.root.join("go"), "start descendant").unwrap();
    let helper = process(&repo.root, "descendant");
    assert!(in_job(child.0.as_raw_handle(), &tree));
    assert!(in_job(helper.as_raw_handle(), &tree));
    drop(tree);
    assert!(child.0.wait().is_ok());
    // SAFETY: the helper handle stays live throughout this bounded wait.
    assert_eq!(
        unsafe { WaitForSingleObject(helper.as_raw_handle(), WAIT_MS) },
        WAIT_OBJECT_0
    );
    assert_eq!(suspend_count, 1, "fixture executed before job assignment");
    assert!(!ran_before_assignment);
}

#[test]
fn deadline_terminates_the_native_windows_parent_and_descendant() {
    let repo = Repository::new();
    std::fs::write(repo.root.join("go"), "start immediately").unwrap();
    let command = fixture(&repo.root, "parent");
    let started = Instant::now();
    let result = super::super::super::run_command(
        command,
        started + Duration::from_secs(5),
        super::super::super::STDOUT_BYTES,
    );
    assert!(result.is_err());
    assert!(started.elapsed() < Duration::from_secs(10));
    for mode in ["parent", "descendant"] {
        let path = pid_path(&repo.root, mode);
        assert!(path.exists(), "fixture did not execute {mode}");
        assert!(!stop_if_alive(&path), "{mode} survived the deadline");
    }
}

#[test]
fn uncontained_descendant_is_reported_alive_then_terminated_and_reaped() {
    let repo = Repository::new();
    // Deliberately omit Tree::attach: this is the escaped-process control.
    let mut child = FixtureChild(fixture(&repo.root, "descendant").spawn().unwrap());
    let helper = process(&repo.root, "descendant");
    let started = Instant::now();
    assert!(
        terminate_if_alive(helper),
        "uncontained descendant was not detected"
    );
    // Allow native timer granularity without accepting an immediate probe.
    let minimum_wait =
        Duration::from_millis(u64::from(WAIT_MS)).saturating_sub(Duration::from_secs(1));
    assert!(
        started.elapsed() >= minimum_wait,
        "natural-completion wait was skipped"
    );
    let status = child.0.try_wait().unwrap().expect("fixture was not reaped");
    assert!(!status.success(), "fixture exited without forced cleanup");
}

fn stop_if_alive(path: &Path) -> bool {
    let pid = std::fs::read_to_string(path).unwrap().parse().unwrap();
    open_process(pid).is_some_and(terminate_if_alive)
}

// qual:allow(unsafe) reason: "Test-failure cleanup waits for natural completion before terminating only the owned fixture process handle, with bounded native waits."
fn terminate_if_alive(process: OwnedHandle) -> bool {
    // Job termination is asynchronous. Observe bounded natural completion
    // before emergency cleanup; never let cleanup change the failing verdict.
    // SAFETY: the owned process handle remains live through this bounded wait.
    let result = unsafe { WaitForSingleObject(process.as_raw_handle(), WAIT_MS) };
    let failure = match result {
        WAIT_OBJECT_0 => return false,
        WAIT_TIMEOUT => None,
        WAIT_FAILED => Some(format!(
            "Fixture wait failed: {}",
            std::io::Error::last_os_error()
        )),
        other => Some(format!("Unexpected fixture wait result: {other:#x}")),
    };
    // SAFETY: emergency cleanup is limited to this owned fixture process and
    // runs only after its bounded natural-completion wait was unsuccessful.
    let cleanup = unsafe {
        TerminateProcess(process.as_raw_handle(), 1);
        WaitForSingleObject(process.as_raw_handle(), WAIT_MS)
    };
    if let Some(error) = failure {
        panic!("{error}; cleanup wait result: {cleanup:#x}");
    }
    assert_eq!(
        cleanup, WAIT_OBJECT_0,
        "Fixture cleanup failed after natural wait timed out"
    );
    true
}
