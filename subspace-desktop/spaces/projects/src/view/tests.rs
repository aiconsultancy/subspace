mod inspector;
mod milestone_preview;
mod navigator;
mod open_documents;
mod recent;
mod toolbar;

use gpui_kit::base::TextSelectionLayer;
use gpui_kit::component::h_flex;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    AppContext as _, Bounds, Context, Entity, IntoElement, ParentElement as _, Pixels, Render,
    Styled as _, TestAppContext, VisualTestContext, Window, WindowBounds, WindowOptions, div, px,
    size,
};
use subspace_framework::dashboard::icon_button::IconButtonSize;
use subspace_framework::dashboard::{
    Dashboard,
    workspace::{PANE_MIN_WIDTH_PX, READING_WIDTH_PX},
};

use crate::milestone_page::Detail;
use crate::{ProjectSection, Projects, Record};

#[gpui_kit::test]
fn overview_and_milestones_center_the_issues_reading_width(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    for width in [1440., 880.] {
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                Default::default(),
                size(px(width), px(800.)),
            ))),
            ..Default::default()
        };
        let opening = cx.update(|cx| {
            gpui_kit::open_window(options, cx, |window, cx| {
                cx.new(|cx| Projects::new(window, cx))
            })
        });
        let (window, board) = cx.foreground_executor().block_test(opening).unwrap();
        let view = VisualTestContext::from_window(window, cx).into_mut();
        for section in [ProjectSection::Overview, ProjectSection::Milestones] {
            board.update(view, |board, cx| {
                board.section = section;
                cx.notify();
            });
            view.update(|window, cx| {
                window.render_frame(cx);
                let pane = window.find("workspace-pane").bounds();
                let column = window.find("projects-record-column").bounds();
                let expected = pane.size.width.min(px(READING_WIDTH_PX));
                assert!((column.size.width - expected).abs() <= px(1.));
                assert!(
                    ((column.left() - pane.left()) - (pane.right() - column.right())).abs()
                        <= px(1.)
                );
            });
        }
    }
}

/// Each leading control's id and its entry in the overflow menu, with the
/// evidence filters while Project evidence shows.
const LEADING: [(&str, &str); 3] = [
    ("projects-initiative-button", "Initiative: Design Studio…"),
    ("project-evidence-group-by", "Tracker"),
    ("project-evidence-state", "All states"),
];

/// A window with room for the pane and both docks.
const WIDE_PX: f32 = 1200.;
/// What the shell draws beside the Space while Chat is closed.
const NO_PANEL: f32 = 0.;
const LEADING_SIDE: &str = "workspace-toolbar-leading";
const TRAILING_SIDE: &str = "workspace-toolbar-trailing";

/// What the pane shows in a narrow test.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Page {
    /// A milestone's page, so Back has a fixed place before the other controls.
    Milestone,
    /// A writable project's overview, so Edit project is there too.
    Overview,
    /// A writable project's milestones, so New milestone, the Space's main
    /// action, is there too.
    Milestones,
}

/// Projects in a pane at its least width showing `page`, at icon-button
/// size `buttons`. The window holds both docks back.
pub(crate) fn narrow(
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Projects>, &mut VisualTestContext) {
    open(PANE_MIN_WIDTH_PX, NO_PANEL, buttons, page, cx).1
}

/// The same in a window with room for both docks.
pub(crate) fn wide(
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Projects>, &mut VisualTestContext) {
    open(WIDE_PX, NO_PANEL, buttons, page, cx).1
}

/// The app's window: the Space, and a panel such as Chat that takes its width
/// first.
struct Shell {
    board: Entity<Projects>,
    beside: f32,
}

impl Render for Shell {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let space = div().flex_1().min_w_0().h_full().child(self.board.clone());
        let panel = div().flex_shrink_0().w(px(self.beside)).h_full();
        h_flex()
            .size_full()
            .child(TextSelectionLayer)
            .child(space)
            .child(panel)
    }
}

/// Projects in a window `width` wide with a panel `beside` it.
fn open(
    width: f32,
    beside: f32,
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Shell>, (Entity<Projects>, &mut VisualTestContext)) {
    cx.update(gpui_kit::init);
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds::new(
            Default::default(),
            size(px(width), px(600.)),
        ))),
        ..Default::default()
    };
    let opening = cx.update(|cx| {
        buttons.apply(cx);
        gpui_kit::open_window(options, cx, move |window, cx| {
            let board = cx.new(|cx| Projects::new(window, cx));
            cx.new(|_| Shell { board, beside })
        })
    });
    let (window, shell) = cx.foreground_executor().block_test(opening).unwrap();
    let view = VisualTestContext::from_window(window, cx).into_mut();
    let board = shell.read_with(view, |shell, _| shell.board.clone());
    board.update(view, |board, cx| {
        let initiative = serde_json::from_value(serde_json::json!({
            "id": "initiative-design", "name": "Design Studio", "channels": ""
        }))
        .unwrap();
        board.initiatives.update(cx, |catalog, cx| {
            catalog.set_memberships_for_test(Some("ada".into()), Ok(vec![initiative]), cx);
        });
    });
    // Picking up the initiative clears the selection, so select afterwards.
    view.run_until_parked();
    board.update(view, |board, cx| {
        board.selected = Some("project-sub".into());
        board.evidence.seed_for_test(
            serde_json::from_value(serde_json::json!({
                "summary": {"issuesWithEvidence":0, "entries":0, "completedWithoutEvidence":0},
                "groups":[], "items":[], "nextCursor":null
            }))
            .unwrap(),
        );
        match page {
            Page::Milestone => {
                board.section = ProjectSection::Milestones;
                board.milestone_pages.detail = Some(Detail {
                    milestone: "milestone-first".into(),
                });
            }
            Page::Overview => {
                board.section = ProjectSection::Overview;
                board.record = Some(Ok(writable_record()));
            }
            Page::Milestones => {
                board.section = ProjectSection::Milestones;
                board.record = Some(Ok(writable_record()));
            }
        }
        cx.notify();
    });
    settle(view);
    (shell, (board, view))
}

/// A project the person may edit, in the selected initiative.
pub(crate) fn writable_record() -> Record {
    let project = serde_json::from_value(serde_json::json!({
        "id": "project-sub", "key": "SUB", "name": "Subspace fixture",
        "leadName": null, "status": "started", "health": null, "priority": 2,
        "startDate": null, "targetDate": null, "description": null,
        "archived": false, "initiativeId": "initiative-design",
        "initiative": null, "version": 1
    }))
    .unwrap();
    Record {
        project,
        milestones: Ok(Vec::new()),
        update: Ok(None),
    }
}

pub(crate) fn settle(view: &mut VisualTestContext) {
    for _ in 0..6 {
        view.update(|window, cx| window.render_frame(cx));
        view.run_until_parked();
    }
}

/// The entries of the open overflow menu.
fn menu_labels(window: &mut gpui_kit::Window) -> Vec<String> {
    let menu = window.within("popup-menu");
    (0usize..16)
        .filter_map(|index| menu.try_find(index))
        .filter_map(|item| item.label().map(|label| label.to_string()))
        .collect()
}

/// Chooses `section` in the toolbar's view menu.
pub(crate) fn choose_view(section: ProjectSection, view: &mut VisualTestContext) {
    let index = ProjectSection::ALL.iter().position(|item| *item == section);
    view.update(|window, cx| window.click("projects-view-button", cx));
    settle(view);
    view.update(|window, cx| window.click(("menu-option", index.unwrap()), cx));
    settle(view);
}

/// Opens the leading side's overflow menu and chooses `entry` in it.
pub(crate) fn choose(entry: &str, view: &mut VisualTestContext) {
    view.update(|window, cx| {
        window
            .within(LEADING_SIDE)
            .click("overflow-toolbar-button", cx);
        let menu = window.within("popup-menu");
        let index = (0usize..16)
            .find(|index| {
                menu.try_find(*index)
                    .is_some_and(|item| item.label().is_some_and(|label| label == entry))
            })
            .unwrap_or_else(|| panic!("{entry} is in the overflow menu"));
        window.within("popup-menu").click(index, cx);
    });
    settle(view);
}

/// Checks that each of `controls`, an id and its overflow menu entry, is
/// wholly inside the toolbar's `side` or listed in that side's overflow
/// menu, and returns the entries of those in the menu.
pub(crate) fn reachable(
    side: &'static str,
    controls: &[(&'static str, &'static str)],
    cx: &mut VisualTestContext,
) -> Vec<&'static str> {
    cx.update(|window, cx| {
        let pane = window.find("workspace-pane").bounds();
        assert!(pane.size.width <= px(PANE_MIN_WIDTH_PX + 1.), "{pane:?}");
        let area = window.find(side).bounds();
        let inside = |part: Bounds<Pixels>| {
            part.left() >= area.left()
                && part.right() <= area.right()
                && part.top() >= area.top()
                && part.bottom() <= area.bottom()
        };
        let mut hidden = Vec::new();
        for (id, entry) in controls {
            match window.try_find(*id) {
                Some(control) => {
                    let bounds = control.bounds();
                    assert!(control.visible(), "{id}");
                    assert!(inside(bounds), "{id} at {bounds:?} in {side} {area:?}");
                }
                None => hidden.push(*entry),
            }
        }
        if !hidden.is_empty() {
            let chevron = window.within(side).find("overflow-toolbar-button").bounds();
            assert!(
                inside(chevron),
                "{side}'s menu button {chevron:?} in {area:?}"
            );
            window.within(side).click("overflow-toolbar-button", cx);
            let labels = menu_labels(window);
            for entry in &hidden {
                assert!(
                    labels.iter().any(|label| label == entry),
                    "{entry} in {side}'s {labels:?}"
                );
            }
            window.within(side).click("overflow-toolbar-button", cx);
        }
        hidden
    })
}
