use gpui_kit::{App, Context, FocusHandle};

use super::Viewer;
use crate::Issues;

pub(super) fn return_target(issues: &Issues, viewer: Viewer) -> FocusHandle {
    if viewer.source.is_issue_backed() {
        return viewer.return_to.unwrap_or_else(|| issues.focus.clone());
    }
    viewer
        .return_to
        .filter(|opener| {
            issues
                .media
                .evidence_focus
                .values()
                .any(|tile| tile == opener)
        })
        .unwrap_or_else(|| {
            if issues.has_issue_evidence_section() {
                issues.issue_evidence.focus.clone()
            } else {
                issues.focus.clone()
            }
        })
}

pub(super) fn restore_after_refresh(issues: &Issues, viewer: Viewer, cx: &mut Context<Issues>) {
    let window = viewer.window;
    let focus = return_target(issues, viewer);
    let owner = issues.weak.clone();
    let app: &mut App = cx;
    app.defer(move |cx| {
        _ = window.update(cx, |_, window, cx| {
            if owner
                .upgrade()
                .is_some_and(|issues| !issues.read(cx).media.is_open())
            {
                focus.focus(window, cx);
            }
        });
    });
}
