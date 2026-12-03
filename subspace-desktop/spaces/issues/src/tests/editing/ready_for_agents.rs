use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use serde_json::json;

use super::{board_with_hub, has, offline_with, patch_bodies, render, settle_board};

#[gpui_kit::test]
fn ready_for_agents_is_editable_in_properties_on_an_unassigned_issue(cx: &mut TestAppContext) {
    let fixture = offline_with(|request| {
        let (status, body) = super::issue_edit_route(request)?;
        let mut detail: serde_json::Value = serde_json::from_str(&body).unwrap();
        detail["readyForAgents"] = json!(request.method == "PATCH");
        Some((status, detail.to_string()))
    });
    let (board, cx) = board_with_hub(&fixture, cx);
    super::open_page(&board, cx);
    assert!(has(cx, "issue-property-edit:Ready for agents"));
    cx.update(|w, cx| w.click("issue-property-edit:Ready for agents", cx));
    super::properties::wait_for_option(cx, 1);
    cx.update(|w, cx| {
        w.input("Yes", cx);
        w.press("enter", cx);
    });
    render(cx);
    cx.update(|w, cx| w.click("issue-inline-save", cx));
    settle_board(&board, cx, |b| b.editor.is_none());
    assert_eq!(
        patch_bodies(&fixture),
        [json!({"version":1,"readyForAgents":true})]
    );
}
