//! The retained hub answers the `issues` contract, even while its view is
//! hidden. The broker alone carries answers and change announcements.

mod summary;

use std::time::Duration;

use gpui_kit::{App, AppContext as _, Context, Entity, Task};
use subspace_api_client::hub::{Hub, IrcSnapshot, ReferenceCard};
use subspace_api_client::initiatives::Catalog;
use subspace_framework::contracts::issues::{
    Changed, CurrentScope, IssueScope, IssueState, IssueSummary, Refresh, Resolution,
    ResolutionState, Resolve, StateType,
};
use subspace_framework::dashboard::contracts::{self, BoardContracts, Declaration};

pub(crate) const DECLARATIONS: BoardContracts = BoardContracts::new(&[
    Declaration::requests::<subspace_framework::contracts::github::OpenPullRequest>(),
    Declaration::requests::<subspace_framework::contracts::decisions::OpenDecision>(),
    Declaration::requests::<subspace_framework::contracts::documents::OpenDocument>(),
    Declaration::responds::<CurrentScope>(),
    Declaration::responds::<Resolve>(),
    Declaration::responds::<Refresh>(),
    Declaration::publishes::<Changed>(),
]);

/// The board's existing 100 ms hub poll lives here so it also runs hidden.
const POLL: Duration = Duration::from_millis(100);

pub(crate) struct Responder {
    pub(crate) hub: Hub,
    seen: (u64, u64),
    directory: u64,
    _poll: Task<()>,
}

pub(crate) fn attach(hub: Hub, cx: &mut App) -> Entity<Responder> {
    let responder = cx.new(|cx| Responder::new(hub, cx));
    // The broker reports registration and publication failures, including
    // the board and message name, without logging any issue content.
    let _ = contracts::respond(
        crate::ID,
        &responder,
        |this, _: &CurrentScope, _| scope(&this.hub.irc_snapshot()),
        cx,
    );
    let _ = contracts::respond(
        crate::ID,
        &responder,
        |this, request: &Resolve, _| this.resolve(request),
        cx,
    );
    let _ = contracts::respond(
        crate::ID,
        &responder,
        |this, request: &Refresh, _| this.refresh(request),
        cx,
    );
    announce(cx);
    responder
}

pub(crate) fn announce(cx: &mut App) {
    _ = contracts::publish(crate::ID, Changed, cx);
}

impl Responder {
    fn new(hub: Hub, cx: &mut Context<Self>) -> Self {
        Self {
            seen: (hub.reference_version(), hub.hints()),
            directory: hub.directory_changes(),
            hub,
            _poll: cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(POLL).await;
                    if this.update(cx, |this, cx| this.poll(cx)).is_err() {
                        return;
                    }
                }
            }),
        }
    }

    pub(crate) fn poll(&mut self, cx: &mut Context<Self>) {
        // The board restarts the hub for a new account only while it shows,
        // but Channels resolves references through this responder at any
        // time, such as after the silent startup sign-in.
        if self.hub.account_changed() {
            cx.defer(|cx| {
                if crate::link::current(cx).is_some_and(|link| link.hub.account_changed()) {
                    crate::link::stop(cx);
                    crate::link::start(cx);
                }
            });
            return;
        }
        self.hub.reconnect_when_account_ready(cx);
        // A remote decision can clear a channel request without changing any
        // reference card. The stream counter also advances on reconnect.
        let version = (self.hub.reference_version(), self.hub.hints());
        if self.seen != version {
            self.seen = version;
            announce(cx);
        }
        let directory = self.hub.directory_changes();
        if std::mem::replace(&mut self.directory, directory) != directory {
            // A fleet may have another name, or an initiative another fleet.
            Catalog::shared(cx).update(cx, Catalog::refresh_after_edit);
        }
        // The visible view observes this same timer for list/detail updates.
        cx.notify();
    }

    fn resolve(&self, request: &Resolve) -> Vec<Resolution> {
        let (snapshot, profile) = (self.hub.irc_snapshot(), request.profile_id());
        let mut pending = Vec::new();
        let answers = request
            .identifiers()
            .iter()
            .map(|identifier| {
                let state = answer(&snapshot, profile, identifier);
                if matches!(state, ResolutionState::Pending) {
                    pending.push(identifier.as_str());
                }
                Resolution::new(identifier, state)
            })
            .collect();
        self.hub.resolve_references(&pending, profile);
        answers
    }

    /// Reads each identifier again after another Space changed it; the
    /// poll announces `changed` when the reads land.
    fn refresh(&self, request: &Refresh) {
        let identifiers: Vec<_> = request.identifiers().iter().map(String::as_str).collect();
        self.hub
            .refresh_references(&identifiers, request.profile_id());
    }
}

fn scope(snapshot: &IrcSnapshot) -> Option<IssueScope> {
    if snapshot.project_keys().is_empty() {
        return None;
    }
    Some(
        IssueScope::new(
            snapshot.profile_id(),
            snapshot.profile_name(),
            snapshot.api_origin(),
        )
        .with_project_keys(snapshot.project_keys().iter().cloned()),
    )
}

fn answer(snapshot: &IrcSnapshot, profile: &str, identifier: &str) -> ResolutionState {
    if profile != snapshot.profile_id() {
        return ResolutionState::Unavailable;
    }
    if let Some(entry) = snapshot
        .cards()
        .iter()
        .find(|entry| entry.identifier() == identifier)
    {
        return entry.card().map_or(ResolutionState::Unavailable, |card| {
            ResolutionState::Available(summary::from_card(snapshot, card))
        });
    }
    if snapshot.reference_error(identifier).is_some() {
        return ResolutionState::Failed;
    }
    let recognizer = subspace_framework::contracts::issues::recognition::ReferenceRecognizer::new(
        snapshot.project_keys().iter().map(String::as_str),
        [],
    );
    if !recognizer.recognises(identifier) {
        return ResolutionState::Unavailable;
    }
    ResolutionState::Pending
}

fn base_summary(snapshot: &IrcSnapshot, card: &ReferenceCard) -> IssueSummary {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("profile", snapshot.profile_id())
        .finish();
    IssueSummary::new(
        card.identifier(),
        card.title(),
        &format!(
            "{}/v1/issues/{}?{query}",
            snapshot.api_origin().trim_end_matches('/'),
            card.identifier()
        ),
        IssueState::new(
            &card.state().name,
            StateType::parse(&card.state().kind).unwrap_or(StateType::Unstarted),
        ),
    )
    .with_markers(card.kind() == "tracker", card.archived())
    .with_assignee(card.assignee())
    .with_summary(card.summary())
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::Sender;

    use gpui_kit::{AppContext as _, Context, Entity, TestAppContext, VisualTestContext};
    use subspace_api_client::{Client, ListQuery, hub::Hub, initiatives::Catalog};
    use subspace_framework::contracts::issues::{Changed, ResolutionState};
    use subspace_framework::dashboard::{
        Dashboard as _,
        contracts::{self, BoardContracts, Declaration},
    };

    use crate::tests::offline::{
        Offline, board_with_hub, offline, offline_with_headers, settle_board, wait_for,
    };

    fn listed<'a>(
        fixture: &Offline,
        cx: &'a mut TestAppContext,
    ) -> (Entity<crate::Issues>, Hub, &'a mut VisualTestContext) {
        let (board, cx) = board_with_hub(fixture, cx);
        settle_board(&board, cx, |board| board.issue("issue:1").is_some());
        let hub = cx.update(|_, cx| board.read(cx).hub.clone().unwrap());
        (board, hub, cx)
    }

    #[gpui_kit::test]
    fn a_changed_directory_reads_the_fleets_and_initiatives_again(cx: &mut TestAppContext) {
        let fixture = offline();
        let (_board, hub, cx) = listed(&fixture, cx);
        let catalog = cx.update(|_, cx| Catalog::shared(cx));
        let responder = cx.new(|cx| super::Responder::new(hub.clone(), cx));
        let reads = |cx: &mut VisualTestContext| {
            responder.update(cx, |responder, cx| responder.poll(cx));
            catalog.read_with(cx, |catalog, _| catalog.reading())
        };
        cx.run_until_parked();
        assert!(!reads(cx));
        hub.announce_directory_for_test();
        assert!(reads(cx));
        cx.run_until_parked();
        assert!(!reads(cx), "once");
        hub.stop();
    }

    /// A hub that shows a list. Each of its streams ends at once, and the next
    /// one waits for what the test sends.
    fn streaming() -> (Sender<&'static str>, Offline, Hub) {
        let (streams, next) = std::sync::mpsc::channel();
        let next = std::sync::Mutex::new(next);
        let fixture = offline_with_headers(move |request| {
            let path = request.path.strip_prefix("/api/v1/updates?")?;
            if !path.starts_with("project=") {
                return Some((404, Vec::new(), "{}".into()));
            }
            let stream: &str = next.lock().unwrap().recv().unwrap_or_default();
            let headers = vec![("content-type".into(), "text/event-stream".into())];
            Some((200, headers, stream.into()))
        });
        let client = Client::loopback(&format!("{}/api", fixture.mock.base_url()), None).unwrap();
        let hub = Hub::from_client(client, "Subspace API");
        let list = ListQuery::default().project(Some("SUB"));
        hub.activate(list).unwrap();
        wait_for(|| hub.snapshot().list().is_some());
        (streams, fixture, hub)
    }

    #[gpui_kit::test]
    fn other_spaces_hear_of_a_hint_and_not_of_a_stream_that_goes_on(cx: &mut TestAppContext) {
        const LISTENER: BoardContracts =
            BoardContracts::new(&[Declaration::subscribes::<Changed>()]);
        const HINT: &str = concat!(
            "event: ready\ndata: {\"badges\":true,\"resumed\":false}\nid: a.1\n\n",
            "event: issueChanged\ndata: {\"projectKey\":\"SUB\",\"issueId\":\"1\",",
            "\"identifier\":\"SUB-1\",\"version\":2}\nid: a.2\n\n",
        );
        // The Inbox alone hears of a notification.
        const QUIET: &str = concat!(
            "event: ready\ndata: {\"badges\":true,\"resumed\":true}\nid: a.2\n\n",
            "event: notificationsChanged\ndata: {\"total\":1,\"groups\":[]}\nid: a.3\n\n",
        );
        let (streams, _fixture, hub) = streaming();
        let (responder, heard) = cx.update(|cx| {
            let boards = [
                (crate::ID, crate::Issues::contracts()),
                ("listener", LISTENER),
            ];
            contracts::install(boards.into(), cx);
            let heard = cx.new(|_| 0);
            let hear = |heard: &mut i32, _: &Changed, _: &mut Context<i32>| *heard += 1;
            contracts::subscribe("listener", &heard, hear, cx).unwrap();
            (super::attach(hub.clone(), cx), heard)
        });
        let mut told = || {
            responder.update(cx, |responder, cx| responder.poll(cx));
            heard.read_with(cx, |heard, _| *heard)
        };
        let (before, hints) = (told(), hub.hints());
        streams.send(HINT).unwrap();
        wait_for(|| hub.hints() == hints + 2);
        let (after, inbox) = (told(), hub.inbox_hints());
        assert!(after > before);
        streams.send(QUIET).unwrap();
        wait_for(|| hub.inbox_hints() > inbox);
        assert_eq!(told(), after);
        hub.stop();
    }

    #[gpui_kit::test]
    fn channels_navigation_round_trips_a_responder_summary_into_issue_detail(
        cx: &mut TestAppContext,
    ) {
        let fixture = offline();
        let (board, hub, cx) = listed(&fixture, cx);
        hub.resolve_references(&["SUB-1"], "subspace-api");
        wait_for(|| !hub.irc_snapshot().cards().is_empty());
        let snapshot = hub.irc_snapshot();
        let ResolutionState::Available(summary) = super::answer(&snapshot, "subspace-api", "SUB-1")
        else {
            panic!("the responder did not supply the fixture summary");
        };
        let expected = format!(
            "{}/v1/issues/SUB-1?profile=subspace-api",
            snapshot.api_origin()
        );
        assert_eq!(summary.url, expected);
        let scope = super::scope(&snapshot).unwrap();
        // Channels binds both resolved summaries and pending references
        // through this contract before emitting board navigation.
        for source in [
            summary.url,
            format!("{}/v1/issues/SUB-1", snapshot.api_origin()),
        ] {
            let url = scope.navigation_url(&source).unwrap();
            assert_eq!(url, expected);
            assert!(board.update(cx, |board, cx| board.open_link(&url, cx)));
            settle_board(&board, cx, |board| {
                board
                    .issue_view
                    .snapshot
                    .as_ref()
                    .is_some_and(|issue| issue.identifier() == "SUB-1" && issue.detail().is_some())
            });
        }
        hub.stop();
    }
}
