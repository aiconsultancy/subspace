//! Trailing inspector dock for the selected conversation node: role & session
//! facts, clickable conversation lineage (upstream/downstream), sub-agent list,
//! live transcript preview, and read-only drill-down footer actions.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, ClickEvent, Context, FontWeight, IntoElement as _, ParentElement as _,
    Styled as _, div, px,
};
use subspace_framework::dashboard::action::{Intent, icon_button};
use subspace_framework::dashboard::{Tokens, feedback, workspace};
use subspace_framework::lucide::IconName;

use crate::SessionFlow;
use crate::inspector_rows::{footer_actions, lineage_section, preview_section, subagents_section};
use crate::inspector_summary::sidebar_transcript_section;
use crate::records::{SessionRecord, transcript_stats};
use crate::theme;

const STATUS_DOT_PX: f32 = 7.0;

pub(crate) fn render(
    this: &SessionFlow,
    cx: &mut Context<SessionFlow>,
) -> Option<workspace::Inspector> {
    if !this.view.docks.inspector {
        return None;
    }
    let close = cx.listener(|this, _: &ClickEvent, _, cx| {
        this.toggle_dock_visibility(workspace::SpaceDock::Inspector, cx);
    });
    let Some(session) = this.selected_session().cloned() else {
        let tokens = Tokens::current(cx);
        let empty = feedback::empty_line(
            &tokens,
            "sf-inspector-empty",
            "Select a Rear Admiral, Captain, Crew member, or sub-agent node to inspect its session and conversation hops.",
        );
        return Some(
            workspace::Inspector::new("sf-inspector", "Session details")
                .on_close("Close inspector", close)
                .child(empty),
        );
    };

    let show_summary = this.view.docks.sidebar_summary;
    let summary_toggle = icon_button(
        "sf-inspector-sidebar-summary",
        Intent::Quiet,
        IconName::FileText,
        "Show transcript in sidebar",
    )
    .latched(show_summary)
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
        this.toggle_sidebar_summary(cx);
    }));

    let body_section = if show_summary {
        sidebar_transcript_section(this, &session, cx)
    } else {
        preview_section(&session, cx)
    };

    let inspector = workspace::Inspector::new("sf-inspector", session.agent_name.clone())
        .action(summary_toggle)
        .on_close("Close inspector", close)
        .child(lead_block(&session, cx))
        .child(session_facts(this, &session, cx))
        .children(lineage_section(this, &session, cx))
        .children(subagents_section(&session, show_summary, cx))
        .child(body_section)
        .footer(footer_actions(&session, show_summary, cx));
    Some(inspector)
}

fn lead_block(session: &SessionRecord, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let role_color = theme::role_accent(session.role, &tokens);
    let status_tone = theme::status_color(session.status, &tokens);
    let dot = div().size(px(STATUS_DOT_PX)).rounded_full().bg(status_tone);
    let status_row = h_flex()
        .items_center()
        .gap_2()
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(role_color)
                .child(session.role.title()),
        )
        .child(
            h_flex().items_center().gap_1().child(dot).child(
                div()
                    .text_size(tokens.secondary_size())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(status_tone)
                    .child(session.status.label()),
            ),
        );
    v_flex()
        .gap_1p5()
        .child(status_row)
        .child(
            div()
                .text_size(tokens.row_font)
                .text_color(tokens.fg)
                .child(session.summary.clone()),
        )
        .into_any_element()
}

fn session_facts(this: &SessionFlow, session: &SessionRecord, cx: &App) -> AnyElement {
    let mut sec = workspace::section("Session", cx)
        .child(workspace::fact(
            "Session ID",
            session.session_id.clone(),
            cx,
        ))
        .child(workspace::fact(
            "Backend",
            format!("{} · {}", session.backend, session.model),
            cx,
        ))
        .child(workspace::fact("Source", session.source.clone(), cx))
        .child(workspace::fact("Transcript", transcript_stats(session), cx));
    if let Some(thread) = this.active_thread() {
        sec = sec.child(workspace::fact(
            "Thread",
            thread.thread_ref.display_badge(),
            cx,
        ));
    }
    if let Some(ship) = &session.ship_name {
        sec = sec.child(workspace::fact("Ship", ship.clone(), cx));
    }
    sec.into_any_element()
}
