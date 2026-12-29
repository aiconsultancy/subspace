//! The Projects Space mounted in a test window, ready for state and layout checks.

use gpui_kit::base::TextSelectionLayer;
use gpui_kit::component::h_flex;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render, Styled as _,
    TestAppContext, VisualTestContext, Window, div, px, size,
};
use subspace_framework::dashboard::Dashboard as _;
use subspace_framework::dashboard::icon_button::IconButtonSize;
use subspace_framework::dashboard::workspace::PANE_MIN_WIDTH_PX;

use crate::milestone_page::Detail;
use crate::{ProjectSection, Projects, Record};

/// Each leading control's id and its entry in the overflow menu, with the
/// evidence filters while Project evidence shows.
pub(crate) const LEADING: [(&str, &str); 3] = [
    ("projects-initiative-button", "Initiative: Design Studio…"),
    ("project-evidence-group-by", "Tracker"),
    ("project-evidence-state", "All states"),
];

/// A window with room for the pane and both docks.
const WIDE_PX: f32 = 1200.;
/// What the shell draws beside the Space while Chat is closed.
pub(crate) const NO_PANEL: f32 = 0.;
pub(crate) const LEADING_SIDE: &str = "workspace-toolbar-leading";
pub(crate) const TRAILING_SIDE: &str = "workspace-toolbar-trailing";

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
    let (board, view) = narrow_no_frame(buttons, page, cx);
    redraw(view);
    (board, view)
}

/// [`narrow`] before its first frame is drawn.
pub(crate) fn narrow_no_frame(
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Projects>, &mut VisualTestContext) {
    open_unpainted(PANE_MIN_WIDTH_PX, NO_PANEL, buttons, page, cx).1
}

/// The same in a window with room for both docks.
pub(crate) fn wide(
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Projects>, &mut VisualTestContext) {
    let (board, view) = wide_no_frame(buttons, page, cx);
    redraw(view);
    (board, view)
}

/// [`wide`] before its first frame is drawn.
pub(crate) fn wide_no_frame(
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Projects>, &mut VisualTestContext) {
    open_unpainted(WIDE_PX, NO_PANEL, buttons, page, cx).1
}

/// The app's window: the Space, and a panel such as Chat that takes its width
/// first.
pub(crate) struct Shell {
    board: Entity<Projects>,
    pub(crate) beside: f32,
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

/// Projects in a window `width` wide with a panel `beside` it, after its
/// reads settle and before its first frame is drawn.
pub(crate) fn open_no_frame(
    width: f32,
    beside: f32,
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Shell>, (Entity<Projects>, &mut VisualTestContext)) {
    open_unpainted(width, beside, buttons, page, cx)
}

fn open_unpainted(
    width: f32,
    beside: f32,
    buttons: IconButtonSize,
    page: Page,
    cx: &mut TestAppContext,
) -> (Entity<Shell>, (Entity<Projects>, &mut VisualTestContext)) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        buttons.apply(cx);
    });
    let built = std::rc::Rc::new(std::cell::RefCell::new(None));
    let captured = built.clone();
    let window = cx.open_window(size(px(width), px(600.)), move |window, root_cx| {
        let board = root_cx.new(|cx| Projects::new(window, cx));
        let shell = root_cx.new(|_| Shell {
            board: board.clone(),
            beside,
        });
        *captured.borrow_mut() = Some((board, shell.clone()));
        gpui_kit::base::Root::new(shell, window, root_cx)
    });
    let (board, shell) = built.borrow_mut().take().unwrap();
    let view = VisualTestContext::from_window(window.into(), cx).into_mut();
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
    view.run_until_parked();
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

/// Lets pending reads and tasks run. GPUI's test mode draws dirty windows
/// while it flushes their effects, so a notified window is already current.
pub(crate) fn settle(view: &mut VisualTestContext) {
    view.run_until_parked();
}

/// Lets pending tasks run and forces one frame, for state changed without a
/// notification.
pub(crate) fn redraw(view: &mut VisualTestContext) {
    view.run_until_parked();
    view.update(|window, cx| window.render_frame(cx));
}
