mod decision;
mod rail;

use std::collections::{HashMap, HashSet};

use chrono::Local;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement as _, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_api_client::model::{ActivityKind, Comment, IssueActivity};
use subspace_framework::dashboard::comment_thread::{self, CommentFacts, CommentRow};
use subspace_framework::dashboard::{
    Tokens,
    dates::{parse_date, stamp},
};

use crate::detail::timeline::entry::Entry;
use crate::{activity_words, detail::timeline::TimelineMode};

pub(super) fn render(
    visible: &[&IssueActivity],
    mode: TimelineMode,
    issues: &crate::Issues,
    tokens: &Tokens,
    cx: &mut Context<crate::Issues>,
) -> Div {
    let entries = ordered_entries(visible, issues);
    let ids: HashSet<_> = entries
        .iter()
        .filter_map(|entry| entry.comment().map(|comment| comment.id.as_str()))
        .collect();
    let mut replies = threaded_replies(&entries, &ids, mode);
    let mut group_date = String::new();
    let mut list = v_flex().min_w_0();
    for entry in entries {
        let parent = entry.parent();
        let in_thread = parent.is_some_and(|root| ids.contains(root));
        if in_thread && mode == TimelineMode::Comments {
            continue;
        }
        let date = entry_date(entry);
        if date != group_date && !date.is_empty() {
            list = list.child(rail::date(&date, tokens));
            group_date = date;
        }
        let event = as_event(entry);
        let decision = event
            .filter(|activity| activity.activity.kind() == ActivityKind::DecisionLogged)
            .map(|activity| {
                decision::render(activity, issues, tokens, time(entry, &group_date), cx)
            });
        let scope = RowScope { issues, tokens, cx };
        let mut body =
            decision.unwrap_or_else(|| row(entry, &scope, in_thread, time(entry, &group_date)));
        if let Some(thread) = entry
            .comment()
            .and_then(|comment| replies.remove(comment.id.as_str()))
        {
            body = comment_thread::thread(
                body,
                thread
                    .into_iter()
                    .map(|reply| row(reply, &scope, true, time(reply, &group_date))),
            );
        }
        if let Some(comment) = entry.comment().filter(|c| c.parent_comment_id.is_none()) {
            body = body.child(crate::authoring::view::thread(issues, comment, tokens, cx));
        }
        list = list.child(rail::entry(entry.id(), body, event.is_none(), tokens));
    }
    list
}

fn ordered_entries<'a>(visible: &[&'a IssueActivity], issues: &'a crate::Issues) -> Vec<Entry<'a>> {
    let projected = issues
        .issue_view
        .snapshot
        .as_ref()
        .map(|i| i.timeline().projected())
        .unwrap_or_default();
    let loaded = issues
        .issue_view
        .snapshot
        .as_ref()
        .and_then(|i| i.timeline().page())
        .map_or(&[][..], |p| p.items.as_slice());
    merged_entries(visible, projected, loaded)
}

fn merged_entries<'a>(
    visible: &[&'a IssueActivity],
    projected: &'a [Comment],
    loaded: &[IssueActivity],
) -> Vec<Entry<'a>> {
    let loaded_ids: HashSet<_> = loaded
        .iter()
        .filter_map(|entry| entry.comment.as_ref().map(|c| c.id.as_str()))
        .collect();
    let mut keyed: Vec<_> = visible
        .iter()
        .map(|e| Entry::Activity(e))
        .chain(
            projected
                .iter()
                .filter(|c| !loaded_ids.contains(c.id.as_str()))
                .map(Entry::Posted),
        )
        .map(|entry| (parse_date(entry.at()), entry))
        .collect();
    keyed.sort_by(|(ta, a), (tb, b)| ta.cmp(tb).then_with(|| a.id().cmp(b.id())));
    keyed.into_iter().map(|(_, entry)| entry).collect()
}

fn threaded_replies<'a>(
    entries: &[Entry<'a>],
    ids: &HashSet<&str>,
    mode: TimelineMode,
) -> HashMap<&'a str, Vec<Entry<'a>>> {
    let mut replies: HashMap<&str, Vec<Entry<'_>>> = HashMap::new();
    if mode == TimelineMode::Comments {
        for entry in entries {
            if let Some(root) = entry.parent().filter(|root| ids.contains(root)) {
                replies.entry(root).or_default().push(*entry);
            }
        }
    }
    replies
}

fn entry_date(entry: Entry<'_>) -> String {
    parse_date(entry.at())
        .map(|instant| {
            instant
                .with_timezone(&Local)
                .format("%-d %b %Y")
                .to_string()
        })
        .unwrap_or_default()
}

fn time(entry: Entry<'_>, group_date: &str) -> String {
    if group_date.is_empty() {
        return stamp(entry.at());
    }
    let Some(instant) = parse_date(entry.at()) else {
        return stamp(entry.at());
    };
    let local = instant.with_timezone(&Local);
    if local.format("%-d %b %Y").to_string() != group_date {
        return stamp(entry.at());
    }
    local.format("%H:%M").to_string()
}

fn as_event(entry: Entry<'_>) -> Option<&IssueActivity> {
    match entry {
        Entry::Activity(activity) if activity.activity.kind() != ActivityKind::CommentCreated => {
            Some(activity)
        }
        _ => None,
    }
}

struct RowScope<'a, 'entity> {
    issues: &'a crate::Issues,
    tokens: &'a Tokens,
    cx: &'a Context<'entity, crate::Issues>,
}

fn row(entry: Entry<'_>, scope: &RowScope<'_, '_>, nested: bool, timestamp: String) -> Div {
    let tokens = scope.tokens;
    if let Some(activity) = as_event(entry) {
        let row = v_flex().gap_2().min_w_0();
        let row = if nested {
            comment_thread::nested(row, tokens)
        } else {
            row
        };
        return row.child(event(activity, timestamp, tokens));
    }
    let live = entry
        .comment()
        .filter(|comment| comment.deleted_at.is_none());
    let facts = CommentFacts {
        author: live.map(author).unwrap_or_default().into(),
        notes: timestamp,
        edited: live.is_some_and(|comment| comment.edited_at.is_some()),
        deleted: live.is_none(),
        nested,
        ..CommentFacts::default()
    };
    let mut row = CommentRow::new("timeline", entry.id().to_owned(), facts);
    if entry.parent().is_some() && !nested {
        row = row.lead(
            div()
                .text_sm()
                .text_color(tokens.muted)
                .child("Reply in a thread"),
        );
    }
    let row = row
        .children(
            live.into_iter()
                .flat_map(|comment| comment_content(comment, entry, scope)),
        )
        .render(tokens);
    match entry
        .comment()
        .and_then(|comment| scope.issues.issue_view.comment_anchor(&comment.id))
    {
        Some(anchor) => div().min_w_0().child(
            div()
                .id("inbox-comment-target")
                .min_w_0()
                .anchor_scroll(Some(anchor))
                .child(row),
        ),
        None => row,
    }
}

/// The comment's body and media tiles, and where it was imported from.
fn comment_content(
    comment: &Comment,
    entry: Entry<'_>,
    scope: &RowScope<'_, '_>,
) -> Vec<AnyElement> {
    let mut content = Vec::new();
    if let Some(body) = scope.issues.issue_view.comment_bodies.get(&comment.id) {
        let (markup, tiles) = crate::documents::markdown_with_tiles(
            format!("timeline-comment-body:{}", entry.id()),
            body,
            scope.cx,
        );
        content.push(crate::media::view::markdown(markup, scope.issues).into_any_element());
        content.extend(tiles);
    }
    if let Some(provenance) = &comment.provenance {
        content.push(
            div()
                .text_sm()
                .text_color(scope.tokens.muted)
                .child(format!(
                    "Imported from {} by {}",
                    provenance.source_system, comment.actual_author.display_name
                ))
                .into_any_element(),
        );
    }
    content
}

/// Who the byline names: the original author of an imported comment, or
/// the writer with any agent attribution.
fn author(comment: &Comment) -> String {
    comment
        .provenance
        .as_ref()
        .and_then(|provenance| provenance.original_author_display_name.as_deref())
        .filter(|name| !name.is_empty())
        .map_or_else(|| comment.actual_author.attribution(), str::to_owned)
}

fn event(entry: &IssueActivity, timestamp: String, tokens: &Tokens) -> AnyElement {
    let change = match entry.activity.kind() {
        ActivityKind::Other => "Issue activity recorded".into(),
        _ => activity_words::change(&entry.activity),
    };
    let actor = activity_words::actor_name(entry.activity.actor());
    let summary = actor.map_or_else(|| change.clone(), |actor| format!("{actor} · {change}"));
    h_flex()
        .id(format!("timeline-event:{}", entry.id))
        .test_support()
        .items_baseline()
        .flex_wrap()
        .gap_2()
        .text_sm()
        .text_color(tokens.muted)
        .child(subspace_framework::dashboard::rich::plain_text(
            format!("timeline-summary:{}", entry.id),
            &summary,
        ))
        .when(!timestamp.is_empty(), |event| {
            event.child(subspace_framework::dashboard::rich::plain_text(
                format!("timeline-event-time:{}", entry.id),
                &format!("· {timestamp}"),
            ))
        })
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::merged_entries;
    use subspace_api_client::model::{IssueActivity, Page};

    #[test]
    fn a_loaded_comment_replaces_its_projection_even_outside_the_visible_slice() {
        let pages: serde_json::Value =
            serde_json::from_str(include_str!("../../../../fixtures/issue-timeline.json")).unwrap();
        let page: Page<IssueActivity> = serde_json::from_value(pages["head"].clone()).unwrap();
        let projected = vec![page.items[0].comment.clone().unwrap()];
        let visible = [&page.items[0]];
        assert_eq!(merged_entries(&visible, &projected, &page.items).len(), 1);
        assert!(merged_entries(&[], &projected, &page.items).is_empty());
    }
}
