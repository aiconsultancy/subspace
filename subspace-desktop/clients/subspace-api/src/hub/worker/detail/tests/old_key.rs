//! An issue that was opened by the key it had before it moved. The API finds
//! the issue and all that is under it by that key, but lists no decisions.
use crate::hub::{Hub, live::reread_issue, lock};
use crate::tests::{common_path, connected, decisions::row, page, wait};
use subspace_framework::client_test_support::Mock;

/// OLD-7, which is SUB-1 now.
fn opened() -> (Mock, Hub) {
    let mock = Mock::new(|request| {
        let path = request.path.replace("/issues/OLD-7", "/issues/SUB-1");
        let listed = |rows| (200, page(rows, None));
        match path.split('?').next().unwrap() {
            "/api/v1/decisions" if path.contains("issue=SUB-1&") => listed(vec![row()]),
            "/api/v1/decisions"
            | "/api/v1/issues/SUB-1/images"
            | "/api/v1/issues/SUB-1/attachments" => listed(Vec::new()),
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
fn a_change_has_its_images_and_attachments_read_again() {
    let (_mock, hub) = opened();
    hub.load_images(None).unwrap();
    hub.load_attachments().unwrap();
    wait(&hub, |snapshot| {
        let issue = snapshot.issue().unwrap();
        let reading = issue.images().is_loading() || issue.files().is_loading();
        !reading && !issue.images().is_idle() && !issue.files().is_idle()
    });
    reread_issue(&hub.0, &mut lock(&hub.0.state));
    // The board reads an idle list again.
    wait(&hub, |snapshot| {
        let issue = snapshot.issue().unwrap();
        issue.images().is_idle() && issue.files().is_idle()
    });
    hub.stop();
}
