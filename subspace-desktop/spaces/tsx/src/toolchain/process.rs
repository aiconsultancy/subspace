//! Running nsh: waiting for it within the time limit, and reading what it
//! says as plain text.
//!
//! Cleanup signals the owned Unix process group, not arbitrary descendants
//! that have left that group. Output EOF and reaping confirm only the resources
//! reported in diagnostics; process-group cleanup is not a containment boundary.

use std::process::{Child, Command};
use std::time::Duration;

use super::{Outcome, RUN_LIMIT};

const POLL: Duration = Duration::from_millis(10);
const CLEANUP_LIMIT: Duration = Duration::from_millis(500);

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod bounded;

pub(super) fn failed(output: String) -> Outcome {
    Outcome {
        passed: false,
        output,
    }
}

/// Gives each process its own group so timeout cleanup includes its children.
pub(super) fn configure(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        command.process_group(0);
    }
}

/// Waits for `child` and its output, bounding both by the run limit and a
/// short pipe-close grace period.
pub(super) fn wait(child: Child) -> Outcome {
    wait_with_limit(child, RUN_LIMIT)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn wait_with_limit(child: Child, limit: Duration) -> Outcome {
    bounded::wait(child, limit)
}

// Other platforms already refuse draft execution in sandboxed(). Never start
// blocking pipe readers on them, even if this internal helper is called.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(super) fn wait_with_limit(mut child: Child, _limit: Duration) -> Outcome {
    let _ = child.kill();
    let deadline = std::time::Instant::now() + CLEANUP_LIMIT;
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return failed("Bounded nsh capture is unavailable on this platform; the child was terminated and reaped.".into()),
            Ok(None) => std::thread::sleep(POLL),
            Err(error) => return failed(format!("Bounded nsh capture is unavailable; could not confirm child termination: {error}")),
        }
    }
    failed("Bounded nsh capture is unavailable; child termination was not confirmed before the cleanup deadline.".into())
}

/// `text` without terminal colour codes.
pub(crate) fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            for next in chars.by_ref() {
                if next.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    mod unix {
        use super::super::{configure, wait_with_limit};
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        fn group_shell(script: &str) -> std::io::Result<std::process::Child> {
            let mut command = Command::new("/bin/sh");
            command
                .args(["-c", script])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure(&mut command);
            command.spawn()
        }

        fn process_group(child: &std::process::Child) -> rustix::process::Pid {
            rustix::process::Pid::from_raw(child.id() as i32).unwrap()
        }

        #[test]
        fn a_timeout_stops_the_child_process_group_and_finishes_its_pipe_readers() {
            let child = group_shell("sleep 10 & wait").unwrap();
            let group = process_group(&child);
            let started = Instant::now();

            let outcome = wait_with_limit(child, Duration::from_millis(120));

            assert!(!outcome.passed);
            assert!(outcome.output.contains("child was terminated and reaped"));
            assert!(started.elapsed() < Duration::from_secs(2));
            assert!(rustix::process::test_kill_process_group(group).is_err());
        }

        #[test]
        fn an_exited_parent_does_not_leave_pipe_holding_children_or_block_the_wait() {
            let child = group_shell("sleep 10 & exit 0").unwrap();
            let group = process_group(&child);
            let started = Instant::now();

            let outcome = wait_with_limit(child, Duration::from_secs(2));

            assert!(outcome.passed);
            assert!(started.elapsed() < Duration::from_secs(2));
            assert!(rustix::process::test_kill_process_group(group).is_err());
        }

        #[test]
        fn a_timeout_keeps_output_captured_before_the_deadline() {
            let child = group_shell("printf 'before timeout\\n'; sleep 10").unwrap();
            let outcome = wait_with_limit(child, Duration::from_millis(120));
            assert!(!outcome.passed);
            assert!(outcome.output.contains("before timeout"));
            assert!(outcome.output.contains("child was terminated and reaped"));
            assert!(outcome.output.contains("output pipes closed"));
        }
    }
}
