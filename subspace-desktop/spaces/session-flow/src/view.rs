//! Workspace shell composition for Session Flow: Navigator, Pane (TabBar +
//! Toolbar + `gpui-flow` canvas / Transcript reading view), and Inspector.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, ClickEvent, Context, FontWeight, InteractiveElement as _, IntoElement, KeyContext,
    ParentElement as _, Render, Styled as _, Window, div,
};
use subspace_framework::dashboard::tabs::{self, TabSpec};
use subspace_framework::dashboard::{DASHBOARD_CONTEXT, Dashboard as _, Tokens, workspace};
use subspace_framework::lucide::IconName;

use crate::model::{ActiveTab, FleetSource};
use crate::{SessionFlow, inspector, keys, navigator, toolbar, transcript};

impl Render for SessionFlow {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.canvases.fit_pending(cx);
        let tokens = Tokens::current(cx);
        let mut context = KeyContext::new_with_defaults(cx.platform_info().os);
        context.add(DASHBOARD_CONTEXT);
        context.add(Self::ID);

        let mut shell = workspace::Workspace::new("session-flow-workspace").pane(pane(self, cx));
        if self.view.docks.navigator {
            shell = shell.navigator(navigator::render(self, cx));
        }
        if let Some(insp) = inspector::render(self, cx) {
            shell = shell.inspector(insp);
        }

        let root = v_flex()
            .size_full()
            .key_context(context)
            .track_focus(&self.focus)
            .bg(tokens.bg)
            .text_color(tokens.fg)
            .child(div().flex_1().min_h_0().child(shell));
        keys::attach_handlers(root, cx)
    }
}

fn pane(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> workspace::Pane {
    let content = pane_content(this, cx);
    let banner = status_banner(this, cx);
    workspace::Pane::new("session-flow-pane")
        .tabs(tab_bar(this, cx))
        .toolbar(toolbar::render(this, cx))
        .child(
            v_flex()
                .flex_1()
                .min_h_0()
                .size_full()
                .children(banner)
                .child(div().flex_1().min_h_0().size_full().child(content)),
        )
}

fn status_banner(this: &SessionFlow, cx: &Context<SessionFlow>) -> Option<AnyElement> {
    let (title, detail) = if this.view.selected_source == FleetSource::Demo {
        (
            "Sample mode".to_owned(),
            "Showing Aurora Demo Fleet. Configure a Stargate fleet in Settings to inspect live sessions and threads.".to_owned(),
        )
    } else {
        this.live.banner.clone()?
    };
    let tokens = Tokens::current(cx);
    Some(
        h_flex()
            .id("sf-status-banner")
            .w_full()
            .items_center()
            .gap_2()
            .px_3()
            .py_1p5()
            .bg(tokens.surface)
            .border_b_1()
            .border_color(tokens.line)
            .child(
                div()
                    .flex_shrink_0()
                    .text_size(tokens.secondary_size())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(tokens.fg_strong)
                    .child(title),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(tokens.secondary_size())
                    .text_color(tokens.muted)
                    .truncate()
                    .child(detail),
            )
            .into_any_element(),
    )
}

fn pane_content(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> AnyElement {
    match this.view.active_tab {
        ActiveTab::Graph => this.canvases.graph.render(cx).into_any_element(),
        ActiveTab::Subagents => this.canvases.subagents.render(cx).into_any_element(),
        ActiveTab::Transcript => {
            let session = this
                .view
                .transcript_session_id
                .as_deref()
                .and_then(|id| this.active_fleet().find_session(id));
            transcript::render(
                &transcript::TranscriptView {
                    session,
                    scoped_thread_id: this.view.scope.thread_id(),
                    active_thread: this.active_thread(),
                    detail: this.view.transcript_detail,
                    scope: this.view.transcript_scope,
                    stream_ticks: this.view.stream_ticks,
                },
                cx,
            )
        }
    }
}

struct TabPlan {
    graph_title: String,
    subagents_label: Option<String>,
    transcript_label: Option<String>,
    selected_index: usize,
}

fn tab_plan(this: &SessionFlow) -> TabPlan {
    let fleet = this.active_fleet();
    let subagents_label = this.view.subagents_parent_id.as_deref().map(|id| {
        fleet
            .find_session(id)
            .map(|s| format!("Sub-agents · {}", s.agent_name))
            .unwrap_or_else(|| "Sub-agents".to_owned())
    });
    let transcript_label = this.view.transcript_session_id.as_deref().map(|id| {
        fleet
            .find_session(id)
            .map(|s| format!("Transcript · {}", s.agent_name))
            .unwrap_or_else(|| "Transcript".to_owned())
    });
    let selected_index = match this.view.active_tab {
        ActiveTab::Graph => 0,
        ActiveTab::Subagents => usize::from(subagents_label.is_some()),
        ActiveTab::Transcript => {
            let offset = usize::from(subagents_label.is_some());
            if transcript_label.is_some() {
                offset + 1
            } else {
                0
            }
        }
    };
    TabPlan {
        graph_title: this.current_scope_title(),
        subagents_label,
        transcript_label,
        selected_index,
    }
}

fn tab_bar(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> tabs::TabBar {
    let plan = tab_plan(this);
    let extra = [
        plan.subagents_label.map(|label| {
            tabs::tab(TabSpec::new(label, IconName::Layers))
                .on_close(cx.listener(|this, _: &ClickEvent, _, cx| this.close_subagents_tab(cx)))
        }),
        plan.transcript_label.map(|label| {
            tabs::tab(TabSpec::new(label, IconName::FileText))
                .on_close(cx.listener(|this, _: &ClickEvent, _, cx| this.close_transcript_tab(cx)))
        }),
    ]
    .into_iter()
    .flatten();

    tabs::pane_tab_bar("sf-open-tabs")
        .selected_index(plan.selected_index)
        .child(tabs::tab(TabSpec::new(
            plan.graph_title,
            IconName::GitBranch,
        )))
        .children(extra)
        .on_click(cx.listener(|this, index: &usize, _, cx| this.select_tab(*index, cx)))
}
