//! A synthetic board and list fixture for the interaction tests.

use gpui_kit::AppContext as _;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Bounds, Entity, TestAppContext, VisualTestContext, WindowBounds, WindowOptions, px, size,
};
use serde_json::json;
use subspace_framework::dashboard::Dashboard as _;
use subspace_issues_core::listing::{IssueGroup, More};
use subspace_issues_core::scope::Access;
use subspace_issues_core::test_support::{issue, person};

use super::render;
use crate::Issues;
use crate::model::{ProjectScope, StateKind, Tab};

/// Stores groups as a settled list read of the list the board follows,
/// adopted through the same transition as a hub snapshot.
pub(crate) fn show_groups(
    board: &mut Issues,
    groups: Vec<IssueGroup>,
    cx: &mut gpui_kit::Context<Issues>,
) {
    let list = subspace_issues_core::test_support::list_snapshot(&board.listing, groups);
    board.apply_list(list, cx);
}

/// The design's capture size.
pub(crate) const WIDTH: f32 = 1440.;
const HEIGHT: f32 = 900.;

/// The board in a 1440 × 900 window, with the shared and board keys bound.
pub(crate) fn mount(cx: &mut TestAppContext) -> (Entity<Issues>, &mut VisualTestContext) {
    mount_at(cx, WIDTH)
}

pub(crate) fn mount_at(
    cx: &mut TestAppContext,
    width: f32,
) -> (Entity<Issues>, &mut VisualTestContext) {
    mount_with_tab(cx, width, Some(Tab::Active))
}

pub(crate) fn mount_with_tab(
    cx: &mut TestAppContext,
    width: f32,
    tab: Option<Tab>,
) -> (Entity<Issues>, &mut VisualTestContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        subspace_framework::dashboard::prefs::init_file(None, cx);
        if let Some(tab) = tab {
            subspace_framework::dashboard::prefs::set(cx, "issues.tab", tab.key());
        }
        subspace_framework::dashboard::bind_keys(cx);
        Issues::bind_keys(cx);
    });
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds::new(
            Default::default(),
            size(px(width), px(HEIGHT)),
        ))),
        ..Default::default()
    };
    let opening = cx.update(|cx| {
        gpui_kit::open_window(options, cx, |window, cx| {
            cx.new(|cx| Issues::new(window, cx))
        })
    });
    let (window, board) = cx.foreground_executor().block_test(opening).unwrap();
    let cx = VisualTestContext::from_window(window, cx).into_mut();
    cx.update(|window, cx| {
        window.activate_window();
        board.update(cx, |board, cx| {
            board.focus.focus(window, cx);
            board.activate(window, cx);
        });
        window.render_frame(cx);
    });
    (board, cx)
}

/// A synthetic connected identity.
pub(crate) fn connected() -> Access {
    Access::Ready {
        display_name: "Ada Fixture".into(),
    }
}

/// The design's `list` fixture: In Progress and Todo on the Active tab,
/// and a folded Done group.
pub(crate) fn design_groups() -> Vec<IssueGroup> {
    let tracker = json!({
        "type": "tracker",
        "priority": 0,
        "progress": {"done": 31, "total": 52, "canceled": 0, "duplicate": 0, "sample": [], "hasMore": true},
        "project": {"id": "project-1", "name": "Sample Tracking"},
        "assignee": person("Jo Fixture"),
    });
    let labelled = json!({
        "priority": 1,
        "labels": [
            {"id": "label-1", "name": "Needs owner", "color": "#f2994a", "state": "active"},
            {"id": "label-2", "name": "Feature", "color": "#4cb782", "state": "active"},
        ],
        "project": {"id": "project-2", "name": "Pilot Go Live"},
        "dueDate": "2026-12-17",
        "assignee": person("Jo Fixture"),
    });
    vec![
        IssueGroup {
            index: 0,
            key: "state-started".into(),
            name: "In Progress".into(),
            kind: StateKind::Started,
            total: Some(2),
            rows: vec![
                issue(
                    "SUB-955",
                    "Tracker: Feature module — Sample Tracking",
                    ("In Progress", "started"),
                    tracker,
                ),
                issue(
                    "SUB-1540",
                    "Day 1 blocker: confirmed sample booking refuses timing and fee amendments",
                    ("In Progress", "started"),
                    json!({"priority": 4}),
                ),
            ],
            more: More::None,
        },
        IssueGroup {
            index: 1,
            key: "state-todo".into(),
            name: "Todo".into(),
            kind: StateKind::Unstarted,
            total: Some(30),
            rows: vec![issue(
                "SUB-1141",
                "Design Contacts and link people when they join the sample org",
                ("Todo", "unstarted"),
                labelled,
            )],
            more: More::Available,
        },
        IssueGroup {
            index: 2,
            key: "state-done".into(),
            name: "Done".into(),
            kind: StateKind::Completed,
            total: Some(12),
            rows: Vec::new(),
            more: More::Unread,
        },
    ]
}

/// The board signed in, with the design's list read.
pub(crate) fn listed(cx: &mut TestAppContext) -> (Entity<Issues>, &mut VisualTestContext) {
    listed_at(cx, WIDTH)
}

/// The design's list in a window `width` wide.
pub(crate) fn listed_at(
    cx: &mut TestAppContext,
    width: f32,
) -> (Entity<Issues>, &mut VisualTestContext) {
    let (board, cx) = mount_at(cx, width);
    board.update(cx, |board, cx| {
        board.set_projects(
            vec![subspace_issues_core::test_support::project(
                "SUB", "Subspace", false,
            )],
            cx,
        );
        board.set_access(connected(), cx);
        board.set_project(ProjectScope::Project("SUB".into()), cx);
        show_groups(board, design_groups(), cx);
    });
    render(cx);
    (board, cx)
}
