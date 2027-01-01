//! How often twelve open questions are read, against an API for whose stream
//! the test speaks.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};
use subspace_api_client::Client;
use subspace_api_client::decision_updates::{DecisionUpdate, DecisionUpdates};
use subspace_api_client::model::DecisionStatus;
use subspace_client_irc::Event;
use subspace_framework::client_test_support::Mock;
use tokio::sync::mpsc::UnboundedSender;

use super::{Question, listen, questions};
use crate::fixtures::{channel, message};
use crate::hub::Hub;
use crate::tests::initiatives::fleet::{ship, signed};
use crate::tests::inject;

const QUESTIONS: usize = 12;
const LEAD: &str = "/api/v1/decisions/";

fn identifier(number: usize) -> String {
    format!("D-{number:05}-SUB")
}

fn decision(identifier: &str, status: &str, expires: &str) -> Value {
    json!({
        "id": identifier, "identifier": identifier, "title": "Ship it?", "status": status,
        "decidedOn": "2026-11-24", "projectId": "project-1", "projectKey": "SUB",
        "issues": {"items": [], "count": 0}, "tags": [], "madeByType": "agent",
        "recordedByUserId": "u-lark", "revisionNumber": 1, "version": 1,
        "createdAt": "2026-11-24T12:00:00Z", "updatedAt": "2026-11-24T12:00:00Z",
        "decision": "", "context": "", "why": "", "implications": "", "alternatives": "",
        "provenance": {"madeByType": "agent"}, "recorderIrcAccount": "aurora-lark",
        "recordedBy": {"userId": "u-lark", "displayName": "Lark", "available": true,
                       "kind": "agent"},
        "choices": {"options": [{"id": "yes", "label": "Yes"}], "recommendedOptionId": "yes"},
        "chatExpiresAt": expires,
    })
}

struct Session {
    hub: Entity<Hub>,
    mock: Mock,
    /// What the API says of a decision other than that it is open: its status,
    /// or nothing for one that cannot be read now.
    answers: Arc<Mutex<HashMap<String, Option<&'static str>>>>,
    client: Client,
    counted: usize,
}

impl Session {
    /// A conversation with twelve questions, which can be answered for
    /// `seconds`, read once.
    fn open<'a>(
        features: &'static [&'static str],
        seconds: i64,
        cx: &'a mut TestAppContext,
    ) -> (Self, &'a mut VisualTestContext) {
        let (_board, hub, cx) = ship(cx);
        let answers: Arc<Mutex<HashMap<String, Option<&str>>>> = Arc::default();
        let held = answers.clone();
        let expires = (chrono::Utc::now() + chrono::TimeDelta::seconds(seconds)).to_rfc3339();
        let mock = Mock::new(move |request| {
            if let Some(id) = request.path.strip_prefix(LEAD) {
                let answer = held.lock().unwrap().get(id).copied();
                return match answer.unwrap_or(Some("proposed")) {
                    Some(status) => (200, decision(id, status, &expires).to_string()),
                    None => (503, String::new()),
                };
            }
            let reply = match request.path.as_str() {
                "/api/v1/me" => json!({"userId": "me", "kind": "human", "displayName": "Ada",
                    "features": features}),
                _ => json!({"items": [{"identifier": identifier(1)}]}),
            };
            (200, reply.to_string())
        });
        let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
        let client = client.without_live();
        let connected = client.clone();
        hub.update(cx, |hub, cx| {
            hub.decision_support.probe(move || Ok(connected), cx)
        });
        cx.run_until_parked();
        let line = |number: usize| {
            let text = format!("Decision requested: {}", identifier(number));
            let room = channel("#aurora-lark");
            let mut line = signed(message(&room, "aurora-lark", &text, 10));
            line.id = Some(format!("question-{number}"));
            Event::Line(line)
        };
        inject(&hub, (1..=QUESTIONS).map(line).collect(), cx);
        let mut session = Self {
            hub,
            mock,
            answers,
            client,
            counted: 0,
        };
        assert_eq!(session.reads(cx), QUESTIONS);
        // Another window has the focus, which changes nothing here but that
        // no cursor blinks for all that time.
        cx.deactivate_window();
        (session, cx)
    }

    /// The questions read since this was last asked.
    fn reads(&mut self, cx: &mut VisualTestContext) -> usize {
        cx.run_until_parked();
        let requests = self.mock.requests();
        let asked = requests.iter().filter(|it| it.path.starts_with(LEAD));
        let count = asked.count();
        count - std::mem::replace(&mut self.counted, count)
    }

    fn reads_within(&mut self, seconds: u64, cx: &mut VisualTestContext) -> usize {
        // Nothing here waits for less than the clock of a question.
        for step in (0..seconds).step_by(20) {
            let step = (seconds - step).min(20);
            cx.executor().advance_clock(Duration::from_secs(step));
            cx.run_until_parked();
        }
        self.reads(cx)
    }
}

/// The stream that the hub has asked for, as the API would speak on it.
fn stream(session: &Session, cx: &mut VisualTestContext) -> UnboundedSender<DecisionUpdate> {
    let (stream, updates) = DecisionUpdates::fixture();
    session.hub.update(cx, |hub, cx| {
        let changes = &mut hub.decision_questions;
        assert_eq!(changes.projects, ["project-1".to_owned()].into());
        changes.stream = Some((session.client.clone(), listen(Some(updates), cx)));
    });
    stream
}

fn answer(session: &Session, number: usize, status: Option<&'static str>) {
    let mut answers = session.answers.lock().unwrap();
    answers.insert(identifier(number), status);
}

fn accepted(session: &Session, cx: &mut VisualTestContext) -> usize {
    session.hub.read_with(cx, |hub, cx| {
        let accepted = |question: &Entity<Question>| {
            let detail = question.read(cx).detail.as_ref();
            detail.is_some_and(|it| it.status == DecisionStatus::Accepted)
        };
        questions(hub).filter(accepted).count()
    })
}

fn changed(number: usize, action: &str) -> DecisionUpdate {
    let hint = json!({"decisionId": identifier(number), "projectId": "project-1",
        "identifier": identifier(number), "action": action});
    DecisionUpdate::Changed(serde_json::from_value(hint).unwrap())
}

#[gpui_kit::test]
fn ten_minutes_read_the_open_questions_only_as_a_stream_opens(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&["referenceCards"], 3600, cx);
    let stream = stream(&session, cx);
    let mut reads = 0;
    // The API ends each stream within three minutes and the next one opens.
    for open in [
        DecisionUpdate::Opened,
        DecisionUpdate::Resumed,
        DecisionUpdate::Resumed,
        DecisionUpdate::Resumed,
    ] {
        stream.send(open).unwrap();
        reads += session.reads_within(149, cx);
        stream.send(DecisionUpdate::Lost).unwrap();
        reads += session.reads_within(1, cx);
    }
    assert_eq!(reads, 4 * QUESTIONS);
    let requests = session.mock.requests();
    let me = requests.iter().filter(|it| it.path == "/api/v1/me");
    assert_eq!(me.count(), 1, "the questions share who is signed in");
}

#[gpui_kit::test]
fn an_older_api_is_asked_on_the_clock(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&[], 3600, cx);
    session.hub.read_with(cx, |hub, _| {
        assert!(hub.decision_questions.stream.is_none());
    });
    assert_eq!(session.reads_within(120, cx), 6 * QUESTIONS);
}

#[gpui_kit::test]
fn an_announcement_reads_its_own_question(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&["referenceCards"], 3600, cx);
    let stream = stream(&session, cx);
    stream.send(DecisionUpdate::Opened).unwrap();
    assert_eq!(session.reads(cx), QUESTIONS);

    answer(&session, 3, Some("accepted"));
    stream.send(changed(3, "decision.statusChanged")).unwrap();
    stream.send(changed(4, "comment.created")).unwrap();
    stream.send(changed(99, "decision.logged")).unwrap();
    assert_eq!(session.reads(cx), 1);
    assert_eq!(accepted(&session, cx), 1);
    // What the person may see is asked again for what still waits.
    stream.send(DecisionUpdate::AccessChanged).unwrap();
    assert_eq!(session.reads(cx), QUESTIONS - 1);

    // A read that failed is tried again, though the stream is open.
    answer(&session, 5, None);
    stream.send(changed(5, "decision.updated")).unwrap();
    assert_eq!(session.reads_within(40, cx), 3);
    answer(&session, 5, Some("proposed"));
    assert_eq!(session.reads_within(60, cx), 1);

    // Nothing is followed once nothing waits.
    for number in 1..=QUESTIONS {
        answer(&session, number, Some("accepted"));
        stream
            .send(changed(number, "decision.statusChanged"))
            .unwrap();
    }
    assert_eq!(session.reads(cx), QUESTIONS);
    assert_eq!(accepted(&session, cx), QUESTIONS);
    session.hub.read_with(cx, |hub, _| {
        assert!(hub.decision_questions.stream.is_none());
    });
    assert!(stream.is_closed());
}

#[gpui_kit::test]
fn the_clock_runs_while_the_stream_is_down_or_refused(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&["referenceCards"], 3600, cx);
    let stream = stream(&session, cx);
    stream.send(DecisionUpdate::Opened).unwrap();
    assert_eq!(session.reads_within(60, cx), QUESTIONS);
    stream.send(DecisionUpdate::Lost).unwrap();
    assert_eq!(session.reads_within(40, cx), 2 * QUESTIONS);
    stream.send(DecisionUpdate::Resumed).unwrap();
    assert_eq!(session.reads_within(60, cx), QUESTIONS);
    drop(stream);
    assert_eq!(session.reads_within(40, cx), 2 * QUESTIONS);
}

#[gpui_kit::test]
fn a_question_is_read_as_its_time_runs_out_and_when_the_person_is_back(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&["referenceCards"], 90, cx);
    let stream = stream(&session, cx);
    stream.send(DecisionUpdate::Opened).unwrap();
    assert_eq!(session.reads_within(60, cx), QUESTIONS);
    assert_eq!(session.reads_within(40, cx), QUESTIONS);

    let mut come_back = |cx: &mut VisualTestContext| {
        cx.update(|window, _| window.activate_window());
        let reads = session.reads(cx);
        cx.deactivate_window();
        reads
    };
    assert_eq!(come_back(cx), 0, "it was read a moment ago");
    cx.executor().advance_clock(Duration::from_secs(20));
    assert_eq!(come_back(cx), QUESTIONS);
    assert_eq!(come_back(cx), 0);
}
