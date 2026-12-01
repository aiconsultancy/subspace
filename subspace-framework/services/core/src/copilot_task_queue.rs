//! Prompts queued for one Copilot cloud task, and the one prompt a batch of
//! them becomes.
//!
//! A Space that writes Copilot prompts can queue a prompt instead of
//! starting a task. The Copilot Agents Space lists the queue and sends a
//! selection from one repository as one task. The file holds prompts,
//! repositories and local subject keys, never credentials. It is written
//! owner-only, beside the state file.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{config, state};

mod combine;
mod settlement;
pub use combine::{CombineError, Combined, combine};
use settlement::ConfirmedBatch;

/// The file beside the state file.
const FILE_NAME: &str = "copilot-task-queue.json";
const FILE_VERSION: u32 = 3;
/// The most prompts the queue keeps. Adding one more fails.
pub const MAX_QUEUED: usize = 200;
/// The longest prompt one item may hold, in UTF-16 code units, as GitHub
/// counts them. The same limit applies to a combined prompt.
pub const MAX_PROMPT_UTF16: usize = 60_000;
/// An id is 16 hexadecimal digits; allow some room.
const MAX_ID_CHARS: usize = 32;
const MAX_REPO_CHARS: usize = 140;
const MAX_SOURCE_CHARS: usize = 64;
const MAX_TITLE_CHARS: usize = 300;
const MAX_SUBJECT_CHARS: usize = 265;

/// One queued prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPrompt {
    /// Local and random; never sent to GitHub.
    pub id: String,
    /// `owner/name`, as the queuing Space validated it.
    pub repo: String,
    /// What kind of item it came from, in words, such as "Code scanning alert".
    pub source: String,
    /// The task store's subject key (`kind:id`), so a sent task can be
    /// linked back to the item. `None` when the item has no subject.
    #[serde(default)]
    pub subject: Option<String>,
    pub title: String,
    pub prompt: String,
    /// RFC 3339.
    pub queued_at: String,
}

/// What a Space gives to the queue's `add`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewPrompt {
    pub repo: String,
    pub source: String,
    pub subject: Option<String>,
    pub title: String,
    pub prompt: String,
}

#[derive(Serialize, Deserialize)]
struct File {
    version: u32,
    items: Vec<QueuedPrompt>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    claimed: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    confirmed: Vec<ConfirmedBatch>,
}

impl Default for File {
    fn default() -> Self {
        Self {
            version: FILE_VERSION,
            items: Vec::new(),
            claimed: Vec::new(),
            confirmed: Vec::new(),
        }
    }
}

/// The queue file. Each call reads the file again, so separate handles agree.
// qual:api
#[derive(Debug, Clone)]
pub struct TaskQueue {
    file: PathBuf,
}

/// A durable claim. Dropping it keeps the prompts held, since the outcome
/// may be unknown. Only a confirmed result or a proven non-dispatch advances it.
#[must_use]
pub struct QueueClaim {
    file: PathBuf,
    ids: Vec<String>,
}

impl QueueClaim {
    /// Make the prompts eligible again after a proven non-dispatch.
    pub fn release(self) -> io::Result<()> {
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = File::read(&self.file)?;
        file.claimed.retain(|id| !self.ids.contains(id));
        save(&self.file, &file)
    }
}

impl TaskQueue {
    /// `copilot-task-queue.json` beside the state file; `None` without one.
    pub fn from_system() -> Option<Self> {
        state::sibling(FILE_NAME).map(Self::new)
    }

    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    /// Eligible prompts, oldest first. Invalid or held entries are left out.
    pub fn items(&self) -> io::Result<Vec<QueuedPrompt>> {
        let file = File::read(&self.file)?;
        Ok(file
            .items
            .into_iter()
            .filter(|item| !file.claimed.contains(&item.id))
            .collect())
    }

    /// Claim the exact prompts shown in a confirmation, or leave the queue
    /// unchanged. Persist the claim before any external request is attempted.
    pub fn claim(&self, expected: &[QueuedPrompt]) -> io::Result<QueueClaim> {
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = File::read(&self.file)?;
        if expected.is_empty() || !expected.iter().all(|item| file.is_available(item)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The queue changed or a prompt is already held. Close this confirmation and refresh the Queue.",
            ));
        }
        let ids: Vec<String> = expected.iter().map(|item| item.id.clone()).collect();
        file.claimed.extend(ids.iter().cloned());
        save(&self.file, &file)?;
        Ok(QueueClaim {
            file: self.file.clone(),
            ids,
        })
    }

    /// Queues a prompt, replacing an eligible prompt for the same subject and
    /// repository. A held prompt cannot be replaced.
    pub fn add(&self, prompt: NewPrompt) -> io::Result<QueuedPrompt> {
        let item = QueuedPrompt {
            id: format!("{:016x}", rand::random::<u64>()),
            repo: prompt.repo,
            source: prompt.source,
            subject: prompt.subject,
            title: prompt.title,
            prompt: prompt.prompt,
            queued_at: chrono::Utc::now().to_rfc3339(),
        };
        if !valid_item(&item) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The prompt cannot be queued: it is empty, too long or has no valid repository.",
            ));
        }
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = File::read(&self.file)?;
        if file.items.iter().any(|old| {
            old.id == item.id || (file.claimed.contains(&old.id) && same_subject(old, &item))
        }) {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "A queued prompt with this identity or subject is already held.",
            ));
        }
        file.items.retain(|old| !same_subject(old, &item));
        if file.items.len() >= MAX_QUEUED {
            return Err(io::Error::new(
                io::ErrorKind::QuotaExceeded,
                format!("The queue holds {MAX_QUEUED} prompts. Send or remove some first."),
            ));
        }
        file.items.push(item.clone());
        save(&self.file, &file)?;
        Ok(item)
    }

    /// Removes eligible items with these ids. Held items are left untouched.
    pub fn remove(&self, ids: &[String]) -> io::Result<usize> {
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = File::read(&self.file)?;
        let before = file.items.len();
        file.items
            .retain(|item| !ids.contains(&item.id) || file.claimed.contains(&item.id));
        let removed = before - file.items.len();
        if removed > 0 {
            save(&self.file, &file)?;
        }
        Ok(removed)
    }
}

impl File {
    fn read(path: &Path) -> io::Result<Self> {
        let mut file = state::read_versioned_json(
            path,
            |file: &File| file.version,
            FILE_VERSION,
            "Unknown Copilot task queue file version.",
        )?;
        file.version = FILE_VERSION;
        file.items.retain(valid_item);
        Ok(file)
    }

    fn is_available(&self, item: &QueuedPrompt) -> bool {
        !self.claimed.contains(&item.id) && self.items.contains(item)
    }

    fn forget(&mut self, ids: &[String]) {
        self.items.retain(|item| !ids.contains(&item.id));
        self.claimed.retain(|id| !ids.contains(id));
        self.confirmed.retain(|batch| batch.ids != ids);
    }
}

fn save(path: &Path, file: &File) -> io::Result<()> {
    state::write_private_json(path, file)
}

/// Both name the same subject in the same repository.
fn same_subject(old: &QueuedPrompt, new: &QueuedPrompt) -> bool {
    old.subject.is_some() && old.subject == new.subject && old.repo.eq_ignore_ascii_case(&new.repo)
}

fn valid_item(item: &QueuedPrompt) -> bool {
    valid_repo(&item.repo)
        && !item.id.is_empty()
        && item.id.len() <= MAX_ID_CHARS
        && bounded(&item.source, MAX_SOURCE_CHARS)
        && bounded(&item.title, MAX_TITLE_CHARS)
        && item
            .subject
            .as_deref()
            .is_none_or(|subject| bounded(subject, MAX_SUBJECT_CHARS) && subject.contains(':'))
        && !item.prompt.trim().is_empty()
        && item.prompt.encode_utf16().count() <= MAX_PROMPT_UTF16
}

/// Non-empty, one line and no longer than `max` characters.
fn bounded(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().count() <= max && !text.contains(['\n', '\r'])
}

/// `owner/name`, in the characters GitHub allows.
fn valid_repo(repo: &str) -> bool {
    repo.len() <= MAX_REPO_CHARS && config::is_repo(repo)
}

#[cfg(test)]
mod tests;
