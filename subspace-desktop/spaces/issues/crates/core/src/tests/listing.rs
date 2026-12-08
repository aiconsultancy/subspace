use std::time::{Duration, Instant};

use subspace_api_client::hub::ScopeGeneration;

use super::{
    Failure, IssueGroup, ListId, ListSnapshot, Listing, More, STALE_AFTER, Status, updated,
};
use crate::model::StateKind;
use crate::test_support::group;

#[test]
fn a_network_failure_keeps_the_content_this_session_read() {
    let now = Instant::now();
    let mut listing = Listing::default();
    listing.loaded(vec![group("s1", "In Progress", StateKind::Started, 2)], now);
    listing.start_read();
    listing.failed(Failure::Offline);
    assert!(listing.content.is_some());
    assert_eq!(listing.offline(), Some(&Failure::Offline));
    assert_eq!(listing.issue_count(), Some(2));
}

#[test]
fn an_empty_first_page_ends_the_group_for_its_own_list_only() {
    let unread = || {
        let mut done = group("done", "Done", StateKind::Completed, 0);
        done.total = Some(3);
        done.more = More::Unread;
        vec![done]
    };
    let settled = |listing: &mut Listing| {
        let mut groups = unread();
        listing.settle_unread(&mut groups);
        groups[0].more
    };
    let first = ListId {
        generation: ScopeGeneration::default(),
        installation: 1,
    };
    let replacement = ListId {
        installation: 2,
        ..first
    };
    let mut listing = Listing::default();
    listing.follow_list(Some(first));
    assert_eq!(
        settled(&mut listing),
        More::Unread,
        "a first page to ask for"
    );
    listing.asked_first_page("done");
    assert_eq!(
        settled(&mut listing),
        More::None,
        "completed empty, it ran out"
    );
    listing.follow_list(Some(first));
    listing.drop_content();
    assert_eq!(
        settled(&mut listing),
        More::None,
        "the same list, or hidden, keeps it"
    );
    listing.follow_list(Some(replacement));
    assert_eq!(settled(&mut listing), More::Unread, "a new list asks again");
    listing.asked_first_page("done");
    listing.clear();
    assert_eq!(settled(&mut listing), More::Unread, "so does another scope");
}

#[test]
fn another_status_after_content_is_the_network_error_not_offline() {
    let now = Instant::now();
    let mut listing = Listing::default();
    listing.loaded(vec![group("s1", "In Progress", StateKind::Started, 2)], now);
    for failure in [Failure::Network, Failure::Unexpected { status: None }] {
        listing.failed(failure.clone());
        assert!(listing.content.is_none(), "{failure:?}");
        assert_eq!(listing.offline(), None);
    }
}

#[test]
fn a_refused_read_clears_the_content() {
    for failure in [Failure::Edge, Failure::Forbidden] {
        let mut listing = Listing::default();
        listing.loaded(Vec::new(), Instant::now());
        listing.failed(failure.clone());
        assert!(listing.content.is_none(), "{failure:?}");
        assert_eq!(listing.offline(), None);
        assert_eq!(listing.status, Status::Failed(failure));
    }
}

#[test]
fn account_level_states_are_the_session_and_access_ones() {
    assert!(Failure::Edge.is_account_level());
    assert!(Failure::Forbidden.is_account_level());

    assert!(!Failure::Network.is_account_level());
    assert!(!Failure::Unexpected { status: Some(502) }.is_account_level());
}

#[test]
fn the_list_is_read_again_after_a_minute() {
    let start = Instant::now();
    let mut listing = Listing::default();
    assert!(listing.is_stale(start), "never read");
    listing.start_read();
    assert!(!listing.is_stale(start), "already reading");
    listing.loaded(Vec::new(), start);
    assert!(!listing.is_stale(start + STALE_AFTER));
    assert!(listing.is_stale(start + STALE_AFTER + Duration::from_secs(1)));
    listing.clear();
    assert!(listing.content.is_none());
    assert_eq!(listing.status, Status::Idle);
}

#[test]
fn freshness_reads_in_minutes() {
    let read = Instant::now();
    assert_eq!(
        updated(read, read + Duration::from_secs(59)),
        "updated just now"
    );
    assert_eq!(
        updated(read, read + Duration::from_secs(61)),
        "updated 1 min ago"
    );
    assert_eq!(
        updated(read, read + Duration::from_secs(59 * 60)),
        "updated 59 min ago"
    );
    assert_eq!(
        updated(read, read + Duration::from_secs(2 * 3600)),
        "updated 2 h ago"
    );
}

#[test]
fn a_group_without_a_total_counts_its_rows() {
    let mut listing = Listing::default();
    let mut todo = group("s2", "Todo", StateKind::Unstarted, 3);
    todo.total = None;
    listing.loaded(
        vec![group("s1", "In Progress", StateKind::Started, 4), todo],
        Instant::now(),
    );
    assert_eq!(listing.issue_count(), Some(7));
    assert!(listing.group_mut("s2").is_some());
    assert!(listing.group_mut("s9").is_none());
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

    let first = listing.apply_snapshot(snapshot(Some(list), 1, vec![done.clone()]), "", |_| true);

    assert_eq!(first.first_pages, ["done"], "the open page is asked for");
    assert_eq!(listing.groups().unwrap()[0].more, More::Loading);

    // The hub reports the same group unread again: its page came back empty.
    let second = listing.apply_snapshot(snapshot(Some(list), 1, vec![done]), "", |_| true);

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
fn a_snapshot_applies_its_own_status() {
    let mut listing = Listing::default();
    listing.start_read();
    let mut failed = snapshot(None, 1, Vec::new());
    failed.groups = None;
    failed.status = Status::Failed(Failure::Forbidden);
    listing.apply_snapshot(failed, "", |_| false);
    assert_eq!(
        listing.status(),
        &Status::Failed(Failure::Forbidden),
        "a failed snapshot without groups still ends loading"
    );
    assert!(listing.content().is_none());

    let mut offline = snapshot(None, 2, vec![group("s1", "Started", StateKind::Started, 1)]);
    offline.status = Status::Failed(Failure::Network);
    listing.apply_snapshot(offline, "", |_| false);
    assert_eq!(
        listing.status(),
        &Status::Failed(Failure::Offline),
        "a lost connection keeps the rows under the Offline banner"
    );
    assert!(listing.content().is_some());
}
