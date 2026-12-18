//! Interactive tiered transcript section rendered directly inside the right-hand
//! Inspector sidebar, with inline detail-level controls (`Summary`, `Compact`,
//! `Detailed`, `Everything`) and thread-vs-full slicing.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, ClickEvent, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _, div,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::{Tokens, feedback, workspace};

use crate::SessionFlow;
use crate::model::{SessionStatus, TranscriptDetail, TranscriptScope};
use crate::records::{ConversationThread, SessionRecord, TranscriptTurn};
use crate::theme;
use crate::transcript::{select_turns, streaming_banner};
use crate::transcript_diff::render_turn_rollup;
use crate::transcript_items::{ItemCtx, render_item};

/// Render the selected session's transcript inside the Inspector sidebar with
/// inline four-level detail controls.
pub(crate) fn sidebar_transcript_section(
    this: &SessionFlow,
    session: &SessionRecord,
    cx: &mut Context<SessionFlow>,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    let detail = this.view.transcript_detail;
    let scope = this.view.transcript_scope;
    let scoped_thread_id = this.view.scope.thread_id();
    let active_thread = this.active_thread();
    let turns = select_turns(session, scoped_thread_id, scope);

    let controls = sidebar_controls_header(
        detail,
        (scoped_thread_id, active_thread),
        scope,
        (turns.len(), session.turns.len()),
        cx,
    );
    let empty_thread = (scoped_thread_id.is_some()
        && scope == TranscriptScope::ThreadOnly
        && turns.is_empty())
    .then(|| {
        let message = if active_thread.is_some() {
            "No turns attributed to this thread. Choose Full to view all turns and diffs."
        } else {
            "Selected thread is no longer in the graph. Choose Full to view all turns and diffs."
        };
        feedback::empty_line(&tokens, "sf-sidebar-thread-empty", message)
    });
    let turn_blocks: Vec<AnyElement> = turns
        .into_iter()
        .map(|(number, turn)| render_sidebar_turn(number, turn, detail, &tokens, cx))
        .collect();
    let live_footer = (session.status == SessionStatus::Streaming)
        .then(|| streaming_banner(this.view.stream_ticks, &tokens));

    workspace::section("Transcript", cx)
        .child(controls)
        .children(empty_thread)
        .children(turn_blocks)
        .children(live_footer)
        .into_any_element()
}

fn sidebar_controls_header(
    current: TranscriptDetail,
    thread_ctx: (Option<&str>, Option<&ConversationThread>),
    scope: TranscriptScope,
    turn_counts: (usize, usize),
    cx: &mut Context<SessionFlow>,
) -> AnyElement {
    let pills = detail_controls_row(current, cx);
    let thread_bar = thread_scope_row(thread_ctx, scope, turn_counts, cx);
    v_flex()
        .w_full()
        .gap_1p5()
        .child(pills)
        .children(thread_bar)
        .into_any_element()
}

fn detail_controls_row(current: TranscriptDetail, cx: &mut Context<SessionFlow>) -> AnyElement {
    let tokens = Tokens::current(cx);
    let hover = tokens.button_hover;
    let mut row = h_flex()
        .w_full()
        .items_center()
        .justify_between()
        .gap_0p5()
        .p_0p5()
        .rounded(tokens.control_radius)
        .bg(tokens.surface)
        .border_1()
        .border_color(tokens.hair);
    for level in TranscriptDetail::ALL {
        let active = current == level;
        let (weight, fg) = if active {
            (FontWeight::MEDIUM, tokens.fg_strong)
        } else {
            (FontWeight::NORMAL, tokens.muted)
        };
        let id = SharedString::from(format!("sf-sb-detail-{}", level.label().to_lowercase()));
        let mut pill = div()
            .id(id)
            .flex_shrink_0()
            .px_1p5()
            .py_1()
            .rounded(tokens.control_radius)
            .text_size(tokens.secondary_size())
            .font_weight(weight)
            .text_color(fg)
            .cursor_pointer()
            .hover(move |style| style.bg(hover))
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.set_transcript_detail(level, cx);
            }))
            .child(level.label());
        if active {
            pill = pill.bg(tokens.button_on);
        }
        row = row.child(pill);
    }
    row.into_any_element()
}

fn thread_scope_row(
    (scoped_thread_id, active_thread): (Option<&str>, Option<&ConversationThread>),
    scope: TranscriptScope,
    (shown, total): (usize, usize),
    cx: &mut Context<SessionFlow>,
) -> Option<AnyElement> {
    let thread_id = scoped_thread_id?;
    let tokens = Tokens::current(cx);
    let thread_only = scope == TranscriptScope::ThreadOnly;
    let badge = active_thread
        .map(|thread| thread.thread_ref.display_badge())
        .unwrap_or_else(|| format!("Thread unavailable ({thread_id})"));
    let info = if thread_only {
        format!("{badge} · {shown}/{total} turns")
    } else {
        format!("Full session · {total} turns")
    };
    let toggle = action_button(
        "sf-sidebar-scope-toggle",
        Intent::Quiet,
        None,
        if thread_only { "Full" } else { "Thread" },
    )
    .tooltip("Switch between active thread turns and the full long-running session")
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
        this.toggle_transcript_scope(cx);
    }));

    Some(
        h_flex()
            .w_full()
            .min_w_0()
            .items_center()
            .justify_between()
            .gap_2()
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(tokens.secondary_size())
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(tokens.accent)
                    .truncate()
                    .child(info),
            )
            .child(toggle)
            .into_any_element(),
    )
}

fn render_sidebar_turn(
    number: usize,
    turn: &TranscriptTurn,
    detail: TranscriptDetail,
    tokens: &Tokens,
    cx: &gpui_kit::App,
) -> AnyElement {
    let tone = theme::status_color(turn.status, tokens);
    let header = h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .gap_2()
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.muted)
                .child(format!("TURN {number} · {}", turn.started_label)),
        )
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(tone)
                .child(turn.status.label()),
        );

    let rollup = render_turn_rollup(turn, detail, tokens);
    let items: Vec<AnyElement> = turn
        .items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let ctx = ItemCtx {
                prefix: "sf-sb",
                turn_id: &turn.id,
                index,
                detail,
                tokens,
            };
            render_item(&ctx, item, cx)
        })
        .collect();

    v_flex()
        .w_full()
        .min_w_0()
        .gap_2()
        .pb_3()
        .border_b_1()
        .border_color(tokens.hair)
        .child(header)
        .children(rollup)
        .children(items)
        .into_any_element()
}
