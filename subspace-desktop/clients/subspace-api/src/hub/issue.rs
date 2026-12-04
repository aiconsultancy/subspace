use super::{
    Hub, HubError, IssueSnapshot, IssueStatus, ReadPriority, Shared, State, lock, worker::Task,
};
use crate::{IssueQuery, PageRequest};

impl Hub {
    pub fn open_issue(&self, identifier: &str, profile_id: &str) -> Result<(), HubError> {
        crate::transport::validate_segments(std::iter::once(identifier))?;
        let mut state = lock(&self.0.state);
        state.running()?;
        state.issue_revision = state.issue_revision.wrapping_add(1);
        let status = if profile_id == crate::PROFILE_ID {
            IssueStatus::Loading
        } else {
            IssueStatus::Unavailable
        };
        state.snapshot.issue = Some(IssueSnapshot::new(identifier, profile_id, status));
        // The issue it replaces keeps its uploads aside; this one shows its
        // own, kept from when it last closed.
        self.0.follow_uploads(&mut state);
        state.changed();
        if profile_id == crate::PROFILE_ID && state.snapshot.me.is_some() {
            self.0.enqueue(
                &mut state,
                Task::Issue(identifier.into()),
                ReadPriority::Visible,
            );
        }
        Ok(())
    }
    /// An explicit refresh: everything shown is read again, including the
    /// decision list from its first page.
    pub fn reload_issue(&self) -> Result<(), HubError> {
        let mut state = lock(&self.0.state);
        state.running()?;
        self.0.client.resume_nett();
        self.0.refresh_open_issue(&mut state);
        Ok(())
    }
    /// Closes the open issue. Its standalone uploads still in progress or
    /// awaiting a check are kept for a while, and shown again when it
    /// reopens, so a transfer whose bytes may be stored can still be checked
    /// or cancelled. Those that failed with nothing to check are let go and
    /// their reservations cancelled.
    pub fn close_issue(&self) {
        let mut state = lock(&self.0.state);
        state.issue_revision = state.issue_revision.wrapping_add(1);
        state.snapshot.issue = None;
        self.0.follow_uploads(&mut state);
        state.changed();
    }
    pub fn load_more_subissues(&self) -> Result<(), HubError> {
        let mut state = lock(&self.0.state);
        state.running()?;
        let Some(issue) = state.snapshot.issue.as_mut() else {
            return Ok(());
        };
        if issue.children_loading {
            return Ok(());
        }
        let Some(detail) = issue.detail.as_ref() else {
            return Ok(());
        };
        let Some(cursor) = detail
            .children
            .as_ref()
            .and_then(|page| page.next_cursor.clone())
        else {
            return Ok(());
        };
        let mut query = IssueQuery::new("");
        // Detail children cursors are scoped to the UUID, even when opened by key.
        query.parent = Some(detail.fields.id.clone());
        query.order = Some("manual".into());
        query.page.cursor = Some(cursor);
        issue.children_loading = true;
        issue.children_failed = false;
        let epoch = issue.epochs.children;
        state.changed();
        self.0.enqueue(
            &mut state,
            Task::Children(query, epoch),
            ReadPriority::LaterPage,
        );
        Ok(())
    }
    pub fn load_more_relations(&self) -> Result<(), HubError> {
        let mut state = lock(&self.0.state);
        state.running()?;
        let Some(issue) = state.snapshot.issue.as_ref() else {
            return Ok(());
        };
        let Some(detail) = issue.detail.as_ref() else {
            return Ok(());
        };
        let cursor = detail
            .relations
            .as_ref()
            .and_then(|page| page.next_cursor.clone());
        if issue.relations_first_page_failed() {
            queue_first_relations(&self.0, &mut state);
            return Ok(());
        }
        let Some(cursor) = cursor else {
            return Ok(());
        };
        queue_relations(&self.0, &mut state, Some(cursor));
        Ok(())
    }
}

pub(super) fn initial_relations_page() -> PageRequest {
    PageRequest {
        limit: 20,
        cursor: None,
    }
}

/// Keep the current relation page visible while a server that omits it is read again.
pub(super) fn retain_legacy_relations(
    shared: &Shared,
    issue: &mut IssueSnapshot,
    detail: &mut crate::model::IssueDetail,
) -> bool {
    if shared.client.service() != crate::Backend::Subspace || detail.relations.is_some() {
        return false;
    }
    if let Some(previous) = issue
        .detail
        .as_mut()
        .filter(|previous| previous.fields.id == detail.fields.id)
    {
        detail.relations = previous.relations.take();
    }
    true
}

pub(super) fn queue_first_relations(shared: &Shared, state: &mut State) {
    queue_relations(shared, state, None);
}

fn queue_relations(shared: &Shared, state: &mut State, cursor: Option<String>) {
    let Some(issue) = state.snapshot.issue.as_mut() else {
        return;
    };
    if issue.relations_loading {
        return;
    }
    let priority = if cursor.is_none() {
        ReadPriority::Visible
    } else {
        ReadPriority::LaterPage
    };
    let page = if cursor.is_none() {
        initial_relations_page()
    } else {
        PageRequest {
            cursor,
            ..PageRequest::default()
        }
    };
    let task = Task::Relations(issue.identifier.clone(), page, issue.epochs.relations);
    issue.relations_loading = true;
    issue.relations_failure = None;
    state.changed();
    shared.enqueue(state, task, priority);
}

impl Shared {
    fn refresh_open_issue(&self, state: &mut State) {
        if let Some(issue) = state.snapshot.issue.as_mut() {
            issue.decisions.restart();
        }
        self.reload_open_issue(state);
    }

    pub(super) fn reload_open_issue(&self, state: &mut State) {
        let Some(issue) = state
            .snapshot
            .issue
            .as_mut()
            .filter(|issue| issue.profile_id == crate::PROFILE_ID)
        else {
            return;
        };
        // A refresh retires workers, but keeps this issue's loaded content
        // and decision read intents until we learn whether it is still available.
        issue.status = IssueStatus::Loading;
        issue.milestone_loading = false;
        issue.children_loading = false;
        issue.children_failed = false;
        issue.relations_loading = false;
        issue.relations_failure = None;
        issue.pull_requests.loading = false;
        issue.pull_requests.error = None;
        issue.todos.loading = false;
        issue.decisions.pause();
        issue.timeline.loading = false;
        issue.images = Default::default();
        // Uploads in progress stay in the upload store through a refresh:
        // their transfers may already hold stored bytes.
        issue.files.clear();
        let identifier = issue.identifier.clone();
        state.issue_revision = state.issue_revision.wrapping_add(1);
        state.changed();
        if state.snapshot.me.is_some() {
            self.enqueue(state, Task::Issue(identifier), ReadPriority::Visible);
        }
    }
}
