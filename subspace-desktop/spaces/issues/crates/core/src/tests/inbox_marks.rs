//! Marks made here against list reads on their way: a read that may
//! predate a mark keeps the read state marked here.

use super::Rows;
use super::tests::{notification, order};

const AT: &str = "2026-12-10T08:00:00Z";

/// The service's copy of n-1, read or unread.
fn listed(read: bool) -> Vec<subspace_api_client::model::Notification> {
    vec![notification("n-1", "mentioned", "human", AT, read)]
}

fn read(rows: &Rows) -> bool {
    rows.get("n-1").is_some_and(|row| row.is_read)
}

#[test]
fn a_read_that_may_predate_a_mark_keeps_the_mark() {
    let mut rows = Rows::default();
    let ids = order(&["n-1"]);
    rows.read_asked();
    rows.start(listed(false));
    rows.mark(&ids, true);
    rows.hold(&ids);
    // A Follow asked for while the write is on its way...
    rows.read_asked();
    rows.refresh(listed(false));
    assert!(read(&rows), "the write is on its way");
    // ...even one that lands only after the write does.
    rows.landed(&ids);
    rows.refresh(listed(false));
    assert!(
        read(&rows),
        "the read was asked for before the write landed"
    );
    // A read asked for after the write landed shows the service's state.
    rows.read_asked();
    rows.refresh(listed(false));
    assert!(!read(&rows), "marked unread elsewhere since");
}

#[test]
fn a_row_marked_twice_keeps_the_last_mark_until_both_land() {
    let mut rows = Rows::default();
    let ids = order(&["n-1"]);
    rows.read_asked();
    rows.start(listed(false));
    rows.mark(&ids, true);
    rows.hold(&ids);
    rows.mark(&ids, false);
    rows.hold(&ids);
    rows.landed(&ids);
    rows.read_asked();
    rows.start(listed(true));
    assert!(!read(&rows), "the second write is on its way");
    rows.landed(&ids);
    rows.read_asked();
    rows.start(listed(true));
    assert!(read(&rows), "both landed: the service's state");
}
