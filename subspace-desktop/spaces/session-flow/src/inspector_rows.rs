//! Shared lineage, sub-agent list, preview, and footer helpers for the inspector.

use std::sync::Arc;

use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, App, ClickEvent, Context, Hsla, IntoElement as _, ParentElement as _, SharedString,
    Styled as _, div,
};
use subspace_framework::dashboard::action::{Intent, action_button, row_button};
use subspace_framework::dashboard::{Tokens, workspace};
use subspace_framework::lucide::IconName;

use crate::SessionFlow;
use crate::model::{AgentRole, SessionStatus};
use crate::records::{SessionRecord, latest_preview};
use crate::theme;

struct RowSpec<'a> {
    id: String,
    label: &'a str,
    trailing: &'a str,
    tone: Hsla,
}

impl<'a> RowSpec<'a> {
    fn new(id: String, label: &'a str, trailing: &'a str, tone: Hsla) -> Self {
        Self {
            id,
            label,
            trailing,
            tone,
        }
    }
}

pub(crate) fn lineage_section(
    this: &SessionFlow,
    session: &SessionRecord,
    cx: &mut Context<SessionFlow>,
) -> Option<AnyElement> {
    let (parent, downstream) = collect_lineage(this, session);
    let tokens = Tokens::current(cx);
    let mut rows: Vec<AnyElement> = parent
        .into_iter()
        .map(|up| parent_hop_row(up, &tokens, cx))
        .collect();
    rows.extend(
        downstream
            .into_iter()
            .map(|child| child_hop_row(child, &tokens, cx)),
    );
    (!rows.is_empty()).then(|| {
        workspace::section("Conversation hops", cx)
            .children(rows)
            .into_any_element()
    })
}

fn collect_lineage(
    this: &SessionFlow,
    session: &SessionRecord,
) -> (Option<Arc<SessionRecord>>, Vec<Arc<SessionRecord>>) {
    let fleet = this.active_fleet();
    let parent = session
        .parent_id
        .as_deref()
        .and_then(|id| fleet.find_session_arc(id));
    let downstream = fleet
        .sessions
        .iter()
        .filter(|candidate| candidate.parent_id.as_deref() == Some(session.id.as_str()))
        .map(Arc::clone)
        .collect();
    (parent, downstream)
}

fn hop_label(prefix: &str, session: &SessionRecord) -> String {
    let role = session.role.title();
    if session.agent_name.starts_with(role) {
        format!("{prefix} {}", session.agent_name)
    } else {
        format!("{prefix} {role}: {}", session.agent_name)
    }
}

fn parent_hop_row(
    up: Arc<SessionRecord>,
    tokens: &Tokens,
    cx: &mut Context<SessionFlow>,
) -> AnyElement {
    let label = hop_label("From", &up);
    let up_id = up.id.clone();
    let spec = RowSpec::new(format!("sf-hop-up-{up_id}"), &label, "↑", tokens.muted);
    focus_row(
        &spec,
        tokens,
        cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.focus_node(&up_id, Some(window), cx);
        }),
    )
}

fn child_hop_row(
    child: Arc<SessionRecord>,
    tokens: &Tokens,
    cx: &mut Context<SessionFlow>,
) -> AnyElement {
    let label = hop_label("To", &child);
    let child_id = child.id.clone();
    let tone = theme::status_color(child.status, tokens);
    let spec = RowSpec::new(
        format!("sf-hop-down-{child_id}"),
        &label,
        child.status.label(),
        tone,
    );
    focus_row(
        &spec,
        tokens,
        cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.focus_node(&child_id, Some(window), cx);
        }),
    )
}

pub(crate) fn subagents_section(
    session: &SessionRecord,
    sidebar_summary: bool,
    cx: &mut Context<SessionFlow>,
) -> Option<AnyElement> {
    if session.subagents.is_empty() {
        return None;
    }
    let tokens = Tokens::current(cx);
    let rows: Vec<AnyElement> = session
        .subagents
        .iter()
        .map(|child| {
            let child_id = child.id.clone();
            let nested = child.total_subagents();
            let label = if nested > 0 {
                format!("{} (+{nested})", child.agent_name)
            } else {
                child.agent_name.clone()
            };
            let tone = theme::status_color(child.status, &tokens);
            let spec = RowSpec::new(
                format!("sf-insp-sub-{child_id}"),
                &label,
                child.status.label(),
                tone,
            );
            focus_row(
                &spec,
                &tokens,
                cx.listener(move |this, _: &ClickEvent, window, cx| {
                    if sidebar_summary {
                        this.focus_node(&child_id, Some(window), cx);
                    } else {
                        this.open_summary(&child_id, Some(window), cx);
                    }
                }),
            )
        })
        .collect();
    let heading = match session.role {
        AgentRole::Subagent => format!("Sub-sessions ({})", session.total_subagents()),
        _ => format!("Sub-agents ({})", session.total_subagents()),
    };
    Some(
        workspace::section(heading, cx)
            .children(rows)
            .into_any_element(),
    )
}

fn focus_row(
    spec: &RowSpec<'_>,
    tokens: &Tokens,
    on_click: impl Fn(&ClickEvent, &mut gpui_kit::Window, &mut App) + 'static,
) -> AnyElement {
    let content = h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .gap_2()
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(tokens.fg)
                .truncate()
                .child(spec.label.to_owned()),
        )
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(spec.tone)
                .child(spec.trailing.to_owned()),
        );
    row_button(
        SharedString::from(spec.id.clone()),
        spec.label.to_owned(),
        content,
    )
    .on_click(on_click)
    .into_any_element()
}

pub(crate) fn preview_section(session: &SessionRecord, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let preview = latest_preview(session).unwrap_or("No transcript items recorded yet.");
    let heading = match session.status {
        SessionStatus::Streaming => "Live stream preview",
        _ => "Latest activity",
    };
    workspace::section(heading, cx)
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(tokens.fg)
                .child(preview.to_owned()),
        )
        .into_any_element()
}

pub(crate) fn footer_actions(
    session: &SessionRecord,
    sidebar_summary: bool,
    cx: &mut Context<SessionFlow>,
) -> AnyElement {
    let mut row = h_flex().w_full().items_center().gap_2();
    if !sidebar_summary {
        let summary_id = session.id.clone();
        row = row.child(
            action_button(
                "sf-inspector-open-summary",
                Intent::Primary,
                Some(IconName::FileText),
                "Summary",
            )
            .tooltip("Quick summary view (s · Esc to go back)")
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_summary(&summary_id, Some(window), cx);
            })),
        );
    }

    let transcript_id = session.id.clone();
    let (intent, label) = if sidebar_summary {
        (Intent::Primary, "Full transcript")
    } else {
        (Intent::Neutral, "Full")
    };
    row = row.child(
        action_button(
            "sf-inspector-open-transcript",
            intent,
            Some(IconName::Eye),
            label,
        )
        .tooltip("Open detailed transcript with tool payloads, diffs, and thinking (Enter)")
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.open_transcript(&transcript_id, Some(window), cx);
        })),
    );
    let sub_count = session.total_subagents();
    if sub_count > 0 {
        let sub_id = session.id.clone();
        row = row.child(
            action_button(
                "sf-inspector-open-subagents",
                Intent::Neutral,
                Some(IconName::GitBranch),
                format!("Sub-agents ({sub_count})"),
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_subagents(&sub_id, Some(window), cx);
            })),
        );
    }
    row.into_any_element()
}
