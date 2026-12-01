//! App-owned build, test and runtime records for one draft install.

use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::drafts::Draft;

use super::{LOG_MAX, Outcome};

/// Which log of a draft.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Log {
    Build,
    Test,
    Runtime,
}

impl Log {
    pub(crate) const ALL: [Self; 3] = [Self::Build, Self::Test, Self::Runtime];

    pub(super) fn file(self) -> &'static str {
        match self {
            Self::Build => "build.log",
            Self::Test => "test.log",
            Self::Runtime => "runtime.log",
        }
    }

    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Build => "Build",
            Self::Test => "Test",
            Self::Runtime => "Runtime",
        }
    }
}

/// Keeps `outcome` as the draft's `log`.
pub(super) fn keep(draft: &Draft, log: Log, outcome: &Outcome) -> Result<(), String> {
    let verdict = if outcome.passed { "passed" } else { "failed" };
    let header = format!("{} {verdict}\n\n", log.title());
    let remaining = LOG_MAX.saturating_sub(header.len());
    let text = format!("{header}{}", log_tail(&outcome.output, remaining));
    write_log(draft, log, &text)
}

fn write_log(draft: &Draft, log: Log, text: &str) -> Result<(), String> {
    let dir = app_state_dir(draft)?;
    let tail = log_tail(text, LOG_MAX);
    crate::store::replace(&dir.join(log.file()), tail.as_bytes())
}

/// The draft's `log`, or an empty string.
pub(crate) fn read_log(draft: &Draft, log: Log) -> String {
    read_state_file(draft, log.file(), LOG_MAX as u64).unwrap_or_default()
}

/// Reads an app-owned state file after checking its install-scoped folder.
pub(crate) fn read_state_file(draft: &Draft, file: &str, max: u64) -> Option<String> {
    let dir = read_state_dir(draft).ok()?;
    let meta = fs::symlink_metadata(&dir).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    let path = dir.join(file);
    let meta = fs::symlink_metadata(&path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(max)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Creates each install-scoped state folder owner-only and refuses symlinks.
pub(crate) fn app_state_dir(draft: &Draft) -> Result<PathBuf, String> {
    let (state, folders) = state_folders(draft)?;
    for folder in folders {
        crate::drafts::owner_folder(&folder)?;
    }
    Ok(state)
}

/// Checks existing ancestors without creating folders or changing permissions.
pub(super) fn read_state_dir(draft: &Draft) -> Result<PathBuf, String> {
    let (state, folders) = state_folders(draft)?;
    for folder in folders {
        match fs::symlink_metadata(folder) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
            Ok(_) => return Err("Draft state is not a plain folder.".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(state)
}

fn state_folders(draft: &Draft) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let state = draft.state_dir()?;
    let root = draft
        .dir
        .parent()
        .and_then(Path::parent)
        .ok_or("The draft has no TSX data folder.")?;
    let relative = state
        .strip_prefix(root)
        .map_err(|_| "The draft state is outside the TSX data folder.")?;
    let mut at = root.to_path_buf();
    let mut folders = vec![at.clone()];
    for component in relative.components() {
        let std::path::Component::Normal(name) = component else {
            return Err("The draft state path is invalid.".into());
        };
        at.push(name);
        folders.push(at.clone());
    }
    Ok((state, folders))
}

/// A stopped run's queued batch must not land in the next run's fresh log.
/// The active check shares the store lock with reset and install deletion.
pub(crate) fn append_runtime_if_active(draft: &Draft, line: &str, active: &AtomicBool) {
    let _ = crate::store::locked(|| {
        if !active.load(Ordering::Acquire) {
            return Ok(());
        }
        draft.require_current()?;
        let mut text = read_log(draft, Log::Runtime);
        text.push_str(line.trim_end());
        text.push('\n');
        write_runtime(draft, &text)
    });
}

/// Starts a fresh log off the UI thread, before this run's first append.
/// An old reset queued behind the store lock must not erase a newer run's log.
pub(crate) fn reset_runtime_if_active(draft: &Draft, active: &AtomicBool) -> bool {
    crate::store::locked(|| {
        if !active.load(Ordering::Acquire) {
            return Err("The runtime log writer has stopped.".to_owned());
        }
        draft.require_current()?;
        write_runtime(draft, "")
    })
    .is_ok()
}

/// Diagnostics need atomic replacement and private storage, not an fsync for
/// every batch. Build/provenance records retain the durable store writer.
fn write_runtime(draft: &Draft, text: &str) -> Result<(), String> {
    let dir = app_state_dir(draft)?;
    let mut staged = tempfile::NamedTempFile::new_in(&dir).map_err(|error| error.to_string())?;
    staged
        .write_all(log_tail(text, LOG_MAX).as_bytes())
        .map_err(|error| error.to_string())?;
    staged
        .persist(dir.join(Log::Runtime.file()))
        .map_err(|error| error.error.to_string())?;
    Ok(())
}

/// The last `max` bytes of `text`, cut at a character boundary.
pub(crate) fn log_tail(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::{Log, append_runtime_if_active, read_log, reset_runtime_if_active, write_runtime};
    use crate::drafts::{Drafts, Name, Origin, Template};
    use crate::store::Paths;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn draft() -> (tempfile::TempDir, crate::drafts::Draft) {
        let folder = tempfile::tempdir().unwrap();
        let paths = Paths::beside(&folder.path().join("config.json"));
        let draft = Drafts::of(&paths)
            .create(
                &Name::parse("panel").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        (folder, draft)
    }

    #[test]
    fn a_stopped_batch_waiting_for_the_store_cannot_pollute_a_fresh_log() {
        let (_folder, draft) = draft();
        let active = Arc::new(AtomicBool::new(true));
        let queued = draft.clone();
        let token = active.clone();
        let worker = crate::store::locked(|| {
            let worker = std::thread::spawn(move || {
                append_runtime_if_active(&queued, "previous run", &token);
            });
            active.store(false, Ordering::Release);
            write_runtime(&draft, "").unwrap();
            worker
        });
        append_runtime_if_active(&draft, "next run", &AtomicBool::new(true));
        worker.join().unwrap();
        assert_eq!(read_log(&draft, Log::Runtime), "next run\n");
    }

    #[test]
    fn a_reset_waiting_for_the_store_is_cancelled_when_its_run_stops() {
        let (_folder, draft) = draft();
        let old = Arc::new(AtomicBool::new(true));
        let queued = draft.clone();
        let active = old.clone();
        let (ready, waiting) = std::sync::mpsc::channel();
        let worker = crate::store::locked(|| {
            let worker = std::thread::spawn(move || {
                ready.send(()).unwrap();
                let initialized = reset_runtime_if_active(&queued, &active);
                append_runtime_if_active(&queued, "old batch", &active);
                initialized
            });
            waiting.recv().unwrap();
            old.store(false, Ordering::Release);
            worker
        });
        let current = AtomicBool::new(true);
        assert!(reset_runtime_if_active(&draft, &current));
        append_runtime_if_active(&draft, "new batch", &current);
        assert!(!worker.join().unwrap());
        // Even a stale job that resumes after the new run's append is inert.
        assert!(!reset_runtime_if_active(&draft, &old));
        append_runtime_if_active(&draft, "late old batch", &old);
        assert_eq!(read_log(&draft, Log::Runtime), "new batch\n");
    }

    #[test]
    fn initialization_finishes_before_the_first_append_and_refuses_deleted_installs() {
        let (folder, draft) = draft();
        let active = Arc::new(AtomicBool::new(true));
        append_runtime_if_active(&draft, "earlier run", &active);
        let queued = draft.clone();
        let running = active.clone();
        std::thread::spawn(move || {
            assert!(reset_runtime_if_active(&queued, &running));
            append_runtime_if_active(&queued, "first batch", &running);
        })
        .join()
        .unwrap();
        assert_eq!(read_log(&draft, Log::Runtime), "first batch\n");

        let paths = Paths::beside(&folder.path().join("config.json"));
        let state = draft.state_dir().unwrap();
        Drafts::of(&paths).delete(&paths, &draft).unwrap();
        assert!(!reset_runtime_if_active(&draft, &active));
        append_runtime_if_active(&draft, "deleted run", &active);
        assert!(!state.exists());
        let replacement = Drafts::of(&paths)
            .create(&draft.name, Origin::Template(Template::Minimal))
            .unwrap();
        assert!(!reset_runtime_if_active(&draft, &active));
        assert!(!replacement.state_dir().unwrap().exists());
    }
}
