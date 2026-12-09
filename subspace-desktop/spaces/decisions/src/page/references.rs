//! Link the references in a decision's Markdown prose, preserving explicit links and code.

use std::ops::Range;

use gpui_kit::{AnyElement, Context, IntoElement, SharedString};
use markdown::{ParseOptions, mdast::Node};
use subspace_api_client::documents;
use subspace_framework::contracts::{
    decisions, github::recognition::PullRequestLink, issues::recognition::ReferenceRecognizer,
};
use subspace_framework::core::text::escape_markdown;
use subspace_framework::dashboard::{rich, row_menu::MenuChat};

use crate::{Decisions, open_issue};

pub(crate) const ISSUE_SCHEME: &str = "subspace-issue:";
const PR_MARKER: &str = "[PR:";

pub(crate) fn evidence_reference(
    reference: &str,
    scope: &str,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let issues = open_issue::prose_issues(cx);
    let source = rich::prepare_markdown(reference);
    let markdown = link_markdown(documents::link_markdown(&source), &issues);
    if markdown == source {
        return SharedString::from(reference.to_owned()).into_any_element();
    }
    rich::rich_text_prepared(
        format!("decisions-{scope}-evidence-reference"),
        markdown,
        open_issue::prose_action(cx),
    )
    .chat(MenuChat::Off)
    .into_any_element()
}

pub(crate) fn link_markdown(mut source: String, issues: &ReferenceRecognizer) -> String {
    if source.contains(PR_MARKER) {
        // PR keys are literal: Markdown emphasis and GFM autolinks can split
        // a repository name across nodes. Keep the usual parsing for tracker
        // references, including those inside Markdown emphasis.
        let mut pr_options = ParseOptions::gfm();
        pr_options.constructs.attention = false;
        pr_options.constructs.gfm_autolink_literal = false;
        link_prose(&mut source, &pr_options, pr_links);
    }
    link_prose(&mut source, &ParseOptions::gfm(), |text, start, links| {
        tracker_links(text, start, issues, links);
    });
    source
}

fn link_prose(
    source: &mut String,
    options: &ParseOptions,
    scan: impl Fn(&str, usize, &mut Vec<(Range<usize>, String)>),
) {
    let Ok(tree) = markdown::to_mdast(source, options) else {
        return;
    };
    let mut edits = Vec::new();
    let mut nodes = vec![&tree];
    while let Some(node) = nodes.pop() {
        match node {
            Node::Link(_) | Node::LinkReference(_) => {}
            Node::Text(text) => {
                if let Some(position) = &text.position {
                    let start = position.start.offset;
                    if let Some(prose) = source.get(start..position.end.offset) {
                        scan(prose, start, &mut edits);
                    }
                }
            }
            _ => nodes.extend(node.children().into_iter().flatten().rev()),
        }
    }
    edits.sort_by_key(|(range, _)| range.start);
    for (range, replacement) in edits.into_iter().rev() {
        source.replace_range(range, &replacement);
    }
}

fn pr_links(text: &str, start: usize, links: &mut Vec<(Range<usize>, String)>) {
    for (at, _) in text.match_indices(PR_MARKER) {
        if text[..at].ends_with(['\\', '[']) {
            continue;
        }
        let key = at + PR_MARKER.len();
        let Some((key, _)) = text[key..].split_once(']') else {
            break;
        };
        let Some(pr) = PullRequestLink::from_key(key) else {
            continue;
        };
        let end = at + PR_MARKER.len() + key.len() + 1;
        links.push((
            start + at..start + end,
            format!("[{}]({})", escape_markdown(key), pr.url()),
        ));
    }
}

fn tracker_links(
    text: &str,
    start: usize,
    issues: &ReferenceRecognizer,
    links: &mut Vec<(Range<usize>, String)>,
) {
    let separator = |c: char| !c.is_alphanumeric() && !matches!(c, '-' | '_');
    let mut at = start;
    for part in text.split_inclusive(separator) {
        let label = part.trim_end_matches(separator);
        if let Some(url) = decisions::link(label) {
            links.push((at..at + label.len(), format!("[{label}]({url})")));
        }
        at += part.len();
    }
    links.extend(issues.find(text).into_iter().map(|issue| {
        let label = issue.identifier();
        let range = issue.range();
        (
            start + range.start..start + range.end,
            format!("[{label}]({ISSUE_SCHEME}{label})"),
        )
    }));
}

#[cfg(test)]
mod tests {
    use subspace_framework::contracts::issues::recognition::ReferenceRecognizer;

    use super::link_markdown;

    #[test]
    fn links_decision_issue_and_pr_references_in_markdown_prose() {
        let input = "Équipe: **TST-12**, D-00003-TST and [PR:example-org/tool_repo#7].";
        assert_eq!(
            link_markdown(input.into(), &ReferenceRecognizer::default()),
            r"Équipe: **[TST-12](subspace-issue:TST-12)**, [D-00003-TST](subspace-decision:D-00003-TST) and [example\-org\/tool\_repo\#7](https://github.com/example-org/tool_repo/pull/7)."
        );
    }

    #[test]
    fn underscores_in_repository_names_do_not_split_pull_request_references() {
        let input = "See **[PR:example-org/_tools_#7]** and [PR:example-org/_www.example.com#8].";
        assert_eq!(
            link_markdown(input.into(), &ReferenceRecognizer::default()),
            r"See **[example\-org\/\_tools\_\#7](https://github.com/example-org/_tools_/pull/7)** and [example\-org\/\_www\.example\.com\#8](https://github.com/example-org/_www.example.com/pull/8)."
        );
    }

    #[test]
    fn formatted_tracker_references_keep_their_markdown_delimiters() {
        let input = "See _TST-12_ and __D-00003-TST__ with [PR:example-org/TST-12#7].";
        assert_eq!(
            link_markdown(input.into(), &ReferenceRecognizer::default()),
            r"See _[TST-12](subspace-issue:TST-12)_ and __[D-00003-TST](subspace-decision:D-00003-TST)__ with [example\-org\/TST\-12\#7](https://github.com/example-org/TST-12/pull/7)."
        );
    }

    #[test]
    fn skips_code_existing_links_and_unknown_issues() {
        let input = r"See OPS-12, [TST-12](https://example.com/other), [PR:invalid#8], \[PR:example-org/tools#7], and `D-00003-TST [PR:example-org/tools#7] TST-12`.

    TST-12 D-00003-TST [PR:example-org/tools#7]";
        assert_eq!(
            link_markdown(input.into(), &ReferenceRecognizer::default()),
            input
        );
    }

    #[test]
    fn leaves_document_links_and_targets_intact() {
        let input = "[TST-DOC-3 revision 2](subspace-document:TST-DOC-3/2), [review](https://github.com/example-org/tools/pull/8#discussion_r9).";
        assert_eq!(
            link_markdown(input.into(), &ReferenceRecognizer::default()),
            input
        );
    }
}
