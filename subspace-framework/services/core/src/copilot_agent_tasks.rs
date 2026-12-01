//! Private subject-to-task references. Prompts and credentials are never stored.

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::{config, state};

mod subjects;
mod submission;
pub use subjects::{is_registered_subject_kind, register_subject_kind};
pub use submission::{SUBMISSION_TIMEOUT, Submission, SubmissionTimeout};

const MAX_SUBJECT_TASKS: usize = 50;
const MAX_SUBJECT_ID_CHARS: usize = 200;
const MAX_TASK_ID_CHARS: usize = 100;
/// The current file version. Version 1 had no `monitor` flag.
const FILE_VERSION: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRef {
    pub repo: String,
    pub task_id: String,
    pub created_at: String,
    /// Whether a finished or stuck task raises an alert. Version 1 files have
    /// no flag; they read as monitored, which only affects active tasks
    /// because the watcher polls no others.
    #[serde(default = "monitored_by_default")]
    pub monitor: bool,
}

fn monitored_by_default() -> bool {
    true
}

/// One subject's reference, for a caller that works across subjects.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubjectTaskRef {
    pub subject: String,
    pub task: TaskRef,
}

#[derive(Serialize, Deserialize)]
struct File {
    version: u32,
    subjects: BTreeMap<String, Vec<TaskRef>>,
}

impl Default for File {
    fn default() -> Self {
        Self {
            version: FILE_VERSION,
            subjects: BTreeMap::new(),
        }
    }
}

#[derive(Clone)]
pub struct TaskStore {
    file: PathBuf,
}

impl TaskStore {
    pub fn from_system() -> Option<Self> {
        state::sibling("copilot-agent-tasks.json").map(Self::new)
    }

    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    fn read(&self) -> io::Result<File> {
        let mut file = state::read_versioned_json(
            &self.file,
            |file: &File| file.version,
            FILE_VERSION,
            "Unknown agent task file version.",
        )?;
        file.version = FILE_VERSION;
        file.subjects.retain(|subject, entries| {
            entries.retain(valid_entry);
            subject_parts(subject).is_some()
        });
        Ok(file)
    }

    pub fn tasks(&self, subject: &str) -> io::Result<Vec<TaskRef>> {
        if !valid_subject(subject) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid agent subject.",
            ));
        }
        let mut entries = self.read()?.subjects.remove(subject).unwrap_or_default();
        entries.drain(..entries.len().saturating_sub(MAX_SUBJECT_TASKS));
        Ok(entries)
    }

    pub fn record(&self, subject: &str, entry: TaskRef) -> io::Result<()> {
        self.record_many(&[SubjectTaskRef {
            subject: subject.to_owned(),
            task: entry,
        }])
    }

    /// Records references for multiple subjects in one read-modify-write.
    /// Every reference is validated before the file is changed.
    pub fn record_many(&self, references: &[SubjectTaskRef]) -> io::Result<()> {
        self.write_references(references, false)
    }

    /// Replay settled links without overwriting an existing monitor choice.
    pub(crate) fn record_missing(&self, references: &[SubjectTaskRef]) -> io::Result<()> {
        self.write_references(references, true)
    }

    fn write_references(
        &self,
        references: &[SubjectTaskRef],
        keep_existing: bool,
    ) -> io::Result<()> {
        if references
            .iter()
            .any(|reference| !valid_subject(&reference.subject) || !valid_entry(&reference.task))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid agent task reference.",
            ));
        }
        if references.is_empty() {
            return Ok(());
        }
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = self.read()?;
        let mut changed = false;
        for reference in references {
            let entries = file.subjects.entry(reference.subject.clone()).or_default();
            if keep_existing
                && entries
                    .iter()
                    .any(|entry| same_task(entry, &reference.task))
            {
                continue;
            }
            entries.retain(|entry| !same_task(entry, &reference.task));
            entries.push(reference.task.clone());
            entries.drain(..entries.len().saturating_sub(MAX_SUBJECT_TASKS));
            changed = true;
        }
        if changed {
            self.save(&file)?;
        }
        Ok(())
    }

    /// Every reference whose subject kind is registered in this process.
    pub fn all(&self) -> io::Result<Vec<SubjectTaskRef>> {
        let mut subjects = self.read()?.subjects;
        subjects.retain(|subject, _| valid_subject(subject));
        Ok(flatten(subjects))
    }

    /// Turns alerts on or off for every reference to `task_id` under a
    /// registered subject. `false` means the file holds no such task there;
    /// references under unregistered subjects keep their flags.
    // qual:api
    pub fn set_monitor(&self, task_id: &str, monitor: bool) -> io::Result<bool> {
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = self.read()?;
        if !apply_monitor(&mut file.subjects, task_id, monitor) {
            return Ok(false);
        }
        self.save(&file)?;
        Ok(true)
    }

    fn save(&self, file: &File) -> io::Result<()> {
        state::write_private_json(&self.file, file)
    }
}

fn same_task(left: &TaskRef, right: &TaskRef) -> bool {
    left.task_id == right.task_id && left.repo.eq_ignore_ascii_case(&right.repo)
}

/// The references of every subject, each paired with its subject key.
fn flatten(subjects: BTreeMap<String, Vec<TaskRef>>) -> Vec<SubjectTaskRef> {
    subjects
        .into_iter()
        .flat_map(|(subject, entries)| {
            entries.into_iter().map(move |task| SubjectTaskRef {
                subject: subject.clone(),
                task,
            })
        })
        .collect()
}

/// Sets the monitor flag of every matching reference under a registered
/// subject; `false` means none did.
fn apply_monitor(
    subjects: &mut BTreeMap<String, Vec<TaskRef>>,
    task_id: &str,
    monitor: bool,
) -> bool {
    let mut found = false;
    for entry in subjects
        .iter_mut()
        .filter(|(subject, _)| valid_subject(subject))
        .flat_map(|(_, entries)| entries)
    {
        if entry.task_id == task_id {
            entry.monitor = monitor;
            found = true;
        }
    }
    found
}

/// Whether this key can be recorded under a registered subject kind.
pub fn valid_subject(subject: &str) -> bool {
    subject_parts(subject).is_some_and(|(kind, _)| is_registered_subject_kind(kind))
}

fn subject_parts(subject: &str) -> Option<(&str, &str)> {
    let (kind, id) = subject.split_once(':')?;
    (subjects::valid_kind(kind)
        && (1..=MAX_SUBJECT_ID_CHARS).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte)))
    .then_some((kind, id))
}

fn valid_entry(entry: &TaskRef) -> bool {
    config::is_repo(&entry.repo)
        && (1..=MAX_TASK_ID_CHARS).contains(&entry.task_id.len())
        && entry
            .task_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::Arc;
    use std::thread;

    use super::{SubjectTaskRef, TaskRef, TaskStore, register_subject_kind};

    fn entry(id: &str) -> TaskRef {
        TaskRef {
            repo: "o/r".into(),
            task_id: id.into(),
            created_at: "2026-10-03T00:00:00Z".into(),
            monitor: true,
        }
    }

    #[test]
    fn app_subject_records_survive_reload() {
        register_subject_kind("example-finding").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tasks.json");
        let store = TaskStore::new(file.clone());
        store
            .record("example-finding:issue-7", entry("task-7"))
            .unwrap();
        let loaded = TaskStore::new(file)
            .tasks("example-finding:issue-7")
            .unwrap();
        assert_eq!(loaded, [entry("task-7")]);
    }

    #[test]
    fn an_existing_app_subject_fixture_loads() {
        register_subject_kind("example-finding").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tasks.json");
        fs::write(
            &file,
            r#"{"version":1,"subjects":{"example-finding:issue-7":[{"repo":"example-org/example-app","taskId":"task-7","createdAt":"2026-10-03T00:00:00Z"}]}}"#,
        )
        .unwrap();
        let loaded = TaskStore::new(file)
            .tasks("example-finding:issue-7")
            .unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].repo, "example-org/example-app");
        assert_eq!(loaded[0].task_id, "task-7");
        assert!(loaded[0].monitor);
    }

    #[test]
    fn unregistered_subjects_are_rejected_but_not_deleted_by_other_writes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tasks.json");
        let fixture = r#"{"version":2,"subjects":{"unregistered-finding:issue-7":[{"repo":"example-org/example-app","taskId":"task-7","createdAt":"2026-10-03T00:00:00Z","monitor":false}]}}"#;
        fs::write(&file, fixture).unwrap();
        let store = TaskStore::new(file.clone());
        assert!(store.tasks("unregistered-finding:issue-7").is_err());
        assert!(
            store
                .record("unregistered-finding:issue-7", entry("task-8"))
                .is_err()
        );
        assert!(store.all().unwrap().is_empty());
        store.record("chat:task-9", entry("task-9")).unwrap();
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap();
        assert_eq!(
            saved["subjects"]["unregistered-finding:issue-7"][0]["taskId"],
            "task-7"
        );
    }

    #[test]
    fn references_are_deduplicated_capped_and_survive_reload() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("private").join("tasks.json");
        let store = TaskStore::new(file.clone());
        for id in 0..55 {
            store.record("other:issue", entry(&id.to_string())).unwrap();
        }
        store.record("other:issue", entry("54")).unwrap();
        let loaded = TaskStore::new(file.clone()).tasks("other:issue").unwrap();
        assert_eq!(loaded.len(), 50);
        assert_eq!(loaded[0].task_id, "5");
        assert_eq!(loaded[49].task_id, "54");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(file.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
    }

    #[test]
    fn separate_handles_do_not_lose_concurrent_records() {
        let dir = tempfile::tempdir().unwrap();
        let file = Arc::new(dir.path().join("tasks.json"));
        thread::scope(|scope| {
            for id in 0..20 {
                let file = file.clone();
                scope.spawn(move || {
                    TaskStore::new((*file).clone())
                        .record("other:risk", entry(&id.to_string()))
                        .unwrap()
                });
            }
        });
        assert_eq!(
            TaskStore::new((*file).clone())
                .tasks("other:risk")
                .unwrap()
                .len(),
            20
        );
    }

    #[test]
    fn broken_files_are_not_overwritten_and_invalid_references_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tasks.json");
        fs::write(&file, "{broken").unwrap();
        let store = TaskStore::new(file.clone());
        assert!(store.record("other:risk", entry("task")).is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), "{broken");
        assert!(store.tasks("bad:subject").is_err());
        assert!(store.record("other:risk", entry("../unsafe")).is_err());
    }

    #[test]
    fn batch_record_validates_every_reference_before_writing() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tasks.json");
        let store = TaskStore::new(file.clone());
        let references = [
            SubjectTaskRef {
                subject: "other:first".into(),
                task: entry("task-1"),
            },
            SubjectTaskRef {
                subject: "bad subject".into(),
                task: entry("task-2"),
            },
        ];

        assert!(store.record_many(&references).is_err());
        assert!(!file.exists(), "an invalid batch writes no partial links");
    }

    #[test]
    fn version_1_files_load_as_monitored_and_save_as_version_2() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tasks.json");
        fs::write(
            &file,
            r#"{"version":1,"subjects":{"chat:task-1":[{"repo":"o/r","taskId":"task-1","createdAt":"2026-10-03T00:00:00Z"}]}}"#,
        )
        .unwrap();
        let store = TaskStore::new(file.clone());
        let loaded = store.tasks("chat:task-1").unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].monitor, "a version 1 reference is monitored");
        assert!(super::monitored_by_default());
        store.record("chat:task-1", entry("task-2")).unwrap();
        assert!(
            fs::read_to_string(&file)
                .unwrap()
                .contains("\"version\": 2")
        );
        fs::write(&file, r#"{"version":3,"subjects":{}}"#).unwrap();
        assert!(store.tasks("chat:task-1").is_err());
    }

    #[test]
    fn monitoring_toggles_by_task_id_and_every_subject_is_listed() {
        let dir = tempfile::tempdir().unwrap();
        let store = TaskStore::new(dir.path().join("tasks.json"));
        store.record("chat:task-1", entry("task-1")).unwrap();
        store.record("other:issue", entry("task-2")).unwrap();
        assert!(store.set_monitor("task-1", false).unwrap());
        assert!(!store.set_monitor("missing", false).unwrap());
        let all = store.all().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].subject, "chat:task-1");
        assert!(!all[0].task.monitor);
        assert_eq!(all[1].subject, "other:issue");
        assert!(all[1].task.monitor);
        assert!(store.set_monitor("task-1", true).unwrap());
        assert!(store.tasks("chat:task-1").unwrap()[0].monitor);
    }

    #[test]
    fn monitoring_changes_only_registered_references() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tasks.json");
        let fixture = r#"{"version":2,"subjects":{"unregistered-finding:issue-7":[{"repo":"example-org/example-app","taskId":"task-7","createdAt":"2026-10-03T00:00:00Z","monitor":true}]}}"#;
        fs::write(&file, fixture).unwrap();
        let store = TaskStore::new(file.clone());
        assert!(!store.set_monitor("task-7", false).unwrap());
        assert!(store.all().unwrap().is_empty());
        assert_eq!(fs::read_to_string(&file).unwrap(), fixture);
        store.record("chat:task-7", entry("task-7")).unwrap();
        assert!(store.set_monitor("task-7", false).unwrap());
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(
            saved["subjects"]["unregistered-finding:issue-7"][0]["monitor"],
            true
        );
        assert_eq!(saved["subjects"]["chat:task-7"][0]["monitor"], false);
    }
}
