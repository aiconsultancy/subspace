//! What the open issue shows of others: no hint tells of a relation that was
//! added from the other side, nor of a project that is not followed.
use super::{ALL, Fixture, LiveStatus, NOTIFICATIONS, RESUMED, payload, since, wait};
use crate::{
    model::DecisionStatus,
    tests::live::{UPDATES, gate::Gate},
};
use serde_json::json;

impl Fixture {
    /// Has OPS-3 block the open issue.
    fn block(&self) {
        let mut blocker = crate::tests::row("3");
        blocker["identifier"] = "OPS-3".into();
        blocker["kind"] = "blockedBy".into();
        *self.api.shown.relations.lock().unwrap() = vec![blocker];
    }

    fn blocked(&self) -> bool {
        let snapshot = self.hub.snapshot();
        let detail = snapshot.issue().and_then(|issue| issue.detail());
        let relations = detail.and_then(|detail| detail.relations.as_ref());
        relations.is_some_and(|page| !page.items.is_empty())
    }
}

#[test]
fn a_relation_from_the_other_side_is_there_with_the_next_stream() {
    let (fixture, peer) = Fixture::live("organisation");
    let (told, inbox) = (fixture.told(), fixture.hub.inbox_hints());
    let times = || {
        let snapshot = fixture.hub.snapshot();
        let issue = snapshot.issue().unwrap();
        (issue.updated_at(), issue.current_at())
    };
    let before = times();
    fixture.block();
    let (peer, _, reads) = fixture.renew(peer, "a.1", true);
    assert!(fixture.blocked() && times().1 > before.1);
    assert_eq!(times().0, before.0, "what belongs to it is not read again");
    assert_eq!(reads, RESUMED);
    assert_eq!((fixture.told(), fixture.hub.inbox_hints()), (told, inbox));

    fixture.hub.close_issue();
    let (_, _, reads) = fixture.renew(peer, "a.1", true);
    assert_eq!(reads, [0, 0, 1, 0], "no issue is open");
    fixture.hub.stop();
}

#[test]
fn a_hint_while_the_detail_is_read_has_the_whole_issue_read_after_it() {
    let (fixture, peer) = Fixture::live("organisation");
    let (gate, hold) = Gate::new();
    *fixture.api.hold.lock().unwrap() = Some(("/issues/SUB-1", hold));
    let before = fixture.reads();
    peer.close();
    let mut next = fixture.server.peer();
    next.ready_at("a.1", true);
    gate.holds(1);
    let hint = payload("SUB-1", 2, "comment.created");
    next.at("a.2", &format!("event: issueChanged\ndata: {hint}\n"));
    // The list is read for the same hint, and after the issue was asked for.
    let lists = || since(before, fixture.reads())[2];
    wait(&fixture.hub, |_| lists() == ALL[2] + RESUMED[2]);
    drop(gate);
    wait(&fixture.hub, |now| now.live() == LiveStatus::Live);
    wait(&fixture.hub, |_| fixture.hub.caught_up_after_ready());
    assert_eq!(since(before, fixture.reads())[3], RESUMED[3] + ALL[3]);
    fixture.hub.stop();
}

#[test]
fn a_stream_that_opens_while_the_issue_is_read_asks_for_nothing_more() {
    let (fixture, peer) = Fixture::live("organisation");
    let (gate, hold) = Gate::new();
    *fixture.api.hold.lock().unwrap() = Some(("/issues/SUB-1", hold));
    let before = fixture.reads();
    peer.close();
    let mut next = fixture.server.peer();
    next.ready_at("a.1", true);
    gate.holds(1);
    next.close();
    let mut last = fixture.server.peer();
    let heard = fixture.hub.inbox_hints();
    last.ready_at("a.1", true);
    last.at("a.2", NOTIFICATIONS);
    wait(&fixture.hub, |_| fixture.hub.inbox_hints() > heard);
    drop(gate);
    wait(&fixture.hub, |_| fixture.hub.caught_up_after_ready());
    assert_eq!(since(before, fixture.reads())[3], RESUMED[3]);
    fixture.hub.stop();
}

#[test]
fn a_decision_that_the_open_issue_lists_is_read_when_it_changes() {
    let (fixture, mut peer) = Fixture::live("organisation");
    let listed = crate::tests::decisions::row();
    let id = listed["id"].as_str().unwrap().to_owned();
    *fixture.api.decisions.lock().unwrap() = vec![listed];
    fixture.hub.activate_decisions().unwrap();
    let status = || {
        let snapshot = fixture.hub.snapshot();
        let decisions = snapshot.issue()?.decisions()?;
        Some(decisions.items.first()?.status)
    };
    wait(&fixture.hub, |_| status() == Some(DecisionStatus::Accepted));
    wait(&fixture.hub, |_| fixture.hub.idle());
    fixture.api.decisions.lock().unwrap()[0]["status"] = "superseded".into();
    let before = fixture.reads();
    let mut changes = |position: &str, id: &str, action: &str| {
        let hint = json!({"decisionId":id,"projectId":"SUB","identifier":"D-00001-SUB",
            "action":action});
        peer.at(position, &format!("event: decisionChanged\ndata: {hint}\n"));
        fixture.settle(&mut peer, position);
        since(before, fixture.reads())
    };
    assert_eq!(changes("a.2", &id, "comment.created"), [0; 4]);
    assert_eq!(changes("a.3", "another", "decision.superseded"), [0; 4]);
    let read = changes("a.4", &id, "decision.superseded");
    assert_eq!(read, [0, 0, 0, 1], "its decisions and nothing else");
    wait(&fixture.hub, |_| {
        status() == Some(DecisionStatus::Superseded)
    });
    fixture.hub.stop();
}

#[test]
fn opening_an_issue_that_shows_another_project_opens_no_other_stream() {
    let (fixture, peer) = Fixture::live("organisation");
    let before = fixture.reads();
    fixture.block();
    fixture.hub.close_issue();
    fixture.hub.open_issue("SUB-1", crate::PROFILE_ID).unwrap();
    wait(&fixture.hub, |_| fixture.blocked() && fixture.hub.idle());
    assert_eq!(since(before, fixture.reads())[..3], [0; 3]);
    let path = peer.seen.path.clone();
    // Another would be the next one, whenever it opened.
    let (next, after, _) = fixture.renew(peer, "a.1", true);
    assert_eq!((next.seen.path, after.as_deref()), (path, Some("a.1")));
    assert_eq!(fixture.server.count("GET", UPDATES), 2);
    fixture.hub.stop();
}
