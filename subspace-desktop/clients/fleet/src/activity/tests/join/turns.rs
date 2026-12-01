//! The order and retention of activity joined from live events.

use super::*;

#[test]
fn coalesced_items_keep_their_first_observed_order() {
    let mut join = joined();
    let events = vec![
        item_event("g1", 10, "i10", "newer item"),
        item_event("g1", 11, "i8", "older item updated later"),
    ];
    join.absorb(news(Some(1), events, 2));
    let items = &join.activity().unwrap().turns[1].items;
    let ids: Vec<_> = items.iter().map(|item| item.base().id.as_str()).collect();
    assert_eq!(ids, ["i1", "i2", "i3", "i4", "i5", "i8", "i10"]);
}

#[test]
fn retention_counts_root_families_and_keeps_their_children() {
    let mut join = ActivityJoin::new();
    join.absorb(news(Some(1), Vec::new(), 0));
    assert!(join.start_fetch());
    let mut initial = snapshot("g1", 20);
    initial.turns = (0..18)
        .map(|index| {
            let mut value = turn(&format!("t{index}"), index, "completed", json!([]));
            value["startedAt"] = json!(index);
            if index == 1 || index == 17 {
                value["session"] = json!({"parent": {"turnId": "t0"}});
            }
            serde_json::from_value(value).unwrap()
        })
        .collect();
    join.finish_fetch(Ok(initial));
    let mut summary = turn("t-next", 21, "running", Value::Null);
    summary["startedAt"] = json!(21);
    let started = event("g1", 21, json!({"type": "turn-started", "turn": summary}));
    join.absorb(news(Some(1), vec![started], 1));
    let turns = &join.activity().unwrap().turns;
    assert_eq!(turns.len(), 16);
    assert_eq!(turns[0].summary.id, "t2");
    assert_eq!(turns[15].summary.id, "t-next");
}
