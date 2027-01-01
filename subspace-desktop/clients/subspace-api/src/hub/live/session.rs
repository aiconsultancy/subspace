//! One subscription catches up on ready and coalesces subsequent issue hints.
use super::{
    LiveStatus, SLICE, hints,
    pace::{Due, ISSUE_SPACING, LIST_SPACING, STABLE},
    set_status,
};
use crate::{
    Client,
    hub::{ScopeGeneration, Shared, lock},
    live::{self, DecisionChanged, EventStream, IssueChanged, LiveError, Position, Record},
};
use std::{collections::BTreeSet, sync::Weak, time::Instant};
use tokio::time::{Interval, MissedTickBehavior, interval};

/// How many update-stream hints have arrived in this scope.
#[derive(Clone, Copy, Default)]
pub(in crate::hub) struct Hints {
    pub(in crate::hub) all: u64,
    /// Those of a stream that follows projects.
    pub(in crate::hub) followed: u64,
    /// Those that the projects, initiatives or fleets changed.
    pub(in crate::hub) directory: u64,
}

/// What one stream leaves to the next of the same account and access: where it
/// ended, and the reads that its last hints asked for.
pub(super) struct Session {
    pub(super) generation: ScopeGeneration,
    position: Position,
    /// Whether the stream follows projects, or the person alone.
    follows: bool,
    /// Whether it says itself when the person's notifications changed.
    badges: bool,
    issue: Due,
    list: Due,
    live_since: Option<Instant>,
    /// The id of this stream's `ready` while its catch-up is not taken.
    #[cfg(test)]
    ready_owed: Option<u64>,
}

impl Session {
    pub(super) fn new(generation: ScopeGeneration) -> Self {
        Self {
            generation,
            position: Position::default(),
            follows: false,
            badges: false,
            issue: Due::new(ISSUE_SPACING),
            list: Due::new(LIST_SPACING),
            live_since: None,
            #[cfg(test)]
            ready_owed: None,
        }
    }

    /// Whether the stream reached `ready`.
    pub(super) fn went_live(&self) -> bool {
        self.live_since.is_some()
    }

    pub(super) fn stable(&self) -> bool {
        self.live_since
            .is_some_and(|since| since.elapsed() >= STABLE)
    }

    pub(super) async fn run(
        &mut self,
        weak: &Weak<Shared>,
        http: &crate::live::Http,
        client: &Client,
        projects: &BTreeSet<String>,
    ) -> Result<(), LiveError> {
        self.follows = !projects.is_empty();
        self.live_since = None;
        let badges = client.service() == crate::Backend::Subspace;
        let after = self.position.after(projects);
        let mut stream = live::connect(http, client, projects, badges, after).await?;
        self.badges = stream.ready().await?;
        let Some(shared) = weak.upgrade() else {
            return Ok(());
        };
        let all = self.note_ready(&shared, projects, &stream);
        drop(shared);
        if !set_status(weak, LiveStatus::Live, Some(self.generation)) {
            return Ok(());
        }
        if all {
            super::catalogue::request(weak, self.generation, super::catalogue::Reason::Opened);
        }
        self.forward(weak, &mut stream).await
    }

    async fn forward(
        &mut self,
        weak: &Weak<Shared>,
        stream: &mut EventStream,
    ) -> Result<(), LiveError> {
        let mut tick = interval(SLICE);
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            let record = receive_or_tick(&mut tick, stream).await?;
            let Some(shared) = weak.upgrade() else {
                return Ok(());
            };
            let Some(record) = record else {
                self.apply(&shared);
                continue;
            };
            if let Record::DecisionChanged(hint) = &record {
                self.decision(&shared, hint);
            }
            match record {
                Record::AccessChanged => access_changed(&shared, self.generation),
                Record::DirectoryChanged => directory_changed(weak, &shared, self.generation),
                Record::Changed(event) => self.hint(&shared, &event),
                Record::DecisionChanged(_) | Record::DocumentChanged(_)
                    if self.follows || !self.badges =>
                {
                    self.count_hint(&shared, self.follows);
                }
                Record::NotificationsChanged => self.count_hint(&shared, false),
                _ => {}
            }
            self.position.advance(stream);
        }
    }

    /// Returns whether everything is read again. Otherwise the API has said
    /// that what shows is as it was.
    fn note_ready(
        &mut self,
        shared: &Shared,
        projects: &BTreeSet<String>,
        stream: &EventStream,
    ) -> bool {
        let state = &mut *lock(&shared.state);
        #[cfg(test)]
        {
            state.live_reads.latest_ready += 1;
            self.ready_owed = Some(state.live_reads.latest_ready);
        }
        state.live_reads.follows = self.follows;
        let now = Instant::now();
        self.live_since = Some(now);
        if !state.current(self.generation) {
            return false;
        }
        let covers = hints::covers(state, projects);
        if !self.position.open(projects, stream, covers) {
            hints::reread_detail(shared, state);
            confirm(shared, state, now);
            return false;
        }
        self.issue.note(state.issue_key(), now);
        self.list.note(state.list_key(), now);
        // Changes made while the stream was away arrive as no hint, so a
        // reader of the hints, such as the notification inbox, reads again.
        count(state, self.follows);
        // So are the initiatives and fleets, as a read of them may have failed.
        if self.badges {
            state.snapshot.hints.directory += 1;
        }
        true
    }

    /// Notifications changed, or a decision or a document did, which can bring
    /// some: readers of the counts read again.
    fn count_hint(&self, shared: &Shared, followed: bool) {
        let mut state = lock(&shared.state);
        if state.current(self.generation) {
            count(&mut state, followed);
        }
    }

    fn hint(&mut self, shared: &Shared, event: &IssueChanged) {
        let mut state = lock(&shared.state);
        if !state.current(self.generation) {
            return;
        }
        count(&mut state, self.follows);
        let (issue, list) = hints::affects(&state, event);
        let now = Instant::now();
        if issue {
            self.issue.note(state.issue_key(), now);
        }
        if list {
            self.list.note(state.list_key(), now);
        }
    }

    fn decision(&self, shared: &Shared, hint: &DecisionChanged) {
        let mut state = lock(&shared.state);
        if state.current(self.generation) && !hint.touches_comments() {
            crate::hub::decisions::changed(shared, &mut state, &hint.decision_id);
        }
    }

    fn apply(&mut self, shared: &Shared) {
        let now = Instant::now();
        let mut state = lock(&shared.state);
        if !state.current(self.generation) {
            return;
        }
        #[cfg(test)]
        if state.live_reads.hints_held {
            return;
        }
        if self.issue.take(state.issue_key(), now) {
            hints::update_issue(shared, &mut state);
        }
        if self.list.take(state.list_key(), now) {
            hints::reread_list(shared, &mut state);
        }
        #[cfg(test)]
        if !self.issue.waiting()
            && !self.list.waiting()
            && let Some(ready) = self.ready_owed.take()
        {
            state.live_reads.caught_up_ready = ready;
        }
    }
}

/// The API has said that the list is as it was read. It says nothing of other
/// projects, where the person may have issues too.
fn confirm(shared: &Shared, state: &mut crate::hub::State, now: Instant) {
    state.snapshot.updated_at = state.snapshot.updated_at.map(|_| now);
    if state.snapshot.selected_project.is_some() {
        super::enqueue(shared, state, crate::hub::worker::Task::MyCount);
    }
    state.changed();
}

/// One more hint in this scope. A change of the person's notifications is no
/// change of a record that others `followed` here.
fn count(state: &mut crate::hub::State, followed: bool) {
    let hints = &mut state.snapshot.hints;
    hints.all = hints.all.wrapping_add(1);
    if followed {
        hints.followed = hints.followed.wrapping_add(1);
    }
}

fn directory_changed(weak: &Weak<Shared>, shared: &Shared, generation: ScopeGeneration) {
    lock(&shared.state).snapshot.hints.directory += 1;
    super::catalogue::request(weak, generation, super::catalogue::Reason::Opened);
}

fn access_changed(shared: &Shared, generation: ScopeGeneration) {
    let mut state = lock(&shared.state);
    if state.current(generation) {
        shared.reload_project_access(&mut state);
        drop(state);
        crate::search_cache::project_access_changed();
    }
}

async fn receive_or_tick(
    tick: &mut Interval,
    stream: &mut EventStream,
) -> Result<Option<Record>, LiveError> {
    tokio::select! {
        biased;
        _ = tick.tick() => Ok(None),
        record = stream.next() => record.map(Some),
    }
}
