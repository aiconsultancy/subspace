use gpui_kit::TestAppContext;
use subspace_api_client::model::{DecisionChoices, DesignApproval};

use super::Mode;
use crate::fixtures;
use crate::tests::{click, mount, render};

#[gpui_kit::test]
fn document_approval_buttons_use_the_displayed_rule(cx: &mut TestAppContext) {
    let (board, cx) = mount(cx);
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    render(cx);
    board.update(cx, |board, _| {
        let mut detail = fixtures::detail("d1").unwrap();
        detail.item.has_choices = true;
        detail.item.approval_progress = Some(
            serde_json::from_value(serde_json::json!({
                "mode": "all",
                "approvers": ["first", "second"],
                "approvedBy": [],
                "ruleVersion": "current-rule",
            }))
            .unwrap(),
        );
        detail.choices = Some(DecisionChoices {
            options: vec![],
            recommended_option_id: "approve-document".into(),
            design_approval: None,
            document_approval: Some(DesignApproval {
                issue_id: "issue".into(),
                document_id: "doc".into(),
                document_revision: 1,
                document_reference: Some("WARP-DOC-1".into()),
                revision_notes: None,
            }),
        });
        board.page.as_mut().unwrap().state = crate::page::PageState::Loaded(Box::new(detail));
    });
    for action in ["decision-approve-design", "decision-request-changes"] {
        render(cx);
        click(cx, action);
        board.update(cx, |board, _| {
            let Some(Mode::Review { target, .. }) =
                board.author.as_ref().map(|editor| &editor.mode)
            else {
                panic!("expected the document approval dialog for {action}");
            };
            assert!(target.document_approval);
            assert_eq!(target.rule_version.as_deref(), Some("current-rule"));
            board.author = None;
        });
    }
}
