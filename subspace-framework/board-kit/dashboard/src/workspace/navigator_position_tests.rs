//! With the navigator at the top, the workspace has no side column: the
//! navigator is one strip of independently toggleable destinations above
//! the panes, flat whatever its rows' indent, lined up with the strip height.

use std::cell::Cell;
use std::rc::Rc;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Context, Entity, InteractiveElement as _, IntoElement, KeyBinding, ParentElement as _, Render,
    Role, Styled as _, TestAppContext, TestSupportExt as _, VisualTestContext, Window, div, px,
};
use subspace_lucide::IconName;

use super::navigator_position::{set_top, top};
use super::{NavRow, Navigator, Pane, Workspace, strip_height};
use crate::overflow_toolbar::OverflowUnit;
use crate::row_menu::GroupedMenu;
use crate::tabs::{TabSpec, pane_tab_bar, tab};
use crate::{Activate, DASHBOARD_CONTEXT};

#[path = "navigator_position_focus_tests.rs"]
mod focus_tests;

const VIEWS: [(&str, &str); 3] = [("view-a", "Alpha"), ("view-b", "Beta"), ("view-c", "Gamma")];

/// A workspace whose navigator has a section, three views (the third
/// indented under the second, as a tree would be) and a header action. A
/// click on a view chooses it.
struct Shell {
    chosen: Rc<Cell<usize>>,
    width: Rc<Cell<f32>>,
    added: Rc<Cell<usize>>,
    side_only: bool,
    wide_first: Option<Rc<Cell<bool>>>,
    action_focus: Option<gpui_kit::FocusHandle>,
}

impl Shell {
    fn rows(&self) -> Vec<NavRow> {
        VIEWS
            .iter()
            .enumerate()
            .map(|(index, (key, label))| {
                let chosen = self.chosen.clone();
                let label = if index == 0 && self.wide_first.as_ref().is_some_and(|wide| wide.get())
                {
                    format!("{label} {}", "a very wide destination ".repeat(24))
                } else {
                    (*label).to_owned()
                };
                NavRow::new(*key, label)
                    .count("3")
                    .indent(u8::from(index == 2))
                    .selected(self.chosen.get() == index)
                    .on_click(move |_, _, _| chosen.set(index))
            })
            .collect()
    }
}

impl Render for Shell {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let tabs = pane_tab_bar("top-tabs")
            .selected_index(0)
            .child(tab(TabSpec::new("Runs", IconName::ListChecks)));
        let rows = self.rows();
        let added = self.added.clone();
        let rich_row = NavRow::new("rich-row", "Rich")
            .leading(div().id("rich-leading").test_support().w(px(4.)).h(px(4.)))
            .trailing(div().id("rich-trailing").test_support().w(px(4.)).h(px(4.)))
            .menu(|_, _| GroupedMenu::new());
        let navigator = Navigator::new("Runs")
            .section("Views")
            .rows(rows)
            .row(rich_row)
            .overflow_action(OverflowUnit::icon_button(
                "top-new-view",
                IconName::Plus,
                "New view",
                move |_, _| added.set(added.get() + 1),
            ))
            .action(
                div()
                    .id("top-action")
                    .test_support()
                    .when_some(self.action_focus.clone(), |action, focus| {
                        action.track_focus(&focus)
                    })
                    .w(px(20.))
                    .h(px(20.)),
            );
        let navigator = if self.side_only {
            navigator.side_only()
        } else {
            navigator
        };
        let workspace = Workspace::new("top-workspace");
        let workspace = if self.side_only {
            workspace.side_navigator()
        } else {
            workspace
        };
        div()
            .key_context(DASHBOARD_CONTEXT)
            .w(px(self.width.get()))
            .h(px(600.))
            .child(
                workspace
                    .navigator(navigator)
                    .pane(Pane::new("top-pane").tabs(tabs).child(div().size_full())),
            )
    }
}

fn mount(cx: &mut TestAppContext) -> (Rc<Cell<usize>>, Rc<Cell<usize>>, &mut VisualTestContext) {
    mount_at(cx, 1000.)
}

fn mount_at(
    cx: &mut TestAppContext,
    width: f32,
) -> (Rc<Cell<usize>>, Rc<Cell<usize>>, &mut VisualTestContext) {
    mount_position(cx, width, true)
}

fn mount_position(
    cx: &mut TestAppContext,
    width: f32,
    at_top: bool,
) -> (Rc<Cell<usize>>, Rc<Cell<usize>>, &mut VisualTestContext) {
    mount_selected_with_side(cx, width, at_top, 0, false)
}

fn mount_selected(
    cx: &mut TestAppContext,
    width: f32,
    at_top: bool,
    selected: usize,
) -> (Rc<Cell<usize>>, Rc<Cell<usize>>, &mut VisualTestContext) {
    mount_selected_with_side(cx, width, at_top, selected, false)
}

fn mount_selected_with_side(
    cx: &mut TestAppContext,
    width: f32,
    at_top: bool,
    selected: usize,
    side_only: bool,
) -> (Rc<Cell<usize>>, Rc<Cell<usize>>, &mut VisualTestContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        crate::prefs::init_file(None, cx);
        cx.bind_keys([KeyBinding::new("enter", Activate, Some(DASHBOARD_CONTEXT))]);
        set_top(at_top, cx);
    });
    let chosen = Rc::new(Cell::new(selected));
    let shared = chosen.clone();
    let added = Rc::new(Cell::new(0));
    let shared_added = added.clone();
    let width = Rc::new(Cell::new(width));
    let shared_width = width.clone();
    let (_, cx) = cx.add_window_view(move |_, _| Shell {
        chosen: shared,
        width: shared_width,
        added: shared_added,
        side_only,
        action_focus: None,
        wide_first: None,
    });
    draw(cx);
    (chosen, added, cx)
}

fn mount_resizable(cx: &mut TestAppContext) -> (Entity<Shell>, &mut VisualTestContext) {
    let action_focus = cx.update(|cx| {
        gpui_kit::init(cx);
        crate::prefs::init_file(None, cx);
        cx.bind_keys([KeyBinding::new("enter", Activate, Some(DASHBOARD_CONTEXT))]);
        set_top(true, cx);
        cx.focus_handle().tab_stop(true)
    });
    let (chosen, added, width) = (
        Rc::new(Cell::new(2)),
        Rc::new(Cell::new(0)),
        Rc::new(Cell::new(1000.)),
    );
    let (chosen, added, width) = (chosen.clone(), added.clone(), width.clone());
    let (root, cx) = cx.add_window_view(move |_, _| Shell {
        chosen,
        width,
        added,
        side_only: false,
        action_focus: Some(action_focus),
        wide_first: None,
    });
    draw(cx);
    (root, cx)
}

fn mount_content_overflow(
    cx: &mut TestAppContext,
) -> (Entity<Shell>, Rc<Cell<bool>>, &mut VisualTestContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        crate::prefs::init_file(None, cx);
        set_top(true, cx);
    });
    let wide_first = Rc::new(Cell::new(false));
    let shared_wide_first = wide_first.clone();
    let (root, cx) = cx.add_window_view(move |_, _| Shell {
        chosen: Rc::new(Cell::new(0)),
        width: Rc::new(Cell::new(410.)),
        added: Rc::new(Cell::new(0)),
        side_only: false,
        wide_first: Some(shared_wide_first),
        action_focus: None,
    });
    draw(cx);
    (root, wide_first, cx)
}

fn draw(cx: &mut VisualTestContext) {
    for _ in 0..3 {
        cx.update(|window, cx| window.render_frame(cx));
        cx.run_until_parked();
    }
}

#[gpui_kit::test]
fn the_side_is_the_default(cx: &mut TestAppContext) {
    cx.update(|cx| {
        crate::prefs::init_file(None, cx);
        assert!(!top(cx));
    });
}

#[gpui_kit::test]
fn the_side_keeps_tree_rows_and_header_actions_inline(cx: &mut TestAppContext) {
    let (_, _, cx) = mount_position(cx, 1000., false);
    cx.update(|window, _| {
        assert!(window.try_find("workspace-navigator-slot").is_some());
        assert_eq!(
            window.find("workspace-navigator-body").role(),
            Some(Role::Tree)
        );
        assert_eq!(window.find("view-a").role(), Some(Role::TreeItem));
        assert!(window.try_find("top-new-view").is_some());
        assert!(
            window.try_find("overflow-toolbar-button").is_none(),
            "the side navigator does not add an overflow control"
        );
    });
}

#[gpui_kit::test]
fn a_custom_navigator_can_stay_in_the_side_dock_when_top_is_selected(cx: &mut TestAppContext) {
    let (_, _, cx) = mount_selected_with_side(cx, 1000., true, 0, true);
    cx.update(|window, _| {
        assert!(window.find("workspace-navigator-slot").visible());
        assert_eq!(
            window.find("workspace-navigator-body").role(),
            Some(Role::Tree)
        );
        assert!(window.find("workspace-navigator-title").visible());
        assert!(window.try_find("workspace-navigator-strip").is_none());
    });
}

#[gpui_kit::test]
fn the_top_draws_a_destination_row_above_the_panes_and_no_side_column(cx: &mut TestAppContext) {
    let (_, _, cx) = mount(cx);
    cx.update(|window, cx| {
        assert!(window.try_find("workspace-navigator-slot").is_none());
        let group = window.find("workspace-navigator-body");
        assert_eq!(group.role(), Some(Role::Group));
        assert_eq!(group.label(), Some("Runs"));
        for (index, (key, label)) in VIEWS.iter().enumerate() {
            let view = window.find(*key);
            assert_eq!(view.role(), Some(Role::Button));
            assert_eq!(view.label(), Some(*label));
            assert_eq!(view.checked(), Some(index == 0));
        }
        assert!(window.try_find("workspace-navigator-title").is_none());
        let strip = window.find("workspace-navigator").bounds();
        assert_eq!(strip.size.height, strip_height(window, cx));
        let tabs = window.find("workspace-tab-strip").bounds();
        assert!(
            tabs.top() >= strip.bottom(),
            "the strip sits above the pane"
        );
        assert_eq!(strip.size.width, px(1000.), "the strip spans the panes");
        assert!(
            window.try_find("overflow-toolbar-button").is_none(),
            "wide rows and the plus action remain inline"
        );
        assert!(window.try_find("rich-leading").is_some());
        assert!(window.try_find("rich-trailing").is_some());
    });
}

#[path = "navigator_position_footer_tests.rs"]
mod footer_tests;
