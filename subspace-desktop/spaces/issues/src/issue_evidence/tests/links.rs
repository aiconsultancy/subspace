use std::{cell::Cell, rc::Rc};

use gpui_kit::{TestAppContext, point, px, test::TestWindowExt as _};
use serde_json::{Value, json};
use subspace_framework::dashboard::{SearchNavigation, full_text};

use crate::tests::{
    has,
    offline::{Offline, offline_with, settle_board},
    render,
};

use super::{PATH, entry, open, page, wait_for_evidence};

#[gpui_kit::test]
fn evidence_notes_open_tracker_links_and_refuse_search_links(cx: &mut TestAppContext) {
    let fixture = evidence_links();
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    let calls = Rc::new(Cell::new(0));
    cx.update(|window, cx| {
        let observed = calls.clone();
        cx.set_global(SearchNavigation(Rc::new(move |_, _, _| {
            observed.set(observed.get() + 1)
        })));
        window.click_at(
            "rich-menu-Name(\"issue-evidence-note:search\")",
            point(px(12.), px(8.)),
            cx,
        );
        assert_eq!(calls.get(), 0);
        window.click_at(
            "rich-menu-Name(\"issue-evidence-note:tracker\")",
            point(px(12.), px(8.)),
            cx,
        );
    });
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| issue.identifier() == "SUB-2")
            && board.issue_evidence_count() == Some(0)
    });
    wait_for_evidence(&board, cx);
    assert!(!has(cx, "issue-evidence-entry:tracker"));
    assert!(has(cx, "issue-evidence-add"));
}

fn evidence_links() -> Offline {
    let search = full_text::link(&full_text::Target {
        id: "fixture-result".into(),
        scope: full_text::Scope {
            app: "fixture".into(),
            board: "issues".into(),
            account: "fixture-account".into(),
            tenant: String::new(),
            endpoint: "https://example.com".into(),
        },
    });
    offline_with(move |request| {
        if request.path.split('?').next() != Some(PATH) {
            return None;
        }
        let host = request
            .headers
            .iter()
            .find(|(name, _)| name == "host")?
            .1
            .as_str();
        let mut tracker = entry("tracker", "Tracker", &[], 0);
        tracker["note"] = json!(format!(
            "[Open issue](http://{host}/api/v1/issues/SUB-2?profile=subspace-api)"
        ));
        let mut citation = entry("search", "Search citation", &[], 0);
        citation["note"] = json!(format!("[Open search]({search})"));
        Some((200, page(vec![citation, tracker]).to_string()))
    })
}

const MATCHED_PR: &str = "https://example.com/fixture/charts/pull/42";
const OTHER_PR: &str = "https://example.org/fixture/charts/pull/42";

fn linked_pr() -> Value {
    json!({
        "id":"pr-fixture","repository":{"owner":"fixture","name":"charts","fullName":"fixture/charts","url":"https://example.com/fixture/charts"},
        "number":42,"url":MATCHED_PR,"title":"Fixture changes","state":"open","isDraft":false,
        "headBranch":"fixture","baseBranch":"main","referenceKind":"closes","referenceSources":["title"],
        "referenceActive":true,"completion":"pending","githubUpdatedAt":"2026-11-28T12:00:00Z",
        "lastObservedAt":"2026-11-28T12:00:00Z"
    })
}

#[gpui_kit::test]
fn evidence_headers_put_the_byline_below_each_title_and_actions_on_its_right(
    cx: &mut TestAppContext,
) {
    let fixture = offline_with(|request| {
        if request.path.split('?').next() != Some(PATH) {
            return None;
        }
        let title = "Full replay of a cold-cache chart export with each stage shown in order";
        let long = entry("long", &title.repeat(4), &[], 0);
        let mut read_only = entry("read-only", "Read only", &[], 0);
        read_only["canEdit"] = json!(false);
        let rows = page(vec![entry("short", "Short title", &[], 0), long, read_only]);
        Some((200, rows.to_string()))
    });
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    cx.update(|window, _| {
        for id in ["short", "long", "read-only"] {
            let title = window.find(format!("issue-evidence-title:{id}")).bounds();
            let byline = window.find(format!("issue-evidence-byline:{id}")).bounds();
            assert!(title.bottom() <= byline.top(), "{id}");
            if id == "read-only" {
                assert!(window.try_find("issue-evidence-edit:read-only").is_none());
                assert!(window.try_find("issue-evidence-remove:read-only").is_none());
            } else {
                let edit = window.find(format!("issue-evidence-edit:{id}")).bounds();
                let remove = window.find(format!("issue-evidence-remove:{id}")).bounds();
                assert!(byline.right() <= edit.left(), "{id}");
                assert!(edit.right() <= remove.left(), "{id}");
                assert!(
                    title.bottom() <= edit.top() && edit.top() < byline.bottom(),
                    "{id}"
                );
                assert_eq!(edit.top(), remove.top(), "{id}");
            }
        }
        let short = window.find("issue-evidence-title:short").bounds();
        let long = window.find("issue-evidence-title:long").bounds();
        assert!(long.size.height > short.size.height);
    });
}

#[gpui_kit::test]
fn evidence_shortens_only_the_exact_linked_pull_request(cx: &mut TestAppContext) {
    let fixture = offline_with(move |request| {
        let body = match request.path.split('?').next()? {
            PATH => {
                let mut other = entry("other", "Other host", &[], 0);
                other["pullRequestUrl"] = json!(OTHER_PR);
                page(vec![entry("linked", "Linked", &[], 0), other])
            }
            "/api/v1/issues/SUB-1/pull-requests" => page(vec![linked_pr()]),
            _ => return None,
        };
        Some((200, body.to_string()))
    });
    let (board, cx) = open(&fixture, cx);
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .and_then(|issue| issue.pull_requests())
            .is_some()
    });
    wait_for_evidence(&board, cx);
    cx.simulate_accessibility_activation();
    render(cx);
    let tree: Value = cx
        .update(|window, _| serde_json::from_str(&window.debug_a11y_tree_json().unwrap()).unwrap());
    for (id, name) in [
        ("issue-evidence-pr:linked", "fixture/charts#42"),
        (
            "issue-evidence-pr:other",
            "example.org/fixture/charts/pull/42",
        ),
    ] {
        let links = tree["nodes"]
            .as_object()
            .unwrap()
            .values()
            .filter(|node| node["aria"]["role"] == "Link")
            .map(|node| (&node["element_id"], &node["aria"]["label"]))
            .collect::<Vec<_>>();
        assert!(links.iter().any(|(_, label)| **label == name), "{links:?}");
        cx.update(|window, _| {
            assert!(
                gpui_kit::base::test_support::texts(window)
                    .iter()
                    .any(|text| {
                        text.text() == name
                            && text.path().iter().any(|element| element.to_string() == id)
                    })
            );
        });
    }
}
