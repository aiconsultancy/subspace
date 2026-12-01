//! Non-blocking capture: no reader threads or unbounded waits during cleanup.

use std::fs::File;
use std::io::{ErrorKind, Read as _};
use std::process::{Child, ExitStatus};
use std::time::{Duration, Instant};

use rustix::process::{Pid, Signal, WaitId, WaitIdOptions};

use super::{CLEANUP_LIMIT, POLL};
use crate::toolchain::{LOG_MAX, Outcome};

const CHUNK_BYTES: usize = 8192;
// Limit work per poll even when a writer continuously fills a pipe.
const READS_PER_POLL: usize = 16;

struct Pipe {
    file: File,
    bytes: Vec<u8>,
    state: PipeState,
}

#[derive(PartialEq, Eq)]
enum PipeState {
    Open,
    Closed,
    Failed,
}

impl Pipe {
    fn new(file: File) -> Result<Self, String> {
        rustix::io::ioctl_fionbio(&file, true).map_err(|error| error.to_string())?;
        Ok(Self {
            file,
            bytes: Vec::new(),
            state: PipeState::Open,
        })
    }

    fn poll(&mut self) -> Result<(), String> {
        let mut chunk = [0; CHUNK_BYTES];
        for _ in 0..READS_PER_POLL {
            match self.file.read(&mut chunk) {
                Ok(0) => {
                    self.state = PipeState::Closed;
                    break;
                }
                Ok(read) => {
                    let keep = read.min(LOG_MAX.saturating_sub(self.bytes.len()));
                    self.bytes.extend_from_slice(&chunk[..keep]);
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => {
                    self.state = PipeState::Failed;
                    return Err(format!("Could not read nsh output: {error}"));
                }
            }
        }
        Ok(())
    }
}

fn pipes(child: &mut Child) -> Result<Vec<Pipe>, String> {
    use std::os::fd::OwnedFd;
    let stdout = child
        .stdout
        .take()
        .map(|pipe| File::from(OwnedFd::from(pipe)));
    let stderr = child
        .stderr
        .take()
        .map(|pipe| File::from(OwnedFd::from(pipe)));
    [stdout, stderr]
        .into_iter()
        .flatten()
        .map(Pipe::new)
        .collect()
}

fn poll_pipes(pipes: &mut [Pipe]) -> Result<(), String> {
    for pipe in pipes
        .iter_mut()
        .filter(|pipe| pipe.state == PipeState::Open)
    {
        pipe.poll()?;
    }
    Ok(())
}

pub(super) fn wait(mut child: Child, limit: Duration) -> Outcome {
    let Some(pid) = i32::try_from(child.id()).ok().and_then(Pid::from_raw) else {
        let _ = child.kill();
        return super::failed("nsh has an invalid process id; termination is unconfirmed.".into());
    };
    let mut pipes = match pipes(&mut child) {
        Ok(pipes) => pipes,
        Err(reason) => return finish(child, pid, Vec::new(), Some(reason)),
    };
    let (reason, owned) = observe(pid, &mut pipes, Instant::now() + limit);
    finish_owned(child, pid, pipes, reason, owned)
}

fn observe(pid: Pid, pipes: &mut [Pipe], deadline: Instant) -> (Option<String>, bool) {
    loop {
        if let Err(reason) = poll_pipes(pipes) {
            return (Some(reason), true);
        }
        // WNOWAIT retains ownership of the leader's PID until the group is
        // signalled. try_wait here would reap it and permit PID/PGID reuse.
        match rustix::process::waitid(
            WaitId::Pid(pid),
            WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT,
        ) {
            Ok(Some(_)) => return (None, true),
            Ok(None) | Err(rustix::io::Errno::INTR) => {}
            Err(error) => {
                return (
                    Some(format!("Could not inspect nsh termination: {error}")),
                    false,
                );
            }
        }
        if Instant::now() >= deadline {
            return (Some("nsh exceeded its run time limit.".into()), true);
        }
        std::thread::sleep(POLL);
    }
}

fn finish(child: Child, pid: Pid, pipes: Vec<Pipe>, reason: Option<String>) -> Outcome {
    finish_owned(child, pid, pipes, reason, true)
}

fn finish_owned(
    mut child: Child,
    pid: Pid,
    mut pipes: Vec<Pipe>,
    reason: Option<String>,
    owned: bool,
) -> Outcome {
    let mut diagnostics = reason.into_iter().collect::<Vec<_>>();
    // Send terminating signals before reaping; never send them to a reused PGID.
    let signal_error = if owned {
        stop_owned_group(&mut child, pid)
    } else {
        diagnostics
            .push("Process-group ownership is unconfirmed; no group signal was sent.".into());
        None
    };
    let status = cleanup(&mut child, &mut pipes, &mut diagnostics);
    if let Some(error) = signal_error {
        // macOS may refuse a signal to an already-exited sandboxed group.
        // Suppress that error only after reaping and confirming group absence.
        // This existence probe sends no terminating signal after PID ownership
        // ends. A reused or inaccessible group conservatively remains a failure.
        let absent = status.is_some()
            && rustix::process::test_kill_process_group(pid) == Err(rustix::io::Errno::SRCH);
        if !absent {
            diagnostics.push(format!("Could not stop nsh's process group: {error}."));
        }
    }
    let output = pipes
        .iter()
        .map(|pipe| String::from_utf8_lossy(&pipe.bytes))
        .collect::<String>();
    if diagnostics.is_empty() {
        return Outcome {
            passed: status.is_some_and(|status| status.success()),
            output: super::plain(&output),
        };
    }
    diagnostics.push(termination(status, &pipes));
    super::failed(format!(
        "{}\n{}",
        super::plain(&output),
        diagnostics.join("\n")
    ))
}

fn stop_owned_group(child: &mut Child, pid: Pid) -> Option<rustix::io::Errno> {
    match rustix::process::kill_process_group(pid, Signal::KILL) {
        Ok(()) | Err(rustix::io::Errno::SRCH) => None,
        Err(error) => {
            let _ = child.kill();
            Some(error)
        }
    }
}

fn cleanup(
    child: &mut Child,
    pipes: &mut [Pipe],
    diagnostics: &mut Vec<String>,
) -> Option<ExitStatus> {
    let deadline = Instant::now() + CLEANUP_LIMIT;
    let mut status = None;
    loop {
        if status.is_none() {
            match child.try_wait() {
                Ok(current) => status = current,
                Err(error) => {
                    diagnostics.push(format!("Could not reap nsh: {error}."));
                    break;
                }
            }
        }
        if let Err(reason) = poll_pipes(pipes) {
            diagnostics.push(reason);
        }
        if status.is_some() && pipes.iter().all(|pipe| pipe.state != PipeState::Open) {
            return status;
        }
        if Instant::now() >= deadline {
            diagnostics.push("nsh cleanup reached its deadline.".into());
            break;
        }
        std::thread::sleep(POLL);
    }
    status
}

fn termination(status: Option<ExitStatus>, pipes: &[Pipe]) -> String {
    let child = if status.is_some() {
        "the child was terminated and reaped"
    } else {
        "child termination and reaping were not confirmed"
    };
    let output = if pipes.iter().all(|pipe| pipe.state == PipeState::Closed) {
        "output pipes closed"
    } else {
        "remaining output pipes were closed locally"
    };
    format!("{child}; {output}.")
}

#[cfg(test)]
mod tests {
    use super::{CLEANUP_LIMIT, Pipe, PipeState, cleanup, observe};
    use std::fs::File;
    use std::io::Write as _;
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;
    use std::process::Command;
    use std::time::{Duration, Instant};

    #[test]
    fn an_open_capture_stream_cannot_extend_the_cleanup_deadline() {
        let (reader, mut writer) = UnixStream::pair().unwrap();
        writer.write_all(b"kept diagnostic").unwrap();
        let mut pipes = vec![Pipe::new(File::from(OwnedFd::from(reader))).unwrap()];
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let mut diagnostics = Vec::new();
        let started = Instant::now();

        let status = cleanup(&mut child, &mut pipes, &mut diagnostics);

        assert!(status.unwrap().success());
        assert_eq!(pipes[0].bytes, b"kept diagnostic");
        assert!(pipes[0].state == PipeState::Open);
        assert!(diagnostics.iter().any(|text| text.contains("deadline")));
        assert!(started.elapsed() < CLEANUP_LIMIT + Duration::from_secs(1));
    }

    #[test]
    fn observing_an_exit_retains_the_leader_until_cleanup_reaps_it() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let pid = rustix::process::Pid::from_raw(child.id() as i32).unwrap();
        let (reason, owned) = observe(pid, &mut [], Instant::now() + Duration::from_secs(1));
        assert!(reason.is_none());
        assert!(owned);
        let status = rustix::process::waitid(
            rustix::process::WaitId::Pid(pid),
            rustix::process::WaitIdOptions::EXITED
                | rustix::process::WaitIdOptions::NOHANG
                | rustix::process::WaitIdOptions::NOWAIT,
        )
        .unwrap();
        assert!(status.is_some());
        assert!(child.wait().unwrap().success());
    }
}
