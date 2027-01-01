//! The Space while the hub's stream is opened again and nothing was missed.

use std::sync::{
    Mutex,
    atomic::{AtomicUsize, Ordering},
    mpsc::{Receiver, RecvTimeoutError, Sender, channel},
};
use std::time::{Duration, Instant};

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_api_client::{Client, ListQuery, hub::Hub};
use subspace_framework::client_test_support::Request;
use subspace_framework::dashboard::Dashboard as _;

use super::offline::{Offline, offline_with_headers, settle_board, wait_for};
use super::{click_id, has, render};
use crate::Issues;

/// How often a stream that waits looks whether another has opened.
const TURN: Duration = Duration::from_millis(10);

/// The Inbox alone hears of a notification.
pub(crate) const QUIET: &str = "event: notificationsChanged\ndata: {\"total\":1,\"groups\":[]}\n";

/// No event for this reader, which the API tells it as a position alone.
const NOTHING: &str = "";

/// Streams of one event each. The positions go up, and only a reader that is
/// at the last one goes on from there, as with the API.
struct Streams {
    events: Receiver<&'static str>,
    last: usize,
}

impl Streams {
    fn open(&mut self, request: &Request, event: &str) -> String {
        let mut headers = request.headers.iter();
        let after = headers.find(|(name, _)| name == "last-event-id");
        let resumed = after.is_some_and(|(_, at)| *at == format!("a.{}", self.last));
        let ready = self.last + 1;
        self.last = ready + 1;
        format!(
            "event: ready\ndata: {{\"badges\":true,\"resumed\":{resumed}}}\nid: a.{ready}\n\n\
             {event}id: a.{}\n\n",
            self.last
        )
    }
}

/// A hub that shows a list. Each of its streams ends at once, and the next
/// one waits for the event that the test sends, unless yet another has taken
/// its place.
pub(crate) fn streaming(
    custom: impl Fn(&Request) -> Option<(u16, String)> + Send + Sync + 'static,
) -> (Sender<&'static str>, Offline, Hub) {
    let (sender, events) = channel();
    let (streams, opened) = (Mutex::new(Streams { events, last: 0 }), AtomicUsize::new(0));
    let fixture = offline_with_headers(move |request| {
        if request.path == "/api/v1/notifications/unread-counts" {
            // A read that failed would have the stream read everything.
            let counts = json!({"total":0,"groups":[]}).to_string();
            return Some((200, Vec::new(), counts));
        }
        let Some(path) = request.path.strip_prefix("/api/v1/updates?") else {
            return custom(request).map(|(status, body)| (status, Vec::new(), body));
        };
        if !path.starts_with("project=") {
            return Some((404, Vec::new(), "{}".into()));
        }
        let this = opened.fetch_add(1, Ordering::SeqCst) + 1;
        let mut event = Err(RecvTimeoutError::Timeout);
        while event == Err(RecvTimeoutError::Timeout) && this == opened.load(Ordering::SeqCst) {
            event = streams.lock().unwrap().events.recv_timeout(TURN);
        }
        let stream = event.map(|event| streams.lock().unwrap().open(request, event));
        let headers = vec![("content-type".into(), "text/event-stream".into())];
        Some((200, headers, stream.unwrap_or_default()))
    });
    let client = Client::loopback(&format!("{}/api", fixture.mock.base_url()), None).unwrap();
    let hub = Hub::from_client(client, "Subspace API");
    let list = ListQuery::default().project(Some("SUB"));
    hub.activate(list).unwrap();
    wait_for(|| hub.snapshot().list().is_some());
    (sender, fixture, hub)
}

/// The board on `hub`, with SUB-1 open. The first stream goes on from nowhere
/// and asks for what shows to be read again, but ends before that. So the issue
/// is opened after it, and what was read of it is newer than the position.
pub(crate) fn opened<'a>(
    streams: &Sender<&'static str>,
    fixture: &Offline,
    hub: &Hub,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    let heard = hub.inbox_hints();
    streams.send(NOTHING).unwrap();
    wait_for(|| hub.inbox_hints() > heard);
    let (board, cx) = super::mount(cx);
    cx.executor().allow_parking();
    let address = format!("{}/api", fixture.mock.base_url());
    cx.update(|window, cx| {
        crate::link::install(cx, hub.clone(), Some(address));
        board.update(cx, |board, cx| {
            board.set_project(crate::model::ProjectScope::Project("SUB".into()), cx);
            board.activate(window, cx);
            board.open_detail("SUB-1".into(), cx);
        });
    });
    settle_board(&board, cx, |board| read_at(board).is_some());
    (board, cx)
}

fn read_at(board: &Issues) -> Option<Instant> {
    board.issue_view.snapshot.as_ref()?.updated_at()
}

/// Opens the stream again, with nothing missed, until the open issue is
/// known to be current.
pub(crate) fn renew(
    streams: &Sender<&'static str>,
    board: &Entity<Issues>,
    cx: &mut VisualTestContext,
) {
    let current = |board: &Issues| board.issue_view.snapshot.as_ref()?.current_at();
    let shown = board.read_with(cx, |board, _| (read_at(board), current(board)));
    streams.send(QUIET).unwrap();
    settle_board(board, cx, |board| current(board) > shown.1);
    render(cx);
    assert_eq!(board.read_with(cx, |board, _| read_at(board)), shown.0);
}

#[gpui_kit::test]
fn what_belongs_to_the_open_issue_stays_as_it_was_read(cx: &mut TestAppContext) {
    let (streams, fixture, hub) = streaming(|request| {
        let (path, query) = request.path.split_once('?').unwrap_or((&request.path, ""));
        let document = |id: &str| json!({"id":id,"title":"Sample guide","revision":1});
        let page = match path {
            "/api/v1/issues/1/documents" if query.contains("cursor=second") => {
                json!({"items":[document("document-2")],"nextCursor":null})
            }
            "/api/v1/issues/1/documents" => {
                json!({"items":[document("document-1")],"nextCursor":"second"})
            }
            _ => return None,
        };
        Some((200, page.to_string()))
    });
    let (board, cx) = opened(&streams, &fixture, &hub, cx);
    settle_board(&board, cx, |board| board.issue_view.documents.has_rows());
    render(cx);
    cx.update(|window, cx| click_id(window, "issue-documents-more", cx));
    settle_board(&board, cx, |board| !board.issue_view.documents.has_more());
    let asked = || {
        let requests = fixture.mock.requests();
        let of = |part: &str| requests.iter().filter(|it| it.path.contains(part)).count();
        [of("/documents"), of("/evidence")]
    };
    let before = asked();
    assert!(before.iter().all(|count| *count > 0), "{before:?}");

    renew(&streams, &board, cx);
    assert_eq!(asked(), before);
    for id in ["issue-document:document-1", "issue-document:document-2"] {
        assert!(has(cx, id), "{id}");
    }
    hub.stop();
}
