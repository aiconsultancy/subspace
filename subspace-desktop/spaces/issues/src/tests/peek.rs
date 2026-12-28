use super::{
    has, label, labelled,
    offline::{api, board_with_hub, offline_with, settle_board},
    render,
};
use crate::view::lanes::lead_id;
use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use serde_json::{Value, json};
use std::time::Duration;
use subspace_framework::client_test_support::Request;
use subspace_issues_core::test_support::row;

fn properties(row: &mut Value) {
    row["owner"] = subspace_issues_core::test_support::person("Rosa Fixture");
    row["summary"] = json!("Keep the fixture issue readable.");
    row["labels"] = json!([{"id":"label-a","name":"Verify","color":"#6C8EEF","state":"active"}]);
    row["milestoneId"] = json!("milestone-1");
}

fn serve(request: &Request) -> Option<(u16, String)> {
    let path = &request.path;
    let value = if path.contains("issues/groups") && !path.contains("limitPerGroup=0") {
        let mut grouped = api(path, &Default::default());
        let mut tracker = row("1", "Fixture tracker");
        tracker["type"] = json!("tracker");
        let mut issue = row("2", "Fixture issue");
        properties(&mut tracker);
        properties(&mut issue);
        grouped["groups"][0]["items"] = json!([tracker, issue]);
        grouped["groups"][0]["nextCursor"] = Value::Null;
        grouped
    } else if path.ends_with("/issues/SUB-2") {
        let mut issue = api(path, &Default::default());
        properties(&mut issue);
        issue["createdBy"] = subspace_issues_core::test_support::person("Lee Fixture");
        let mut related = row("1", "Fixture tracker");
        related["kind"] = json!("relatedTo");
        issue["relations"]["items"] = json!([related]);
        issue
    } else if path.contains("/milestones?") {
        json!({"items":[{"id":"milestone-1","name":"First delivery"}],"nextCursor":null})
    } else {
        return None;
    };
    Some((200, value.to_string()))
}

#[gpui_kit::test]
fn the_list_shows_shared_properties_and_reads_only_the_settled_selection(cx: &mut TestAppContext) {
    let fixture = offline_with(serve);
    let (board, cx) = board_with_hub(&fixture, cx);
    settle_board(&board, cx, |board| board.issue("issue:2").is_some());
    render(cx);

    for (id, kind) in [("issue:1", "Tracker"), ("issue:2", "Issue")] {
        cx.update(|window, cx| crate::tests::click_id_current(window, lead_id(id), cx));
        render(cx);
        assert!(labelled(cx, &format!("Type: {kind}")));
        assert_eq!(
            label(cx, "issue-property:Owner").as_deref(),
            Some("Owner: Rosa Fixture")
        );
        assert!(has(cx, "issue-property-labels"));
        assert!(has(cx, "issue-label:label-a"));
        assert!(labelled(cx, "Keep the fixture issue readable."));
        assert!(!has(cx, "issue-property-edit:Owner"));
        cx.update(|window, _| {
            let title = window.find("issues-peek-title").bounds();
            let properties = window.find("issue-properties").bounds();
            let summary = window.find("issues-peek-summary").bounds();
            assert!(title.bottom() <= summary.top() && summary.bottom() <= properties.top());
        });
    }

    cx.run_until_parked();
    cx.executor().advance_clock(Duration::from_millis(200));
    settle_board(&board, cx, |board| {
        board
            .peek
            .as_ref()
            .is_some_and(|read| read.result.is_some())
    });
    render(cx);
    assert_eq!(
        label(cx, "workspace-inspector-title").as_deref(),
        Some("SUB-2")
    );
    assert!(labelled(cx, "Milestone: First delivery"));
    assert!(labelled(cx, "Created by: Lee Fixture"));
    assert!(has(cx, "issue-relation:relatedTo:1"));
    assert!(!has(cx, "issues-detail"));
    let reads = fixture.mock.requests();
    assert!(
        !reads
            .iter()
            .any(|read| read.path.ends_with("/issues/SUB-1"))
    );
}
