//! Pane toolbar: age filters, conversation hop walking, inline sub-agent &
//! nested sub-session toggle, thread-vs-full transcript toggle, and demo stream pause/resume.

use gpui_kit::{ClickEvent, Context, SharedString, Styled as _};
use subspace_framework::dashboard::action::{Intent, action_button, icon_button};
use subspace_framework::dashboard::{Tokens, truncated, workspace};
use subspace_framework::lucide::IconName;

use crate::SessionFlow;
use crate::model::{
    ActiveTab, AgeFilter, FleetSource, GraphScope, StreamState, TranscriptDetail, TranscriptScope,
    WalkDirection,
};

pub(crate) fn render(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> workspace::Toolbar {
    match this.view.active_tab {
        ActiveTab::Graph => graph_toolbar(this, cx),
        ActiveTab::Subagents => subagents_toolbar(this, cx),
        ActiveTab::Transcript => transcript_toolbar(this, cx),
    }
}

fn graph_toolbar(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> workspace::Toolbar {
    let mut bar = workspace::Toolbar::new("sf-graph-toolbar");

    if this.view.external_origin.is_some() {
        bar = bar.leading(back_button(this, cx));
    }

    if !this.view.docks.navigator {
        let show_nav = action_button(
            "sf-show-navigator",
            Intent::Neutral,
            Some(IconName::GitBranch),
            this.current_scope_title(),
        )
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
            this.toggle_dock_visibility(workspace::SpaceDock::Navigator, cx);
        }));
        bar = bar.leading(show_nav);
    }

    for filter in AgeFilter::ALL {
        let active = this.view.age_filter == filter;
        let btn = action_button(
            SharedString::from(format!("sf-age-{}", filter.label())),
            Intent::Quiet,
            None,
            filter.label(),
        )
        .latched(active)
        .tooltip(filter.title())
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.set_age_filter(filter, cx);
        }));
        bar = bar.leading(btn);
    }

    bar = add_walk_buttons(bar, cx);
    bar = bar.trailing(sidebar_summary_toggle_button(
        this.view.docks.sidebar_summary,
        cx,
    ));
    bar = bar.trailing(subagents_toggle_button(this.view.show_subagents, cx));
    bar = bar.trailing(fit_button(cx));
    if this.view.selected_source == FleetSource::Demo {
        bar = bar.trailing(stream_toggle_button(this.view.stream_state, cx));
    }
    bar
}

fn subagents_toolbar(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> workspace::Toolbar {
    let tokens = Tokens::current(cx);
    let label = this
        .view
        .subagents_parent_id
        .as_deref()
        .and_then(|id| this.active_fleet().find_session(id))
        .map(|s| format!("Sub-agents of {}", s.agent_name))
        .unwrap_or_else(|| "Sub-agents".to_owned());

    let bar = workspace::Toolbar::new("sf-subagents-toolbar")
        .leading(back_button(this, cx))
        .leading(
            truncated::text("sf-subagents-title", label)
                .text_size(tokens.secondary_size())
                .text_color(tokens.fg_strong),
        );
    add_walk_buttons(bar, cx)
        .trailing(sidebar_summary_toggle_button(
            this.view.docks.sidebar_summary,
            cx,
        ))
        .trailing(fit_button(cx))
}

fn transcript_toolbar(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> workspace::Toolbar {
    let tokens = Tokens::current(cx);
    let title = this
        .view
        .transcript_session_id
        .as_deref()
        .and_then(|id| this.active_fleet().find_session(id))
        .map(|s| format!("{} · {}", s.agent_name, s.session_id))
        .unwrap_or_else(|| "Transcript".to_owned());

    let mut bar = workspace::Toolbar::new("sf-transcript-toolbar")
        .leading(back_button(this, cx))
        .leading(
            truncated::text("sf-transcript-title", title)
                .text_size(tokens.secondary_size())
                .text_color(tokens.fg_strong),
        );

    bar = add_detail_buttons(bar, this.view.transcript_detail, cx);
    if let GraphScope::Thread(_) = &this.view.scope {
        bar = bar.trailing(thread_scope_toggle_button(this.view.transcript_scope, cx));
    }
    if this.view.selected_source == FleetSource::Demo {
        bar = bar.trailing(stream_toggle_button(this.view.stream_state, cx));
    }
    bar
}

fn add_detail_buttons(
    mut bar: workspace::Toolbar,
    current: TranscriptDetail,
    cx: &mut Context<SessionFlow>,
) -> workspace::Toolbar {
    for level in TranscriptDetail::ALL {
        let btn = action_button(
            SharedString::from(format!("sf-detail-{}", level.label().to_lowercase())),
            Intent::Quiet,
            None,
            level.label(),
        )
        .latched(current == level)
        .tooltip(level.tooltip())
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.set_transcript_detail(level, cx);
        }));
        bar = bar.trailing(btn);
    }
    bar
}

fn thread_scope_toggle_button(
    scope: TranscriptScope,
    cx: &mut Context<SessionFlow>,
) -> impl gpui_kit::IntoElement {
    let thread_only = scope == TranscriptScope::ThreadOnly;
    action_button(
        "sf-transcript-scope-toggle",
        Intent::Quiet,
        Some(IconName::MessageSquare),
        if thread_only {
            "Thread turns"
        } else {
            "Full session"
        },
    )
    .latched(thread_only)
    .tooltip("Toggle between turns from the active thread and the full long-running session")
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_transcript_scope(cx)))
}

fn sidebar_summary_toggle_button(
    shown: bool,
    cx: &mut Context<SessionFlow>,
) -> impl gpui_kit::IntoElement {
    action_button(
        "sf-sidebar-summary-toggle",
        Intent::Quiet,
        Some(IconName::FileText),
        "Sidebar transcript",
    )
    .latched(shown)
    .tooltip("Show selected session transcript with detail controls in the right sidebar")
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_sidebar_summary(cx)))
}

fn subagents_toggle_button(
    shown: bool,
    cx: &mut Context<SessionFlow>,
) -> impl gpui_kit::IntoElement {
    action_button(
        "sf-subagents-overlay-toggle",
        Intent::Quiet,
        Some(IconName::Layers),
        "Sub-agents",
    )
    .latched(shown)
    .tooltip("Show or hide sub-agent and nested sub-session mini nodes on the graph")
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_subagents_overlay(cx)))
}

fn add_walk_buttons(bar: workspace::Toolbar, cx: &mut Context<SessionFlow>) -> workspace::Toolbar {
    let prev = icon_button(
        "sf-walk-prev",
        Intent::Quiet,
        IconName::ArrowLeft,
        "Previous hop",
    )
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
        this.walk_hop(WalkDirection::Previous, cx);
    }));
    let next = icon_button(
        "sf-walk-next",
        Intent::Quiet,
        IconName::ArrowRight,
        "Next hop",
    )
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
        this.walk_hop(WalkDirection::Next, cx);
    }));
    bar.leading(prev).leading(next)
}

fn back_button(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> impl gpui_kit::IntoElement {
    let destination = this.view.back_destination_label().unwrap_or("graph");
    action_button(
        "sf-nav-back",
        Intent::Quiet,
        Some(IconName::ArrowLeft),
        "Back",
    )
    .tooltip(format!("Back to {destination} (Esc)"))
    .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
        this.go_back(Some(window), cx);
    }))
}

fn fit_button(cx: &mut Context<SessionFlow>) -> impl gpui_kit::IntoElement {
    action_button(
        "sf-fit-view",
        Intent::Quiet,
        Some(IconName::Maximize2),
        "Fit",
    )
    .tooltip("Fit graph to viewport")
    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.fit_active_canvas(cx)))
}

fn stream_toggle_button(
    state: StreamState,
    cx: &mut Context<SessionFlow>,
) -> impl gpui_kit::IntoElement {
    let (icon, label, latched) = match state {
        StreamState::Live => (IconName::Pause, "Live", true),
        StreamState::Paused => (IconName::Play, "Paused", false),
    };
    action_button("sf-stream-toggle", Intent::Quiet, Some(icon), label)
        .latched(latched)
        .tooltip("Pause or resume simulated live session streaming")
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_stream(cx)))
}
