#![cfg(unix)]

use std::path::Path;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use subspace_core::{
    Secret,
    credentials::{Credential, Scheme, Source},
};

use super::super::{Checkout, tests::fixture::Repository};
use super::{Git, reader, stderr_reader};
use base64::Engine;

#[test]
fn output_capture_is_bounded_even_for_successful_children() {
    let pipe = reader(std::io::Cursor::new(vec![b'x'; 65]), 64);
    let message = pipe
        .recv_timeout(Duration::from_secs(2))
        .unwrap()
        .unwrap_err()
        .to_string();
    assert!(message.contains("Git"));
    assert!(!message.contains("xxxxx"));
}

fn script(repo: &Repository, contents: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = repo.root.join("test-only-git");
    std::fs::write(&path, contents).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    path
}

fn request<'a>(credential: &'a Credential, destination: &'a Path) -> Checkout<'a> {
    Checkout {
        credential,
        destination,
        commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        folder: "board",
        remote: "https://github.com/acme/board.git".into(),
        local_test: false,
    }
}

fn credential() -> Credential {
    Credential::new(
        Secret::new("dummy-test-only-canary-token"),
        Scheme::Bearer,
        Source::ConfigFile("github.token"),
    )
}

fn child_error(repo: &Repository, contents: &str) -> String {
    let tool = script(repo, contents);
    let credential = credential();
    let checkout = request(&credential, &repo.root);
    Git::new(&tool, &checkout, Instant::now() + Duration::from_secs(2))
        .run(&["fetch", "origin"])
        .unwrap_err()
        .to_string()
}

#[test]
fn child_stderr_and_encoded_credentials_never_enter_errors() {
    let repo = Repository::new();
    let tool = script(
        &repo,
        "#!/bin/sh\nindex=$((GIT_CONFIG_COUNT - 1))\neval \"header=\\$GIT_CONFIG_VALUE_$index\"\nprintf '%s\\n' dummy-test-only-canary-token \"$header\" >&2\nexit 1\n",
    );
    let credential = credential();
    let encoded = base64::engine::general_purpose::STANDARD
        .encode(format!("x-access-token:{}", credential.value.expose()));
    let checkout = request(&credential, &repo.root);
    let command = super::super::environment::command(&tool, &checkout, &["fetch", "origin"]);
    let arguments = format!("{:?}", command.get_args().collect::<Vec<_>>());
    let seq = subspace_core::log::recent().last().map_or(0, |row| row.seq);
    let message = super::run_command(
        command,
        Instant::now() + Duration::from_secs(2),
        super::STDOUT_BYTES,
    )
    .unwrap_err()
    .to_string();
    let records = serde_json::to_string(&subspace_core::log::recent_after(seq)).unwrap();
    for text in [&arguments, &message, &records] {
        assert!(!text.contains(credential.value.expose()));
        assert!(!text.contains(&encoded));
        assert!(!text.contains("Authorization: Basic"));
    }
}

#[test]
fn unsupported_filter_warning_is_terminal_even_when_git_exits_successfully() {
    let repo = Repository::new();
    let message = child_error(
        &repo,
        "#!/bin/sh\nprintf '%s\\n' 'warning: filtering not recognized by server, ignoring' >&2\nexit 0\n",
    );
    assert!(message.contains("filtered partial fetches"));
    assert!(message.contains("No archive fallback"));
}

#[test]
fn a_warning_early_in_a_large_stderr_chunk_is_detected() {
    let warning = Arc::new(AtomicBool::new(false));
    let mut bytes = b"warning: filtering not recognized by server, ignoring\n".to_vec();
    bytes.extend(std::iter::repeat_n(b'x', 512));
    let pipe = stderr_reader(std::io::Cursor::new(bytes), 4096, warning.clone());
    let _ = pipe.recv_timeout(Duration::from_secs(2)).unwrap().unwrap();
    assert!(warning.load(Ordering::SeqCst));
}

#[test]
fn unsupported_filter_warning_aborts_a_slow_transfer_early() {
    let repo = Repository::new();
    let tool = script(
        &repo,
        "#!/bin/sh\nprintf '%s\\n' 'warning: filtering not recognized by server, ignoring' >&2\nsleep 30\n",
    );
    let credential = credential();
    let checkout = request(&credential, &repo.root);
    let start = Instant::now();
    let result =
        Git::new(&tool, &checkout, start + Duration::from_secs(60)).run(&["fetch", "origin"]);
    assert!(result.is_err());
    assert!(start.elapsed() < Duration::from_secs(5));
}

#[test]
fn deadline_terminates_git_and_its_helpers() {
    let repo = Repository::new();
    let tool = script(
        &repo,
        "#!/bin/sh\nsleep 30 &\nprintf '%s' \"$$\" > \"$1\"\nwait\n",
    );
    let credential = credential();
    let checkout = request(&credential, &repo.root);
    let start = Instant::now();
    let git = Git::new(&tool, &checkout, start + Duration::from_secs(2));
    let pid_file = repo.root.join("child-process-group");
    assert!(git.run(&[pid_file.to_str().unwrap()]).is_err());
    assert!(start.elapsed() < Duration::from_secs(4));
    let group: i32 = std::fs::read_to_string(pid_file).unwrap().parse().unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    while group_exists(group) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        !group_exists(group),
        "Git helper process group survived the deadline"
    );
}

// qual:allow(unsafe) reason: "Test-only signal-zero query checks that the fixture's isolated process group no longer exists; it cannot deliver a signal."
fn group_exists(group: i32) -> bool {
    // SAFETY: signal zero only checks the isolated child fixture's process
    // group. The positive group ID was written by that child's trusted script.
    unsafe { libc::kill(-group, 0) == 0 }
}
