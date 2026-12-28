use gpui_kit::TestAppContext;

use super::{DockRoom, Docks, saved_value, shown};
use crate::prefs;
use crate::workspace::{SpaceDock, navigator_position};

const BOTH: Docks = Docks {
    navigator: true,
    inspector: true,
};
const NAVIGATOR_ONLY: Docks = Docks {
    navigator: true,
    inspector: false,
};
const INSPECTOR_ONLY: Docks = Docks {
    navigator: false,
    inspector: true,
};
const NEITHER: Docks = Docks {
    navigator: false,
    inspector: false,
};

/// The default docks in a window `width` wide.
fn room(width: f32) -> DockRoom {
    DockRoom {
        width,
        navigator: 240.,
        inspector: 320.,
    }
}

#[test]
fn both_docks_show_until_they_are_hidden() {
    assert_eq!(Docks::default(), BOTH);
    assert!(shown(None), "nothing saved yet");
    assert!(shown(Some("anything else")), "an unknown value shows");
    for choice in [true, false] {
        assert_eq!(shown(Some(saved_value(choice))), choice);
    }
}

#[test]
fn a_narrow_window_holds_the_inspector_back_first_then_the_navigator() {
    let fit = |docks: Docks, width| docks.fit(true, room(width));
    assert_eq!(fit(BOTH, 1440.), BOTH);
    assert_eq!(fit(BOTH, 1000.), BOTH, "the pane keeps 440 px");
    assert_eq!(fit(BOTH, 999.), NAVIGATOR_ONLY);
    assert_eq!(fit(BOTH, 680.), NAVIGATOR_ONLY);
    assert_eq!(fit(BOTH, 679.), NEITHER);
    assert_eq!(fit(BOTH, 0.), BOTH, "before the first render");
}

#[test]
fn a_hidden_dock_stays_hidden_and_leaves_its_room_to_the_other() {
    let fit = |docks: Docks, width| docks.fit(true, room(width));
    assert_eq!(fit(NEITHER, 1440.), NEITHER);
    assert_eq!(fit(NAVIGATOR_ONLY, 1440.), NAVIGATOR_ONLY);
    assert_eq!(fit(INSPECTOR_ONLY, 760.), INSPECTOR_ONLY);
    assert_eq!(fit(INSPECTOR_ONLY, 759.), NEITHER);
}

#[test]
fn a_view_without_an_inspector_shows_none_and_makes_no_room_for_it() {
    assert_eq!(BOTH.fit(false, room(1440.)), NAVIGATOR_ONLY);
    assert_eq!(BOTH.fit(false, room(800.)), NAVIGATOR_ONLY);
    assert_eq!(BOTH.fit(false, room(0.)), NAVIGATOR_ONLY);
}

#[test]
fn the_pane_takes_what_the_shown_docks_leave() {
    assert_eq!(BOTH.pane_width(room(1440.)), 880.);
    assert_eq!(NAVIGATOR_ONLY.pane_width(room(1440.)), 1200.);
    assert_eq!(NEITHER.pane_width(room(700.)), 700.);
    assert_eq!(BOTH.pane_width(room(0.)), 0., "never below nothing");
    assert_eq!(NEITHER.pane_width(room(700.).beside(200.)), 500.);
}

#[test]
fn widening_a_dock_keeps_it_visible_while_the_default_can_fit() {
    let widened = DockRoom {
        width: 1440.,
        navigator: 720.,
        inspector: 720.,
    };
    assert_eq!(BOTH.fit(true, widened), BOTH);
    assert_eq!(BOTH.pane_width(widened), 320.);
}

#[gpui_kit::test]
fn a_navigator_at_the_top_takes_no_room_from_the_pane(cx: &mut TestAppContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        prefs::init_file(None, cx);
        let beside = NAVIGATOR_ONLY.pane_width(DockRoom::new(1440., cx));
        navigator_position::set_top(true, cx);
        let under = NAVIGATOR_ONLY.pane_width(DockRoom::new(1440., cx));
        assert_eq!((beside, under), (1200., 1440.));
    });
}

#[gpui_kit::test]
fn a_switch_hides_what_shows_chooses_what_is_hidden_and_saves_it(cx: &mut TestAppContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        prefs::init_file(None, cx);
        let mut docks = Docks::saved("example", cx);
        assert_eq!(docks, BOTH);
        for (dock, after) in [
            (SpaceDock::Inspector, NAVIGATOR_ONLY),
            (SpaceDock::Navigator, NEITHER),
            (SpaceDock::Inspector, INSPECTOR_ONLY),
        ] {
            assert!(docks.switch("example", dock, docks, cx).is_ok());
            assert_eq!(docks, after);
            assert_eq!(Docks::saved("example", cx), after);
        }
        assert_eq!(Docks::saved("another", cx), BOTH, "each Space has its own");
    });
}

#[gpui_kit::test]
fn a_dock_the_window_holds_back_keeps_its_choice_and_says_why(cx: &mut TestAppContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        prefs::init_file(None, cx);
        let mut docks = BOTH;
        let held = docks.switch("example", SpaceDock::Inspector, NAVIGATOR_ONLY, cx);
        assert!(held.is_err());
        assert_eq!(docks, BOTH);
        assert_eq!(prefs::get(cx, "example.inspector"), None);
        // A held-back inspector does not stop the navigator's switch.
        let hidden = docks.switch("example", SpaceDock::Navigator, NAVIGATOR_ONLY, cx);
        assert!(hidden.is_ok());
        assert_eq!(docks, INSPECTOR_ONLY);
    });
}
