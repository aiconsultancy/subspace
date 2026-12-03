//! Starbase keeps its roster rows through transient refreshes.

use super::*;

fn open_starbase(cx: &mut TestAppContext) -> (Entity<Hub>, &mut VisualTestContext) {
    let (board, hub, cx) = ship(cx);
    let starbase = channel("#aurora-starbase");
    inject(
        &hub,
        vec![
            Event::Joined {
                buffer: starbase.clone(),
            },
            Event::Line(message(&starbase, "mira", "Morning.", 5)),
        ],
        cx,
    );
    board.update(cx, |board, cx| view::reveal(board, &starbase, cx));
    settle(cx);
    (hub, cx)
}

#[gpui_kit::test]
fn the_starbase_lists_the_roster_s_ships_with_their_crew(cx: &mut TestAppContext) {
    let (hub, cx) = open_starbase(cx);
    set_fleet(&hub, live(), cx);
    cx.update(|window, _| {
        let tabs = window.within("workspace-inspector-tabs");
        assert!(tabs.try_find_by_label("Starbase").is_some());
        assert!(window.find("irc-inspector-ship-row:aurora-lyra").visible());
        assert!(
            window
                .try_find("irc-inspector-ship-row:aurora-orion")
                .is_none(),
            "the roster names no Orion captain"
        );
        assert_eq!(
            window.find("irc-inspector-ship-meter:aurora-lyra").label(),
            Some("3 of 4 crew busy")
        );
    });
}

#[gpui_kit::test]
fn the_starbase_keeps_ship_rows_in_place_during_refresh(cx: &mut TestAppContext) {
    let (hub, cx) = open_starbase(cx);
    set_fleet(&hub, live(), cx);
    let lyra = "irc-inspector-ship-row:aurora-lyra";
    let before = cx.update(|window, _| window.find(lyra).bounds());
    let mut snapshot = tests::snapshot();
    snapshot.overview.as_mut().unwrap().overview_stale = true;
    for state in [live(), FleetState::Followed(Link::Reconnecting)] {
        set_snapshot(&hub, state, &snapshot, cx);
        cx.update(|window, _| {
            assert_eq!(window.find(lyra).bounds(), before);
            assert!(window.try_find_by_label("Ships · 1 · Last known").is_some());
            assert!(
                window
                    .try_find("irc-inspector-ship-row:aurora-orion")
                    .is_none()
            );
        });
    }
    set_fleet(&hub, live(), cx);
    cx.update(|window, _| {
        assert_eq!(window.find(lyra).bounds(), before);
        assert!(window.try_find_by_label("Ships · 1").is_some());
    });
    set_fleet(&hub, FleetState::NoToken, cx);
    let said = cx.update(|window, _| {
        assert!(
            window
                .try_find("irc-inspector-ship-row:aurora-lyra")
                .is_none()
        );
        window
            .find("irc-inspector-reason")
            .label()
            .map(str::to_owned)
    });
    assert!(said.unwrap_or_default().starts_with("No token: "));
}
