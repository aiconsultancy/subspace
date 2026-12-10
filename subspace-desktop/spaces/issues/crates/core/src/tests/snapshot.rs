//! Adopting one snapshot's list as a single transition (spec sections 3
//! and 7): its identity, paging, counts, the reads it opens and its status.

use std::time::Instant;

use subspace_api_client::hub::ScopeGeneration;

use crate::listing::{Failure, IssueGroup, ListId, ListSnapshot, Listing, More, PageRead, Status};
use crate::model::StateKind;
use crate::test_support::group;

fn page(group: &str, index: usize) -> PageRead {
    PageRead {
        group: group.into(),
        index,
    }
}

/// One snapshot's list with every part set, for the transition tests.
fn snapshot(list: Option<ListId>, revision: u64, groups: Vec<IssueGroup>) -> ListSnapshot {
    ListSnapshot {
        groups: Some(groups),
        list_project: Some("SUB".into()),
        read_at: Some(Instant::now()),
        list,
        request_revision: revision,
        status: Status::Idle,
        hidden_subissues_count: Some(2),
        my_issues_count: Some(3),
    }
}

#[test]
fn a_snapshot_from_another_list_replaces_its_rows_paging_and_counts_together() {
    let first = ListId {
        generation: ScopeGeneration::default(),
        installation: 1,
    };
    let second = ListId {
        installation: 2,
        ..first
    };
    let mut listing = Listing::default();
    listing.follow_list(Some(first));
    listing.asked_first_page("done");
    let mut done = group("done", "Done", StateKind::Completed, 0);
    done.more = More::Unread;
    listing.settle_unread(std::slice::from_mut(&mut done));
    assert_eq!(
        done.more,
        More::None,
        "the first list completed its empty first page"
    );

    let adopted = listing.apply_snapshot(
        snapshot(
            Some(second),
            1,
            vec![group("s2", "Todo", StateKind::Unstarted, 1)],
        ),
        "",
        |_| false,
        |_| None,
    );

    assert!(adopted.list_changed, "the snapshot named another list");
    assert!(adopted.first_pages.is_empty());
    assert_eq!(
        listing.groups().unwrap()[0].key,
        "s2",
        "the rows are the snapshot's own"
    );
    assert_eq!(listing.hidden_subissues_count(), Some(2));
    assert_eq!(listing.my_issues_count(), Some(3));
    assert_eq!(listing.status(), &Status::Idle);
    let mut again = group("done", "Done", StateKind::Completed, 0);
    again.more = More::Unread;
    listing.settle_unread(std::slice::from_mut(&mut again));
    assert_eq!(again.more, More::Unread, "the new list asks again");
}

#[test]
fn a_snapshot_for_the_same_list_keeps_the_paging_it_completed() {
    let list = ListId {
        generation: ScopeGeneration::default(),
        installation: 1,
    };
    let mut listing = Listing::default();
    listing.follow_list(Some(list));
    listing.asked_first_page("done");
    let mut done = group("done", "Done", StateKind::Completed, 0);
    done.more = More::Unread;
    listing.settle_unread(std::slice::from_mut(&mut done));
    assert_eq!(done.more, More::None);

    let adopted = listing.apply_snapshot(
        snapshot(
            Some(list),
            1,
            vec![group("s1", "Started", StateKind::Started, 1)],
        ),
        "",
        |_| false,
        |_| None,
    );

    assert!(!adopted.list_changed, "the snapshot names the same list");
    let mut again = group("done", "Done", StateKind::Completed, 0);
    again.more = More::Unread;
    listing.settle_unread(std::slice::from_mut(&mut again));
    assert_eq!(again.more, More::None, "the completed page still stands");
}

#[test]
fn an_opened_first_page_is_recorded_and_asked_only_once() {
    let list = ListId {
        generation: ScopeGeneration::default(),
        installation: 1,
    };
    let mut listing = Listing::default();
    let mut done = group("done", "Done", StateKind::Completed, 0);
    done.total = Some(3);
    done.more = More::Unread;

    let first = listing.apply_snapshot(
        snapshot(Some(list), 1, vec![done.clone()]),
        "",
        |_| true,
        |_| None,
    );

    assert_eq!(
        first.first_pages,
        [page("done", 0)],
        "the open page is asked for"
    );
    assert_eq!(listing.groups().unwrap()[0].more, More::Loading);

    // The hub reports the same group unread again: its page came back empty.
    let second =
        listing.apply_snapshot(snapshot(Some(list), 1, vec![done]), "", |_| true, |_| None);

    assert!(
        second.first_pages.is_empty(),
        "the empty page is not asked for again"
    );
    assert_eq!(
        listing.groups().unwrap()[0].more,
        More::None,
        "the empty page ended the group"
    );
}

#[test]
fn no_first_page_opens_while_the_list_is_read() {
    let list = ListId {
        generation: ScopeGeneration::default(),
        installation: 1,
    };
    let mut done = group("done", "Done", StateKind::Completed, 0);
    done.total = Some(3);
    done.more = More::Unread;
    let mut listing = Listing::default();
    let mut loading = snapshot(Some(list), 1, vec![done.clone()]);
    loading.status = Status::Loading;

    let adopted = listing.apply_snapshot(loading, "", |_| true, |_| None);

    assert!(adopted.first_pages.is_empty(), "the hub declines it");
    assert_eq!(
        listing.read_first_page("done"),
        None,
        "unfolding asks for nothing either"
    );
    assert_eq!(listing.groups().unwrap()[0].more, More::Unread);

    // The read fails offline with the same list and revision: the page was
    // never queued, so it is asked for now rather than ended.
    let mut offline = snapshot(Some(list), 1, vec![done]);
    offline.status = Status::Failed(Failure::Network);
    let adopted = listing.apply_snapshot(offline, "", |_| true, |_| None);

    assert_eq!(
        adopted.first_pages,
        [page("done", 0)],
        "the group is asked for again"
    );
    assert_eq!(listing.groups().unwrap()[0].more, More::Loading);
    assert_eq!(listing.status(), &Status::Failed(Failure::Offline));
}

#[test]
fn a_snapshot_applies_its_own_status() {
    let mut listing = Listing::default();
    listing.start_read();
    let mut failed = snapshot(None, 1, Vec::new());
    failed.groups = None;
    failed.status = Status::Failed(Failure::Forbidden);
    listing.apply_snapshot(failed, "", |_| false, |_| None);
    assert_eq!(
        listing.status(),
        &Status::Failed(Failure::Forbidden),
        "a failed snapshot without groups still ends loading"
    );
    assert!(listing.content().is_none());

    let mut offline = snapshot(None, 2, vec![group("s1", "Started", StateKind::Started, 1)]);
    offline.status = Status::Failed(Failure::Network);
    listing.apply_snapshot(offline, "", |_| false, |_| None);
    assert_eq!(
        listing.status(),
        &Status::Failed(Failure::Offline),
        "a lost connection keeps the rows under the Offline banner"
    );
    assert!(listing.content().is_some());
}

#[test]
fn a_failed_snapshots_reads_keep_their_hub_index() {
    let mut done = group("done", "Done", StateKind::Completed, 0);
    done.index = 4;
    done.total = Some(3);
    done.more = More::Unread;
    let mut failed = snapshot(None, 1, vec![done]);
    failed.status = Status::Failed(Failure::Unexpected { status: Some(500) });
    let mut listing = Listing::default();

    let adopted = listing.apply_snapshot(failed, "", |_| true, |_| None);

    assert_eq!(adopted.first_pages, [page("done", 4)]);
    assert!(
        listing.content().is_none(),
        "the failure cleared the rows the read came from"
    );
}

#[test]
fn the_next_page_is_followed_only_when_no_first_page_opens() {
    let mut started = group("s1", "Started", StateKind::Started, 1);
    started.index = 2;
    started.more = More::Available;
    let mut listing = Listing::default();

    let adopted = listing.apply_snapshot(
        snapshot(None, 1, vec![started.clone()]),
        "",
        |_| false,
        |groups| Some(groups[0].key.clone()),
    );

    assert_eq!(adopted.next_page, Some(page("s1", 2)));
    assert_eq!(listing.groups().unwrap()[0].more, More::Loading);

    let mut loading = snapshot(None, 2, vec![started]);
    loading.status = Status::Loading;
    let adopted = listing.apply_snapshot(
        loading,
        "",
        |_| false,
        |_| panic!("no page is chosen while the list is read"),
    );
    assert_eq!(adopted.next_page, None);
}

#[test]
fn a_next_page_asked_for_while_the_list_loads_is_read_once_it_settles() {
    let first = ListId {
        generation: ScopeGeneration::default(),
        installation: 1,
    };
    let mut todo = group("s2", "Todo", StateKind::Unstarted, 3);
    todo.index = 1;
    todo.more = More::Available;
    let mut listing = Listing::default();
    listing.apply_snapshot(
        snapshot(Some(first), 1, vec![todo.clone()]),
        "",
        |_| false,
        |_| None,
    );
    listing.start_read();
    assert_eq!(listing.read_more("s2"), None, "declined while loading");

    let adopted = listing.apply_snapshot(
        snapshot(Some(first), 1, vec![todo.clone()]),
        "",
        |_| false,
        |_| None,
    );
    assert_eq!(adopted.next_page, Some(page("s2", 1)));
    assert_eq!(listing.groups().unwrap()[0].more, More::Loading);

    listing.start_read();
    assert_eq!(listing.read_more("s2"), None);
    let other = ListId {
        installation: 2,
        ..first
    };
    let adopted = listing.apply_snapshot(
        snapshot(Some(other), 2, vec![todo]),
        "",
        |_| false,
        |_| None,
    );
    assert_eq!(
        adopted.next_page, None,
        "a request kept for the previous list is dropped"
    );
}
