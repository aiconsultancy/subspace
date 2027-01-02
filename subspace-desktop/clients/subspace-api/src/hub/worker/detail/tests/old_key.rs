//! An issue that was opened by the key it had before it moved. An older API
//! finds the issue and all under it by that key, but lists no decisions. By
//! the key it has now, the API may list those of an issue that had it before.
use crate::hub::{Hub, IssueSnapshot, live::reread_issue, lock};
use crate::tests::{
    common_path, connected, decisions::row, media::descriptor, media::metadata, page, wait,
};
use subspace_framework::client_test_support::Mock;

/// OLD-7, which is SUB-1 now.
fn opened() -> (Mock, Hub) {
    let mock = Mock::new(|request| {
        let path = request.path.replace("/issues/OLD-7", "/issues/SUB-1");
        let listed = |rows| (200, page(rows, None));
        match path.split('?').next().unwrap() {
            "/api/v1/decisions" if path.contains("issue=1&") => listed(vec![row()]),
            "/api/v1/decisions" => listed(Vec::new()),
            "/api/v1/issues/SUB-1/images" => listed(vec![metadata("image")]),
            "/api/v1/issues/SUB-1/attachments" => listed(vec![descriptor("file")]),
            _ => common_path(&path),
        }
    });
    let hub = connected(&mock);
    hub.open_issue("OLD-7", crate::PROFILE_ID).unwrap();
    wait(&hub, |snapshot| {
        let issue = snapshot.issue().unwrap();
        (issue.identifier(), issue.key()) == ("OLD-7", "SUB-1")
    });
    (mock, hub)
}

#[test]
fn its_linked_decisions_show() {
    let (_mock, hub) = opened();
    hub.activate_decisions().unwrap();
    let snapshot = wait(&hub, |s| s.issue().unwrap().decisions().is_some());
    let decisions = snapshot.issue().unwrap().decisions().unwrap();
    assert_eq!(decisions.items.len(), 1);
    hub.stop();
}

#[test]
fn a_change_keeps_its_images_and_attachments_and_has_them_read_again() {
    let (_mock, hub) = opened();
    hub.load_images(None).unwrap();
    hub.load_attachments().unwrap();
    let rows = |issue: &IssueSnapshot| [issue.images().items().len(), issue.files().items().len()];
    wait(&hub, |snapshot| rows(snapshot.issue().unwrap()) == [1, 1]);
    reread_issue(&hub.0, &mut lock(&hub.0.state));
    // The board reads an idle list again.
    let snapshot = wait(&hub, |snapshot| {
        let issue = snapshot.issue().unwrap();
        issue.images().is_idle() && issue.files().is_idle()
    });
    assert_eq!(rows(snapshot.issue().unwrap()), [1, 1]);
    hub.stop();
}
