//! Evidence belongs to the selected issue. Its cached rows outlive a refresh
//! and recent issue visits, within one account and access scope.
#[cfg(test)]
mod tests;
mod view;
pub(crate) use view::section;

use std::{
    collections::{HashMap, VecDeque},
    time::Instant,
};

use gpui_kit::{AppContext as _, Context, FocusHandle, SharedString, Task};
use subspace_api_client::{
    Backend, Error,
    hub::{HubSnapshot, HubStatus, IssueSnapshot, IssueStatus, ReadError, ScopeGeneration},
    issue_evidence::IssueEvidence,
    markdown::{Options, prepare_markdown},
    media::IssueImage,
};

use crate::Issues;

const RECENT_ISSUES: usize = 2;

#[derive(Clone, PartialEq, Eq)]
struct ReadKey {
    issue: String,
    identifier: String,
    revision: u64,
    updated_at: Option<Instant>,
}

#[derive(Default)]
pub(crate) struct Read {
    key: Option<ReadKey>,
    notice: EvidenceNotice,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum EvidenceNotice {
    #[default]
    None,
    Missing,
    Failed,
}

struct EvidenceRequest {
    key: ReadKey,
    generation: ScopeGeneration,
    epoch: u64,
}

/// The scoped cache and outstanding work, retained across issue visits.
pub(crate) struct EvidenceState {
    cache: Cache,
    tasks: HashMap<String, Task<()>>,
    pub(crate) focus: FocusHandle,
}

impl EvidenceState {
    pub(crate) fn new<T>(cx: &mut Context<T>) -> Self {
        Self {
            cache: Cache::default(),
            tasks: HashMap::new(),
            focus: cx.focus_handle(),
        }
    }
}

#[derive(Default)]
struct Cache {
    rows: VecDeque<CachedEvidence>,
    generation: Option<ScopeGeneration>,
    endpoint: Endpoint,
}

struct CachedEvidence {
    issue: String,
    identifier: String,
    entries: Vec<Entry>,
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
            .find(|row| row.issue == issue)
            .map(|row| row.entries.as_slice())
    }

    fn remove(&mut self, reference: &str) -> Option<CachedEvidence> {
        let index = self.rows.iter().position(|row| {
            row.issue.eq_ignore_ascii_case(reference)
                || row.identifier.eq_ignore_ascii_case(reference)
        })?;
        self.rows.remove(index)
    }

    fn store(&mut self, key: &ReadKey, data: Vec<IssueEvidence>) -> bool {
        if let Some(mut previous) = self.remove(&key.issue)
            && previous.entries.iter().map(|row| &row.data).eq(data.iter())
        {
            previous.identifier.clone_from(&key.identifier);
            self.rows.push_front(previous);
            return false;
        }
        self.rows.push_front(CachedEvidence {
            issue: key.issue.clone(),
            identifier: key.identifier.clone(),
            entries: data.into_iter().map(Entry::new).collect(),
        });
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
        if let Some(issue) = snapshot.issue().filter(|_| shown)
            && *issue.status() == IssueStatus::Unavailable
        {
            self.remove_issue_evidence(issue.identifier(), cx);
        }
        let read = &mut self.issue_view.issue_evidence;
        let key = read_key(snapshot).filter(|_| shown);
        if read.key == key {
            return;
        }
        if read
            .key
            .as_ref()
            .zip(key.as_ref())
            .is_none_or(|(last, next)| last.issue != next.issue)
        {
            read.notice = EvidenceNotice::None;
        }
        read.key = key;
        self.read_issue_evidence(cx);
    }

    fn read_issue_evidence(&mut self, cx: &mut Context<Self>) {
        if self.issue_evidence.cache.endpoint == Endpoint::Unsupported || self.evidence_pending() {
            return;
        }
        let Some(key) = self.issue_view.issue_evidence.key.clone() else {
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
        if !snapshot.issue().is_some_and(can_read_evidence)
            || read_key(&snapshot).as_ref() != Some(&key)
        {
            return;
        }
        let request = EvidenceRequest {
            key,
            generation: snapshot.generation(),
            epoch: snapshot.scope_epoch(),
        };
        let id = request.key.issue.clone();
        let issue = id.clone();
        let pending =
            cx.background_spawn(async move { hub.call(|client| client.issue_evidence(&issue)) });
        let task = cx.spawn(async move |this, cx| {
            let result = pending.await;
            _ = this.update(cx, |this, cx| {
                this.finish_issue_evidence(request, result, cx)
            });
        });
        self.issue_evidence.tasks.insert(id, task);
        cx.notify();
    }

    fn evidence_pending(&self) -> bool {
        self.issue_view
            .issue_evidence
            .key
            .as_ref()
            .is_some_and(|key| self.issue_evidence.tasks.contains_key(&key.issue))
    }

    fn current_evidence_key(&self, request: &EvidenceRequest) -> Option<ReadKey> {
        let hub = self.hub.as_ref()?;
        let current = hub.snapshot();
        let shown = self.issue_view.issue_evidence.key.as_ref()?;
        if current.generation() != request.generation
            || current.scope_epoch() != request.epoch
            || hub.account_changed()
            || shown.issue != request.key.issue
        {
            return None;
        }
        read_key(&current).filter(|key| key.issue == request.key.issue)
    }

    fn finish_issue_evidence(
        &mut self,
        request: EvidenceRequest,
        result: Result<Option<Vec<IssueEvidence>>, Error>,
        cx: &mut Context<Self>,
    ) {
        self.issue_evidence.tasks.remove(&request.key.issue);
        let Some(current) = self.current_evidence_key(&request) else {
            return;
        };
        if current.revision == request.key.revision {
            self.apply_evidence_result(&request.key, result, cx);
        }
        // The hub may already have published a newer timestamp or revision
        // before the board sees it. In that case the next poll starts the read.
        if current != request.key && self.issue_view.issue_evidence.key.as_ref() == Some(&current) {
            self.read_issue_evidence(cx);
        }
    }

    fn apply_evidence_result(
        &mut self,
        key: &ReadKey,
        result: Result<Option<Vec<IssueEvidence>>, Error>,
        cx: &mut Context<Self>,
    ) {
        let supported = self.issue_evidence.cache.endpoint == Endpoint::Supported;
        let (notice, changed) = match result {
            Ok(Some(entries)) => {
                self.issue_evidence.cache.endpoint = Endpoint::Supported;
                (
                    EvidenceNotice::None,
                    self.issue_evidence.cache.store(key, entries),
                )
            }
            Err(Error::UnexpectedStatus(404)) if !supported => {
                self.issue_evidence.cache.endpoint = Endpoint::Unsupported;
                (EvidenceNotice::None, false)
            }
            Err(Error::NotFound | Error::UnexpectedStatus(404)) => (
                EvidenceNotice::Missing,
                self.issue_evidence.cache.remove(&key.issue).is_some(),
            ),
            Ok(None) => {
                self.issue_evidence.cache.endpoint = Endpoint::Unsupported;
                self.issue_evidence.cache.rows.clear();
                (EvidenceNotice::None, true)
            }
            Err(Error::SignInNeeded | Error::Forbidden | Error::DeviceRevoked) => {
                self.issue_evidence.cache.endpoint = Endpoint::Unknown;
                self.issue_evidence.cache.rows.clear();
                self.issue_evidence.tasks.clear();
                (EvidenceNotice::None, true)
            }
            Err(_) if supported => (EvidenceNotice::Failed, false),
            Err(_) => (EvidenceNotice::None, false),
        };
        let previous = std::mem::replace(&mut self.issue_view.issue_evidence.notice, notice);
        if changed {
            self.update_evidence_previews(cx);
        }
        if changed || previous != notice || notice == EvidenceNotice::Failed {
            cx.notify();
        }
    }

    fn remove_issue_evidence(&mut self, reference: &str, cx: &mut Context<Self>) {
        if self.issue_evidence.cache.remove(reference).is_some() {
            self.update_evidence_previews(cx);
        }
    }

    fn update_evidence_previews(&mut self, cx: &mut Context<Self>) {
        let media = self
            .issue_evidence
            .cache
            .rows
            .iter()
            .flat_map(|row| &row.entries)
            .flat_map(|entry| &entry.images)
            .map(|image| &image.media);
        self.media.retain_evidence_previews(media);
        self.follow_evidence_viewer(cx);
    }

    pub(crate) fn issue_evidence_count(&self) -> Option<usize> {
        self.issue_evidence_rows().map(<[Entry]>::len)
    }

    pub(crate) fn issue_evidence_property(&self) -> Option<String> {
        let notice = self.issue_view.issue_evidence.notice;
        if self.issue_evidence.cache.endpoint != Endpoint::Supported
            || notice == EvidenceNotice::Missing
        {
            return None;
        }
        Some(match self.issue_evidence_count() {
            Some(1) => "1 item".into(),
            Some(count) => format!("{count} items"),
            None if notice == EvidenceNotice::Failed => "Unavailable".into(),
            None => "Loading…".into(),
        })
    }

    pub(crate) fn has_issue_evidence_section(&self) -> bool {
        self.issue_evidence_count().is_some_and(|count| count > 0)
            || self.issue_view.issue_evidence.notice == EvidenceNotice::Failed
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
        self.issue_evidence.tasks.clear();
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
    if !can_read_evidence(issue) && *issue.status() != IssueStatus::Error(ReadError::Network) {
        return None;
    }
    Some(ReadKey {
        issue: detail.fields.id.clone(),
        identifier: detail.fields.identifier.clone(),
        revision: snapshot.issue_revision(),
        updated_at: issue.updated_at(),
    })
}

fn can_read_evidence(issue: &IssueSnapshot) -> bool {
    matches!(issue.status(), IssueStatus::Loaded | IssueStatus::Loading)
}
