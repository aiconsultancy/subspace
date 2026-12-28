//! Fixture and selectors shared by the property-details editing tests.

use gpui_kit::{ElementId, Entity, SharedString, TestAppContext, VisualTestContext};
use serde_json::json;

use super::{board_with_hub, issue, offline_with, settle_board};

pub(super) fn opened(
    cx: &mut TestAppContext,
) -> (
    super::Offline,
    Entity<crate::Issues>,
    &mut VisualTestContext,
) {
    let fixture = offline_with(
        |r| match (r.method.as_str(), r.path.split('?').next().unwrap()) {
            ("PATCH", "/api/v1/issues/2") => Some((200, issue("Original", 2))),
            ("GET", "/api/v1/issues/SUB-2" | "/api/v1/issues/2") => {
                Some((200, issue("Original", 1)))
            }
            ("GET", "/api/v1/issues/SUB-3") => {
                let mut archived: serde_json::Value =
                    serde_json::from_str(&issue("Archived", 1)).unwrap();
                archived["archivedAt"] = json!("2026-11-01T00:00:00Z");
                Some((200, archived.to_string()))
            }
            ("GET", "/api/v1/projects/SUB/milestones") => Some((
                200,
                json!({"items":[{"id":"milestone-1","name":"First delivery"}],"nextCursor":null})
                    .to_string(),
            )),
            ("GET", "/api/v1/issue-cycles") => Some((
                200,
                json!({"items":[{"id":"cycle-1","number":1,"state":"current"}],"nextCursor":null})
                    .to_string(),
            )),
            _ => None,
        },
    );
    let (board, cx) = board_with_hub(&fixture, cx);
    settle_board(&board, cx, |b| b.can_create_issue());
    super::open_page(&board, cx);
    (fixture, board, cx)
}

pub(super) fn priority_value() -> String {
    let key = SharedString::from("issue-property-value:Priority");
    let text = ElementId::from(format!("{key:?}:selectable"));
    format!("plain-menu-{text:?}")
}
