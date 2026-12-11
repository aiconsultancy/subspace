//! Notification rows: list items that say which is selected, a click that
//! reaches the board, a check box that chooses without the row's click, a
//! menu that selects without the click, and a group heading that folds by
//! pointer or keyboard and takes focus only from the keyboard.

use std::cell::RefCell;
use std::rc::Rc;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Context, IntoElement, ParentElement as _, Render, Role, Styled as _, TestAppContext,
    VisualTestContext, Window, div,
};
use subspace_lucide::IconName;

use super::{NotificationGroup, NotificationRow, Sender};

type Events = Rc<RefCell<Vec<&'static str>>>;

struct Inbox {
    events: Events,
    folded: bool,
}

impl Render for Inbox {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let toggle = self.events.clone();
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                NotificationGroup::new("group-today", "Today", 2)
                    .folded(self.folded)
                    .on_toggle(move |_, _, _| toggle.borrow_mut().push("fold")),
            )
            .child(self.row("row-a", "Draft the release checklist", true))
            .child(self.row("row-b", "Tidy the settings copy", false))
    }
}

impl Inbox {
    fn row(&self, key: &'static str, title: &'static str, selected: bool) -> NotificationRow {
        let clicks = self.events.clone();
        let checks = self.events.clone();
        let menu_selects = self.events.clone();
        NotificationRow::new(key, title)
            .sender(if selected {
                Sender::Person("Grace Fixture".into())
            } else {
                Sender::Agent("Orbit Fixture".into())
            })
            .time("09:41")
            .unread(selected)
            .kind(IconName::AtSign, selected)
            .reference("EXA-12")
            .body("Grace Fixture mentioned you.")
            .selected(selected)
            .on_click(move |_, _, _| clicks.borrow_mut().push(key))
            .on_check(move |_, _, _| checks.borrow_mut().push("check"))
            .on_menu_select(move |_, _| menu_selects.borrow_mut().push("menu select"))
            .menu(|_, _| crate::row_menu::GroupedMenu::new())
    }
}

fn mount(cx: &mut TestAppContext, folded: bool) -> (Events, &mut VisualTestContext) {
    cx.update(gpui_kit::init);
    let events = Events::default();
    let shown = events.clone();
    let (_, cx) = cx.add_window_view(move |_, _| Inbox {
        events: shown,
        folded,
    });
    cx.update(|window, cx| window.render_frame(cx));
    (events, cx)
}

#[gpui_kit::test]
fn rows_are_list_items_that_say_which_is_selected(cx: &mut TestAppContext) {
    let (_, cx) = mount(cx, false);
    cx.update(|window, _| {
        let first = window.find("row-a");
        assert_eq!(first.role(), Some(Role::ListItem));
        assert_eq!(first.label(), Some("Draft the release checklist"));
        assert_eq!(first.selected(), Some(true));
        assert_eq!(window.find("row-b").selected(), Some(false));
        assert_eq!(window.find("row-a:check").role(), Some(Role::CheckBox));
    });
}

#[gpui_kit::test]
fn a_click_reaches_the_board_and_the_check_box_chooses_without_it(cx: &mut TestAppContext) {
    let (events, cx) = mount(cx, false);
    cx.update(|window, cx| {
        window.click("row-b", cx);
        window.click("row-b:check", cx);
        assert_eq!(*events.borrow(), vec!["row-b", "check"]);
    });
}

#[gpui_kit::test]
fn a_menu_on_a_row_outside_the_selection_selects_it_without_its_click(cx: &mut TestAppContext) {
    let (events, cx) = mount(cx, false);
    cx.update(|window, cx| window.right_click("row-b", cx));
    cx.update(|window, cx| window.right_click("row-a", cx));
    assert_eq!(
        *events.borrow(),
        vec!["menu select"],
        "row-a is selected already"
    );
}

#[gpui_kit::test]
fn the_heading_is_a_disclosure_that_folds_on_a_click_enter_or_space(cx: &mut TestAppContext) {
    let (events, cx) = mount(cx, true);
    cx.update(|window, cx| {
        let heading = window.find("group-today");
        assert_eq!(heading.role(), Some(Role::Button));
        assert_eq!(heading.label(), Some("Today, 2, folded"));
        assert_eq!(heading.expanded(), Some(false));
        window.click("group-today", cx);
        assert_eq!(
            window.find("group-today").focused(),
            Some(false),
            "a click leaves the focus where it was"
        );
        // Tab brings the focus here, for the keys.
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find("group-today").focused(), Some(true));
    });
    cx.update(|window, cx| {
        for key in ["enter", "space", "shift-enter"] {
            window.press(key, cx);
        }
    });
    assert_eq!(
        *events.borrow(),
        vec!["fold", "fold", "fold"],
        "not Shift+Enter"
    );
}
