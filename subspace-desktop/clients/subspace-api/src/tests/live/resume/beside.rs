//! The open issue shows one of a project that the stream does not follow.
use super::{ALL, COUNT, Fixture, Reads, since, wait};
use crate::tests::live::UPDATES;

impl Fixture {
    /// Has OPS-3, in this `state`, block the open issue from now on.
    fn block(&self, state: &str) {
        let mut blocker = crate::tests::row("3");
        blocker["identifier"] = "OPS-3".into();
        blocker["kind"] = "blockedBy".into();
        blocker["state"]["name"] = state.into();
        *self.api.shown.relations.lock().unwrap() = vec![blocker];
    }

    /// The state of OPS-3 that shows.
    fn blocker(&self) -> Option<String> {
        let snapshot = self.hub.snapshot();
        let relations = snapshot.issue()?.detail()?.relations.as_ref()?;
        Some(relations.items.first()?.issue.fields.state.name.clone())
    }

    /// Opens the issue again once it is blocked. Returns what was read.
    fn open_blocked(&self) -> Reads {
        let before = self.reads();
        self.block("Started");
        self.hub.close_issue();
        self.hub.open_issue("SUB-1", crate::PROFILE_ID).unwrap();
        wait(&self.hub, |_| self.blocker().is_some());
        wait(&self.hub, |_| self.hub.idle());
        since(before, self.reads())
    }
}

#[test]
fn each_stream_reads_the_open_issue_again_and_nothing_else() {
    let (fixture, peer) = Fixture::live("organisation");
    fixture.open_blocked();
    let told = (fixture.told(), fixture.hub.inbox_hints());
    fixture.block("Done");
    let (_, after, reads) = fixture.renew(peer, "a.1", true);
    assert_eq!(after.as_deref(), Some("a.1"));
    assert_eq!(reads, [0, 0, COUNT[2], ALL[3]]);
    assert_eq!(fixture.blocker().as_deref(), Some("Done"));
    assert_eq!((fixture.told(), fixture.hub.inbox_hints()), told);
    let snapshot = fixture.hub.snapshot();
    let issue = snapshot.issue().unwrap();
    assert_eq!(
        issue.current_at(),
        issue.updated_at(),
        "only a read says so"
    );
    fixture.hub.stop();
}

#[test]
fn opening_it_opens_no_other_stream() {
    let (fixture, peer) = Fixture::live("organisation");
    let [me, projects, lists, _] = fixture.open_blocked();
    assert_eq!([me, projects, lists], [0; 3]);
    let path = peer.seen.path.clone();
    // Another would be the next one, whenever it opened.
    let (next, after, _) = fixture.renew(peer, "a.1", true);
    assert_eq!((next.seen.path, after.as_deref()), (path, Some("a.1")));
    assert_eq!(fixture.server.count("GET", UPDATES), 2);
    fixture.hub.stop();
}
