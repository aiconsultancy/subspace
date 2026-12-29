//! One notification: the issue, decision or document it is about, who sent it and
//! when, and the record's properties, with Mark read and Follow in its
//! footer.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Context, FontWeight, IntoElement as _, ParentElement as _, Styled as _,
    TestSupportExt as _, div,
};
use subspace_api_client::documents::{CoreDocument, DocumentHomeKind};
use subspace_api_client::model::{DecisionDetail, IssueDetail, Notification, NotificationFrom};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::badge::Pill;
use subspace_framework::dashboard::workspace::{self, Inspector, notification_sender};
use subspace_framework::dashboard::{Tokens, feedback, heading_font};
use subspace_framework::lucide::IconName;
use subspace_issues_core::inbox::long_time;

use super::muted;
use crate::Issues;
use crate::inbox::{self, Record, Target};

pub(super) fn single(issues: &Issues, item: &Notification, cx: &mut Context<Issues>) -> Inspector {
    let tokens = Tokens::current(cx);
    let target = Target::of(item);
    let record = target
        .as_ref()
        .and_then(|target| issues.inbox.records.get(target));
    let title = match &target {
        Some(Target::Decision(_)) => "Decision",
        Some(Target::Issue(_)) => "Issue",
        Some(Target::Document(_)) => "Document",
        None => "Notification",
    };
    let id = item.id.clone();
    let label = match (&target, &item.comment_id) {
        (Some(_), Some(_)) => "Open at comment",
        _ => "Open",
    };
    let open = action_button(
        "issues-inbox-open",
        Intent::Neutral,
        Some(IconName::ArrowUpRight),
        label,
    )
    .tooltip(format!("{label} (Enter)"))
    .on_click(cx.listener(move |this, _, _, cx| this.open_inbox_item(&id, cx)));
    Inspector::new("issues-inbox-inspector", title)
        .when(target.is_some(), |inspector| inspector.action(open))
        .child(lead(item, record, &tokens, cx))
        .child(notification(issues, item, &tokens, cx))
        .children(super::comment::preview(issues, item, &tokens, cx))
        .children(record.map(|record| properties(issues, record, &tokens, cx)))
        .children(missing(issues, target.as_ref(), &tokens))
        .footer(super::footer::for_one(issues, item, &target, cx))
}

/// The record's identifier, title and summary, or the notification's title
/// until the record is read.
fn lead(item: &Notification, record: Option<&Record>, tokens: &Tokens, cx: &App) -> AnyElement {
    let (reference, title, summary) = match record {
        Some(Record::Issue(issue)) => (
            issue.fields.identifier.clone(),
            issue.fields.title.clone(),
            issue.fields.summary.clone().unwrap_or_default(),
        ),
        Some(Record::Decision(decision)) => (
            decision.item.identifier.clone().unwrap_or_default(),
            decision.item.title.clone(),
            decision.decision.clone(),
        ),
        Some(Record::Document(document)) => (String::new(), document.title.clone(), String::new()),
        None => (String::new(), item.title.clone(), String::new()),
    };
    let mono = gpui_kit::component::ActiveTheme::theme(cx)
        .mono_font_family
        .clone();
    v_flex()
        .w_full()
        .min_w_0()
        .gap_1()
        .child(
            muted(reference, tokens)
                .font_family(mono)
                .text_size(tokens.caption_size()),
        )
        .child(
            div()
                .font_family(heading_font(cx))
                .text_size(tokens.heading_font)
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child(title),
        )
        .child(muted(summary.trim().to_owned(), tokens))
        .into_any_element()
}

/// Who sent it, as a person or an agent, when, and the service's words.
fn notification(issues: &Issues, item: &Notification, tokens: &Tokens, cx: &App) -> AnyElement {
    let sender = inbox::sender(item, &issues.inbox.actors);
    let kind = match item.from() {
        NotificationFrom::People => "Person",
        NotificationFrom::Agents => "Agent",
    };
    let name = h_flex()
        .gap_1p5()
        .text_size(tokens.secondary_size())
        .child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child(inbox::sender_name(item, &issues.inbox.actors)),
        )
        .child(Pill::new("issues-inbox-sender-kind", kind));
    let who = h_flex()
        .gap_2p5()
        .min_w_0()
        .child(notification_sender(&sender, tokens))
        .child(
            v_flex().min_w_0().child(name).child(
                muted(long_time(item.created_at, &inbox::now()), tokens)
                    .text_size(tokens.caption_size()),
            ),
        );
    let body = h_flex()
        .gap_2()
        .items_start()
        .text_size(tokens.secondary_size())
        .child(
            gpui_kit::component::Icon::from(super::super::glyph(item.kind()))
                .text_color(tokens.muted),
        )
        .child(
            div()
                .min_w_0()
                .text_color(tokens.fg)
                .child(item.body.clone()),
        );
    workspace::section("Notification", cx)
        .child(who)
        .child(body)
        .into_any_element()
}

fn properties(
    issues: &Issues,
    record: &Record,
    tokens: &Tokens,
    cx: &Context<Issues>,
) -> AnyElement {
    match record {
        Record::Issue(issue) => issue_properties(issues, issue, tokens, cx),
        Record::Decision(decision) => decision_facts(decision, cx),
        Record::Document(document) => document_facts(document, cx),
    }
}

fn document_facts(document: &CoreDocument, cx: &App) -> AnyElement {
    let home = document.home.as_ref().and_then(|home| {
        let kind = match home.kind {
            DocumentHomeKind::Project => "Project",
            DocumentHomeKind::Initiative => "Initiative",
            _ => return None,
        };
        Some(workspace::fact(kind, home.name.clone(), cx).test_support())
    });
    let revision = document.revision_number.to_string();
    workspace::section("Properties", cx)
        .children(home)
        .child(workspace::fact("Revision", revision, cx).test_support())
        .into_any_element()
}

fn issue_properties(
    issues: &Issues,
    issue: &IssueDetail,
    tokens: &Tokens,
    cx: &Context<Issues>,
) -> AnyElement {
    let following = issue.subscription.as_ref().map(|choice| choice.subscribed);
    workspace::section("Properties", cx)
        .child(crate::view::issue::properties::preview(
            &issue.fields,
            &issues.projects,
            None,
            tokens,
            cx,
        ))
        .children(following.map(|following| {
            workspace::fact("Following", if following { "Yes" } else { "No" }, cx)
        }))
        .into_any_element()
}

fn decision_facts(decision: &DecisionDetail, cx: &App) -> AnyElement {
    // Only a decision with choices has an answer to give.
    let answer = decision.choices.as_ref().map(|_| {
        decision.selected_option().map_or_else(
            || "Not answered yet".to_owned(),
            |option| option.label.clone(),
        )
    });
    let issue = decision
        .item
        .issues
        .items
        .first()
        .map(|issue| format!("{} {}", issue.identifier, issue.title));
    workspace::section("Decision", cx)
        .child(workspace::fact("Status", decision.item.status.label(), cx))
        .children(answer.map(|answer| workspace::fact("Answer", answer, cx)))
        .children(issue.map(|issue| workspace::fact("Issue", issue, cx)))
        .into_any_element()
}

/// Why the record is not shown: still loading, or it could not be read.
fn missing(issues: &Issues, target: Option<&Target>, tokens: &Tokens) -> Option<AnyElement> {
    let target = target?;
    let records = &issues.inbox.records;
    if records.get(target).is_some() {
        return None;
    }
    let words = if records.failed(target) {
        "Couldn’t load what this notification is about."
    } else {
        "Loading what this notification is about…"
    };
    Some(feedback::loading_line(tokens, "issues-inbox-record-state", words).into_any_element())
}
