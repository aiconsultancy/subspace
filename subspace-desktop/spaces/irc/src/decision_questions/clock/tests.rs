//! What twelve open questions in two conversations ask an API for.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};
use subspace_api_client::Client;
use subspace_api_client::model::DecisionStatus;
use subspace_client_irc::Event;
use subspace_framework::client_test_support::{Mock, Request};

use super::Question;
use crate::Irc;
use crate::fixtures::{channel, message};
use crate::hub::Hub;
use crate::tests::initiatives::fleet::{ship, signed};
use crate::tests::inject;

const QUESTIONS: usize = 12;
const LEAD: &str = "/api/v1/decisions/";

fn identifier(number: usize) -> String {
    format!("D-{number:05}-SUB")
}

/// What the API holds of a decision: its status and version, or the status of
/// a failed reply.
type Held = Result<(&'static str, u32), u16>;
type Decisions = Arc<Mutex<HashMap<String, Held>>>;

fn decision(identifier: &str, (status, version): (&str, u32)) -> Value {
    let expires = chrono::Utc::now() + chrono::TimeDelta::hours(1);
    json!({
        "id": identifier, "identifier": identifier, "title": "Ship it?", "status": status,
        "decidedOn": "2026-11-24", "projectId": "project-1", "projectKey": "SUB",
        "issues": {"items": [], "count": 0}, "tags": [], "madeByType": "agent",
        "recordedByUserId": "u-lark", "revisionNumber": version, "version": version,
        "createdAt": "2026-11-24T12:00:00Z", "updatedAt": "2026-11-24T12:00:00Z",
        "decision": "", "context": "", "why": "", "implications": "", "alternatives": "",
        "provenance": {"madeByType": "agent"}, "recorderIrcAccount": "aurora-lark",
        "recordedBy": {"userId": "u-lark", "displayName": "Lark", "available": true,
                       "kind": "agent"},
        "choices": {"options": [{"id": "yes", "label": "Yes"}], "recommendedOptionId": "yes"},
        "chatExpiresAt": expires.to_rfc3339(),
    })
}

fn cards(request: &Request, held: impl Fn(&str) -> Held, versions: bool) -> (u16, String) {
    let asked: Value = serde_json::from_str(&request.body).unwrap();
    let card = |reference: &Value| {
        let decision = held(reference.as_str().unwrap()).ok().map(|held| {
            let mut card = json!({"identifier": reference, "title": "Ship it?", "status": held.0});
            if versions {
                card["version"] = held.1.into();
            }
            card
        });
        json!({"kind": "decision", "reference": reference, "decision": decision})
    };
    let items = asked["references"].as_array().unwrap().iter().map(card);
    let items: Vec<_> = items.collect();
    (200, json!({ "items": items }).to_string())
}

/// Two conversations with twelve questions, each read once.
struct Session {
    board: Entity<Irc>,
    hub: Entity<Hub>,
    mock: Mock,
    decisions: Decisions,
    counted: [usize; 2],
}

impl Session {
    fn open<'a>(
        features: &'static [&'static str],
        versions: bool,
        cx: &'a mut TestAppContext,
    ) -> (Self, &'a mut VisualTestContext) {
        let (board, hub, cx) = ship(cx);
        let decisions = Decisions::default();
        let known = decisions.clone();
        let held = move |id: &str| {
            *known
                .lock()
                .unwrap()
                .get(id)
                .unwrap_or(&Ok(("proposed", 1)))
        };
        let mock = Mock::new(move |request| match request.path.as_str() {
            "/api/v1/me" => {
                let me = json!({"userId": "me", "kind": "human", "displayName": "Ada",
                    "features": features});
                (200, me.to_string())
            }
            "/api/v1/resolve" => match held("resolve") {
                Ok(_) => cards(request, &held, versions),
                Err(status) => (status, String::new()),
            },
            path => match path
                .strip_prefix(LEAD)
                .map(|id| (id, held("in full").and(held(id))))
            {
                Some((id, Ok(held))) => (200, decision(id, held).to_string()),
                Some((_, Err(status))) => (status, String::new()),
                None => (
                    200,
                    json!({"items": [{"identifier": identifier(1)}]}).to_string(),
                ),
            },
        });
        let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
        hub.update(cx, |hub, cx| {
            hub.decision_support.probe(move || Ok(client), cx)
        });
        cx.run_until_parked();
        let starbase = channel("#aurora-starbase");
        let joined = Event::Joined {
            buffer: starbase.clone(),
        };
        inject(&hub, vec![joined], cx);
        board.update(cx, |board, cx| crate::view::reveal(board, &starbase, cx));
        let mut session = Self {
            board,
            hub,
            mock,
            decisions,
            counted: [0; 2],
        };
        ask(&session.hub, 1..=QUESTIONS, cx);
        assert_eq!(session.turns(0, cx), [0, QUESTIONS]);
        // Another window has the focus, so that no cursor blinks meanwhile.
        cx.deactivate_window();
        (session, cx)
    }

    /// The calls for cards and the decisions read in the next `turns` of the
    /// clock.
    fn turns(&mut self, turns: u64, cx: &mut VisualTestContext) -> [usize; 2] {
        for _ in 0..turns {
            cx.executor().advance_clock(Duration::from_secs(20));
            cx.run_until_parked();
        }
        cx.run_until_parked();
        let counts = ["/api/v1/resolve", LEAD].map(|lead| {
            let requests = self.mock.requests();
            requests
                .iter()
                .filter(|it| it.path.starts_with(lead))
                .count()
        });
        let before = std::mem::replace(&mut self.counted, counts);
        [counts[0] - before[0], counts[1] - before[1]]
    }
}

/// The captain asks `numbers`, in one conversation and the other in turn.
fn ask(hub: &Entity<Hub>, numbers: impl IntoIterator<Item = usize>, cx: &mut VisualTestContext) {
    let line = |number: usize| {
        let room = channel(["#aurora-lark", "#aurora-starbase"][number % 2]);
        let text = format!("Decision requested: {}", identifier(number));
        let mut line = signed(message(&room, "aurora-lark", &text, 10));
        line.id = Some(format!("question-{number}"));
        Event::Line(line)
    };
    inject(hub, numbers.into_iter().map(line).collect(), cx);
}

fn hold(session: &Session, key: &str, held: Held) {
    let mut decisions = session.decisions.lock().unwrap();
    decisions.insert(key.to_owned(), held);
}

/// How many cards show an accepted decision, and how many an open one.
fn shown(session: &Session, cx: &mut VisualTestContext) -> [usize; 2] {
    session.board.read_with(cx, |board, cx| {
        let conversations = board.dock.open.values().map(|it| it.entity.read(cx));
        let questions = conversations.flat_map(|it| it.decision_questions.0.values());
        let status = |it: &Entity<Question>| it.read(cx).detail.as_ref().map(|it| it.status);
        let statuses: Vec<_> = questions.filter_map(status).collect();
        [DecisionStatus::Accepted, DecisionStatus::Proposed]
            .map(|wanted| statuses.iter().filter(|it| **it == wanted).count())
    })
}

#[gpui_kit::test]
fn ten_minutes_take_one_small_call_for_each_turn_of_the_clock(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&["referenceCards"], true, cx);
    assert_eq!(session.turns(30, cx), [30, 0]);
    let requests = session.mock.requests();
    let me = requests.iter().filter(|it| it.path == "/api/v1/me");
    assert_eq!(me.count(), 1, "the questions share who is signed in");
    // What no version tells of is read after a quarter of an hour, and again
    // if that fails.
    hold(&session, "in full", Err(500));
    assert_eq!(session.turns(16, cx), [16, 2 * QUESTIONS]);
    hold(&session, "in full", Ok(("", 1)));
    assert_eq!(session.turns(40, cx), [40, QUESTIONS]);
}

#[gpui_kit::test]
fn a_question_is_read_when_its_card_differs(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&["referenceCards"], true, cx);
    hold(&session, &identifier(3), Ok(("proposed", 2)));
    assert_eq!(session.turns(3, cx), [3, 1], "its choices changed");
    hold(&session, &identifier(3), Ok(("accepted", 3)));
    hold(&session, &identifier(4), Ok(("accepted", 1)));
    assert_eq!(session.turns(3, cx), [3, 2]);
    assert_eq!(shown(&session, cx), [2, 10]);
    // One that the person may no longer see is asked for once more.
    hold(&session, &identifier(5), Err(404));
    assert_eq!(session.turns(3, cx), [3, 1]);
    assert_eq!(shown(&session, cx), [2, 9]);

    // A call that fails waits for the next turn, and a read is tried again.
    hold(&session, "resolve", Err(503));
    assert_eq!(session.turns(3, cx), [3, 0]);
    assert_eq!(shown(&session, cx), [2, 9]);
    hold(&session, "resolve", Ok(("", 1)));
    hold(&session, &identifier(6), Err(500));
    assert_eq!(session.turns(2, cx), [2, 2]);
    hold(&session, &identifier(6), Ok(("accepted", 2)));
    assert_eq!(session.turns(3, cx), [3, 1]);
    assert_eq!(shown(&session, cx), [3, 8]);
}

#[gpui_kit::test]
fn the_clock_stops_when_nothing_waits_and_starts_for_a_new_question(cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(&["referenceCards"], true, cx);
    for number in 1..=QUESTIONS {
        hold(&session, &identifier(number), Ok(("accepted", 2)));
    }
    assert_eq!(session.turns(4, cx), [1, QUESTIONS]);
    assert_eq!(shown(&session, cx), [QUESTIONS, 0]);
    ask(&session.hub, [13], cx);
    assert_eq!(session.turns(3, cx), [3, 1]);
}

/// Each question is read on every turn of the clock, after `calls` for cards.
fn reads_each_question(features: &'static [&'static str], calls: usize, cx: &mut TestAppContext) {
    let (mut session, cx) = Session::open(features, false, cx);
    assert_eq!(session.turns(2, cx), [2 * calls, 2 * QUESTIONS]);
    hold(&session, &identifier(3), Ok(("accepted", 2)));
    assert_eq!(session.turns(2, cx), [2 * calls, 2 * QUESTIONS - 1]);
    assert_eq!(shown(&session, cx), [1, 11]);
}

#[gpui_kit::test]
fn an_api_without_cards_is_asked_for_each_question(cx: &mut TestAppContext) {
    reads_each_question(&[], 0, cx);
}

#[gpui_kit::test]
fn a_card_without_a_version_is_no_card(cx: &mut TestAppContext) {
    reads_each_question(&["referenceCards"], 1, cx);
}
