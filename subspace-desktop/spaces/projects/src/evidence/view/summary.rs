use gpui_kit::{App, Div, ParentElement as _, Stateful, TestSupportExt as _};
use subspace_api_client::project_evidence::ProjectEvidenceSummary;
use subspace_framework::dashboard::workspace;

pub(crate) fn inspector(summary: &ProjectEvidenceSummary, cx: &App) -> Stateful<Div> {
    workspace::section("Evidence", cx)
        .child(
            workspace::fact(
                "With evidence",
                issue_count(summary.issues_with_evidence),
                cx,
            )
            .test_support(),
        )
        .child(workspace::fact("Items", summary.entries.to_string(), cx).test_support())
        .child(
            workspace::fact(
                "Done, none",
                issue_count(summary.completed_without_evidence),
                cx,
            )
            .test_support(),
        )
}

pub(crate) fn issue_count(count: u32) -> String {
    if count == 1 {
        "1 issue".into()
    } else {
        format!("{count} issues")
    }
}

pub(super) fn item_count(count: u32) -> String {
    if count == 1 {
        "1 item".into()
    } else {
        format!("{count} items")
    }
}

pub(super) fn summary_line(summary: &ProjectEvidenceSummary) -> String {
    let with_evidence = issue_count(summary.issues_with_evidence);
    let entries = item_count(summary.entries);
    let missing = summary.completed_without_evidence;
    let gaps = if missing == 1 {
        "1 completed issue has none".into()
    } else {
        format!("{missing} completed issues have none")
    };
    format!("{with_evidence} with evidence · {entries} · {gaps}")
}
