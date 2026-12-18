use super::{Feed, fixture};

#[test]
fn reconnect_waits_for_a_new_snapshot_without_losing_questions() {
    let mut feed = Feed::default();
    let mut ship = fixture(Some("s-lark"));
    ship.confirmed = true;
    ship.current.as_mut().unwrap().generated = false;
    let update = || [("fleet".into(), Ok(vec![ship.clone()]))].into();
    assert!(feed.apply(update()));
    assert!(feed.covered("fleet", &ship));
    feed.resync("personal");
    assert!(feed.covered("fleet", &ship));
    assert!(feed.checked.is_some());
    feed.resync("fleet");
    assert!(!feed.covered("fleet", &ship));
    assert_eq!(feed.actions().len(), 1);
    feed.reconnected.insert("fleet".into());
    let mut stale = ship.clone();
    stale.actions[0].id = "already-resolved".into();
    assert!(feed.apply([("fleet".into(), Ok(vec![stale]))].into()));
    assert_eq!(feed.actions()[0].1.id, ship.actions[0].id);
    assert!(!feed.covered("fleet", &ship));
    assert!(feed.apply(update()));
    assert!(feed.covered("fleet", &ship));
}

#[test]
fn source_changes_coalesce_and_bring_forward_the_next_read() {
    let now = std::time::Instant::now();
    let mut feed = Feed {
        checked: Some(now),
        ..Feed::default()
    };
    let later = now + std::time::Duration::from_secs(1);
    assert!(!feed.refresh_due(later));
    feed.source_changed();
    feed.source_changed();
    assert!(!feed.refresh_due(now));
    assert!(feed.refresh_due(later));
}
