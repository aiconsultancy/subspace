//! Evidence belongs to the selected issue. Its cached rows outlive a refresh
//! and recent issue visits, within one account and access scope.
#[cfg(test)]
mod tests;
mod view;
pub(crate) use view::section;

use std::{collections::VecDeque, time::Instant};

use gpui_kit::{AppContext as _, Context, FocusHandle, SharedString, Task};
use subspace_api_client::{
    Backend, Error,
    hub::{HubSnapshot, HubStatus, IssueStatus, ReadError, ScopeGeneration},
    issue_evidence::IssueEvidence,
    markdown::{Options, prepare_markdown},
    media::IssueImage,
};

use crate::Issues;

const RECENT_ISSUES: usize = 2;

#[derive(Clone, PartialEq, Eq)]
struct ReadKey {
    issue: String,
    updated_at: Option<Instant>,
}

#[derive(Default)]
pub(crate) struct Read {
    key: Option<ReadKey>,
    error: Option<Error>,
    task: Option<Task<()>>,
}

/// The Evidence section's state that outlives one issue: cached rows and
/// the section's focus handle.
pub(crate) struct EvidenceState {
    cache: Cache,
    pub(crate) focus: FocusHandle,
}

impl EvidenceState {
    pub(crate) fn new<T>(cx: &mut Context<T>) -> Self {
        Self {
            cache: Cache::default(),
            focus: cx.focus_handle(),
        }
    }
}

#[derive(Default)]
struct Cache {
    rows: VecDeque<(String, Vec<Entry>)>,
    generation: Option<ScopeGeneration>,
    endpoint: Endpoint,
}

#[derive(Default, PartialEq, Eq)]
enum Endpoint {
    #[default]
    Unknown,
    Supported,
    Unsupported,
}

pub(crate) struct Entry {
    data: IssueEvidence,
    note: Option<SharedString>,
    images: Vec<IssueImage>,
}

impl Entry {
    fn new(data: IssueEvidence) -> Self {
        let images = data
            .screenshots()
            .map(|media| IssueImage {
                alt_text: media.file_name.clone(),
                media,
                comment_id: None,
            })
            .collect();
        let note = data
            .note
            .as_deref()
            .map(|note| prepare_markdown(note, &Options::new(&[], &[])).into());
        Self { data, note, images }
    }
}

impl Cache {
    fn rows(&self, issue: &str) -> Option<&[Entry]> {
        self.rows
            .iter()
            .find(|(id, _)| id == issue)
            .map(|(_, rows)| rows.as_slice())
    }

    fn take(&mut self, issue: &str) -> Option<(String, Vec<Entry>)> {
        let index = self.rows.iter().position(|(id, _)| id == issue)?;
        self.rows.remove(index)
    }

    fn store(&mut self, issue: &str, data: Vec<IssueEvidence>) -> bool {
        if let Some(previous) = self.take(issue)
            && previous.1.iter().map(|row| &row.data).eq(data.iter())
        {
            self.rows.push_front(previous);
            return false;
        }
        self.rows
            .push_front((issue.to_owned(), data.into_iter().map(Entry::new).collect()));
        self.rows.truncate(RECENT_ISSUES);
        true
    }
}

// qual:allow(coupling, oi) reason: "The read follows the board's open issue, scoped hub and retained display."
impl Issues {
    /// `shown` says whether the snapshot's issue is this Space's to show.
    pub(crate) fn follow_issue_evidence(
        &mut self,
        snapshot: &HubSnapshot,
        shown: bool,
        cx: &mut Context<Self>,
    ) {
        let generation = Some(snapshot.generation());
        if self.issue_evidence.cache.generation != generation || access_lost(snapshot) {
            self.reset_issue_evidence(cx);
            self.issue_evidence.cache.generation = generation;
        }
        let read = &mut self.issue_view.issue_evidence;
        let Some(key) = read_key(snapshot).filter(|_| shown) else {
            *read = Read::default();
            return;
        };
        if read.key.as_ref() != Some(&key) {
            let same_issue = read
                .key
                .as_ref()
                .is_some_and(|last| last.issue == key.issue);
            *read = Read {
                key: Some(key),
                error: read.error.filter(|_| same_issue),
                ..Read::default()
            };
            self.read_issue_evidence(cx);
        }
    }

    fn read_issue_evidence(&mut self, cx: &mut Context<Self>) {
        if self.issue_evidence.cache.endpoint == Endpoint::Unsupported {
            return;
        }
        let read = &mut self.issue_view.issue_evidence;
        let Some(key) = read.key.clone().filter(|_| read.task.is_none()) else {
            return;
        };
        let Some(hub) = self
            .hub
            .clone()
            .filter(|hub| hub.service() == Backend::Subspace)
        else {
            return;
        };
        let snapshot = hub.snapshot();
        let (generation, epoch) = (snapshot.generation(), snapshot.scope_epoch());
        let issue = key.issue.clone();
        let pending =
            cx.background_spawn(async move { hub.call(|client| client.issue_evidence(&issue)) });
        read.task = Some(cx.spawn(async move |this, cx| {
            let result = pending.await;
            _ = this.update(cx, |this, cx| {
                let Some(hub) = &this.hub else { return };
                let current = hub.snapshot();
                if current.generation() == generation
                    && current.scope_epoch() == epoch
                    && !hub.account_changed()
                    && this.issue_view.issue_evidence.key.as_ref() == Some(&key)
                    && read_key(&current).as_ref() == Some(&key)
                {
                    this.finish_issue_evidence(key, result, cx);
                }
            });
        }));
        cx.notify();
    }

    fn finish_issue_evidence(
        &mut self,
        key: ReadKey,
        result: Result<Option<Vec<IssueEvidence>>, Error>,
        cx: &mut Context<Self>,
    ) {
        let previous_error = self.issue_view.issue_evidence.error;
        let error = result.as_ref().err().copied();
        let changed = match result {
            Ok(Some(entries)) => {
                self.issue_evidence.cache.endpoint = Endpoint::Supported;
                self.issue_evidence.cache.store(&key.issue, entries)
            }
            Ok(None) => self.forget_issue_evidence(Endpoint::Unsupported),
            Err(Error::SignInNeeded | Error::Forbidden | Error::DeviceRevoked) => {
                self.forget_issue_evidence(Endpoint::Unknown)
            }
            Err(_) => false,
        };
        let read = &mut self.issue_view.issue_evidence;
        read.task = None;
        read.error = error;
        if changed || previous_error.is_some() || read.error.is_some() {
            self.follow_evidence_viewer(cx);
            cx.notify();
        }
    }

    fn forget_issue_evidence(&mut self, endpoint: Endpoint) -> bool {
        self.issue_evidence.cache.endpoint = endpoint;
        self.issue_evidence.cache.rows.clear();
        self.clear_evidence_previews();
        true
    }

    pub(crate) fn issue_evidence_count(&self) -> Option<usize> {
        self.issue_evidence_rows().map(<[Entry]>::len)
    }

    pub(crate) fn issue_evidence_property(&self) -> Option<String> {
        if self.issue_evidence.cache.endpoint != Endpoint::Supported {
            return None;
        }
        Some(match self.issue_evidence_count() {
            Some(1) => "1 item".into(),
            Some(count) => format!("{count} items"),
            None if self.issue_view.issue_evidence.error.is_some() => "Unavailable".into(),
            None => "Loading…".into(),
        })
    }

    pub(crate) fn has_issue_evidence_section(&self) -> bool {
        self.issue_evidence_count().is_some_and(|count| count > 0)
            || self.issue_view.issue_evidence.error.is_some()
    }

    fn issue_evidence_rows(&self) -> Option<&[Entry]> {
        let key = self.issue_view.issue_evidence.key.as_ref()?;
        self.issue_evidence.cache.rows(&key.issue)
    }

    pub(crate) fn issue_evidence_images(&self, entry: &str) -> Option<&[IssueImage]> {
        self.issue_evidence_rows()?
            .iter()
            .find(|row| row.data.id == entry)
            .map(|row| row.images.as_slice())
    }

    pub(crate) fn issue_evidence_focus_ids(&self) -> impl Iterator<Item = &str> {
        self.issue_evidence_rows()
            .into_iter()
            .flatten()
            .flat_map(|row| &row.images)
            .map(|image| image.media.media_id.as_str())
    }

    pub(crate) fn reset_issue_evidence(&mut self, cx: &mut Context<Self>) {
        self.issue_evidence.cache = Cache::default();
        self.issue_view.issue_evidence = Read::default();
        self.clear_evidence_previews();
        self.follow_evidence_viewer(cx);
    }
}

fn access_lost(snapshot: &HubSnapshot) -> bool {
    matches!(
        snapshot.status(),
        HubStatus::Error(ReadError::SignInNeeded | ReadError::Forbidden) | HubStatus::Stopped
    ) || snapshot.issue().is_some_and(|issue| {
        matches!(
            issue.status(),
            IssueStatus::Error(ReadError::SignInNeeded | ReadError::Forbidden)
        )
    })
}

fn read_key(snapshot: &HubSnapshot) -> Option<ReadKey> {
    if access_lost(snapshot) {
        return None;
    }
    let issue = snapshot.issue()?;
    let detail = issue.detail()?;
    matches!(
        issue.status(),
        IssueStatus::Loaded | IssueStatus::Loading | IssueStatus::Error(ReadError::Network)
    )
    .then(|| ReadKey {
        issue: detail.fields.id.clone(),
        updated_at: issue.updated_at(),
    })
}
