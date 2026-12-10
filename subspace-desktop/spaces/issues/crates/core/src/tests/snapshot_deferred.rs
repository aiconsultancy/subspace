//! A next page asked for while its list was read: it waits for that list to
//! settle, survives a refresh of the same query, and goes with a new query.

use subspace_api_client::hub::ScopeGeneration;

use super::{page, snapshot};
use crate::listing::{ListId, Listing, More};
use crate::model::StateKind;
use crate::test_support::group;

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
    assert_eq!(adopted.next_page, Some(page(Some(1), "s2", 1)));
    assert_eq!(listing.groups().unwrap()[0].more, More::Loading);

    // Another read settles and the group still has a page waiting.
    let mut waiting = todo.clone();
    waiting.more = More::Available;
    listing.apply_snapshot(
        snapshot(Some(first), 1, vec![waiting]),
        "",
        |_| false,
        |_| None,
    );
    listing.start_read();
    assert_eq!(listing.read_more("s2"), None);
    assert!(listing.more_deferred(), "the request waits for the list");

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
        "a new query drops the request kept for the previous one"
    );
}

#[test]
fn a_next_page_asked_for_while_the_list_loads_survives_a_refresh_of_the_same_query() {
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
    assert!(listing.more_deferred(), "the request waits for the list");

    let refreshed = ListId {
        installation: 2,
        ..first
    };
    let adopted = listing.apply_snapshot(
        snapshot(Some(refreshed), 1, vec![todo]),
        "",
        |_| false,
        |_| None,
    );

    assert_eq!(
        adopted.next_page,
        Some(page(Some(2), "s2", 1)),
        "a refresh of the same query reads the request it kept"
    );
    assert_eq!(listing.groups().unwrap()[0].more, More::Loading);
}
