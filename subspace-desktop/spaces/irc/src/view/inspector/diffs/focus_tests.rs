use std::cell::Cell;
use std::rc::Rc;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    AppContext as _, Context, Entity, FocusHandle, InteractiveElement as _, IntoElement, Modifiers,
    MouseButton, ParentElement as _, Render, Styled as _, TestAppContext, VisualTestContext,
    Window, div, px,
};
use subspace_framework::dashboard::DashboardEvent;
use subspace_framework::dashboard::overflow_toolbar::OverflowToolbar;

use super::{checkout_unit, choices};
use crate::Irc;

const CONTROL: &str = "irc-crew-diffs";

struct Fixture {
    owner: Entity<Irc>,
    board_focus: FocusHandle,
    outside: FocusHandle,
    toolbar: Entity<OverflowToolbar>,
    width: f32,
}

impl Render for Fixture {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().track_focus(&self.board_focus).child(
            div()
                .track_focus(&self.outside)
                .w(px(self.width))
                .flex()
                .child(self.toolbar.clone()),
        )
    }
}

impl Fixture {
    fn set_checkout(&self, branch: &str, window: &mut Window, cx: &mut Context<Self>) {
        let mut feed = crate::live::tests::snapshot();
        let ship = feed.ships.get_mut("aurora-lark").unwrap();
        ship.crew_members[0].contexts = serde_json::from_value(serde_json::json!([
            {"project":"portal","git":{"branch":branch}},
            {"project":"server","git":{"branch":"main"}}
        ]))
        .unwrap();
        let ship = crate::live::ship::of(&feed, "aurora-lark").unwrap();
        let items = choices(&ship, "example", &crate::fixtures::channel("#example-ship"));
        let unit = checkout_unit(items, self.owner.downgrade(), self.board_focus.clone()).unwrap();
        self.owner.update(cx, |board, cx| {
            crate::toolbar::dismiss_changed_crew_diff(board, Some(&unit), window, cx);
        });
        self.toolbar
            .update(cx, |toolbar, cx| toolbar.set_units(vec![unit], cx));
    }
}

fn mount(cx: &mut TestAppContext) -> (Entity<Fixture>, &mut VisualTestContext) {
    cx.update(gpui_kit::init);
    let (fixture, cx) = cx.add_window_view(|window, cx| {
        let owner = cx.new(|cx| crate::view::new(window, cx));
        let toolbar = cx.new(|_| OverflowToolbar::new(Vec::new()));
        owner.update(cx, |board, _| board.toolbar = Some(toolbar.clone()));
        let fixture = Fixture {
            board_focus: owner.read(cx).focus.clone(),
            owner,
            outside: cx.focus_handle(),
            toolbar,
            width: 250.,
        };
        fixture.set_checkout("feature/previous", window, cx);
        fixture
    });
    settle(cx);
    (fixture, cx)
}

fn change_checkout(fixture: &Entity<Fixture>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        fixture.update(cx, |fixture, cx| {
            fixture.set_checkout("feature/next", window, cx)
        });
    });
}

fn settle(cx: &mut VisualTestContext) {
    for _ in 0..4 {
        cx.update(|window, cx| window.render_frame(cx));
        cx.run_until_parked();
    }
}

#[gpui_kit::test]
fn replacing_or_overflowing_the_inline_menu_hands_focus_back(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    let fallback = fixture.read_with(cx, |fixture, _| fixture.board_focus.clone());
    cx.update(|window, cx| {
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find(CONTROL).focused(), Some(true));
        window.press("enter", cx);
        window.press("down", cx);
        assert!(window.try_find("popup-menu").is_some());
    });
    change_checkout(&fixture, cx);
    settle(cx);
    cx.update(|window, cx| {
        assert!(window.try_find("popup-menu").is_none());
        assert!(fallback.is_focused(window));
        window.click(CONTROL, cx);
        assert!(window.try_find("popup-menu").is_some());
    });
    fixture.update(cx, |fixture, cx| {
        fixture.width = 60.;
        cx.notify();
    });
    settle(cx);
    cx.update(|window, cx| {
        assert!(window.try_find(CONTROL).is_none());
        assert!(window.try_find("popup-menu").is_none());
        assert!(fallback.is_focused(window));
        window.click("overflow-toolbar-button", cx);
        assert_eq!(
            window.find(0usize).label(),
            Some("View diff · Talon · portal · feature/next")
        );
    });
}

#[gpui_kit::test]
fn retiring_the_inline_trigger_preserves_focus_taken_elsewhere(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    let outside = fixture.read_with(cx, |fixture, _| fixture.outside.clone());
    cx.update(|window, cx| {
        window.click(CONTROL, cx);
        outside.focus(window, cx);
    });
    change_checkout(&fixture, cx);
    settle(cx);
    cx.update(|window, _| {
        assert!(window.try_find("popup-menu").is_none());
        assert!(outside.is_focused(window));
    });
}

#[gpui_kit::test]
fn replacing_an_overflow_choice_cancels_the_press_on_its_row(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    fixture.update(cx, |fixture, cx| {
        fixture.width = 60.;
        cx.notify();
    });
    settle(cx);
    let owner = fixture.read_with(cx, |fixture, _| fixture.owner.clone());
    let actions = Rc::new(Cell::new(0));
    let _subscription = cx.update(|_, cx| {
        let actions = actions.clone();
        cx.subscribe(&owner, move |_, _: &DashboardEvent, _| {
            actions.set(actions.get() + 1)
        })
    });
    let row = cx.update(|window, cx| {
        window.click("overflow-toolbar-button", cx);
        let row = window.find(0usize);
        assert_eq!(
            row.label(),
            Some("View diff · Talon · portal · feature/previous")
        );
        row.bounds().center()
    });
    cx.simulate_mouse_down(row, MouseButton::Left, Modifiers::default());
    cx.update(|window, _| assert!(window.try_find("popup-menu").is_some()));
    change_checkout(&fixture, cx);
    settle(cx);
    cx.simulate_mouse_up(row, MouseButton::Left, Modifiers::default());
    cx.run_until_parked();
    assert_eq!(actions.get(), 0);
    cx.update(|window, _| {
        assert!(window.try_find("popup-menu").is_none());
        assert_eq!(window.find("overflow-toolbar-button").focused(), Some(true));
    });
}
