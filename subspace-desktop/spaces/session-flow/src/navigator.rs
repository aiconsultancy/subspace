//! Navigator dock: fleet selector, All sessions view, and age-filtered
//! IRC / Slack / Teams thread list.

use gpui_kit::{ClickEvent, Context, SharedString};
use subspace_framework::dashboard::{Dashboard as _, workspace};
use subspace_framework::lucide::IconName;

use crate::SessionFlow;
use crate::live::fleet_badge;
use crate::model::{FleetSource, GraphScope, SessionStatus, format_age};
use crate::records::visible_conversations;

/// Render the Space's leading navigator dock.
pub(crate) fn render(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> workspace::Navigator {
    let mut nav = workspace::Navigator::new(SessionFlow::TITLE);
    nav = nav.section("Fleets").rows(fleet_rows(this, cx));

    let visible = visible_conversations(this.active_fleet(), this.view.age_filter);
    let all_selected = this.view.scope == GraphScope::AllSessions;
    let all_row = workspace::NavRow::new("sf-nav-all-sessions", "All sessions")
        .icon(IconName::GitBranch)
        .count(visible.len().to_string())
        .selected(all_selected)
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
            this.select_scope(GraphScope::AllSessions, cx);
        }));
    nav = nav.section("Views").rows([all_row]);

    let thread_rows: Vec<workspace::NavRow> = visible
        .into_iter()
        .map(|conversation| {
            let id = conversation.id.clone();
            let selected = match &this.view.scope {
                GraphScope::AllSessions => false,
                GraphScope::Thread(active_id) => active_id == &id,
            };
            let icon = match conversation.status {
                SessionStatus::Streaming | SessionStatus::Active => IconName::Radio,
                SessionStatus::Queued => IconName::Clock,
                SessionStatus::Completed | SessionStatus::Idle => IconName::MessageSquare,
                SessionStatus::Failed => IconName::CircleAlert,
            };
            let label = format!(
                "{} {} · {}",
                conversation.thread_ref.transport.label(),
                conversation.thread_ref.channel,
                conversation.title,
            );
            workspace::NavRow::new(SharedString::from(format!("sf-nav-thread-{id}")), label)
                .icon(icon)
                .count(format_age(conversation.age_minutes))
                .selected(selected)
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.select_scope(GraphScope::Thread(id.clone()), cx);
                }))
        })
        .collect();

    nav.section(format!("Threads ({})", this.view.age_filter.label()))
        .rows(thread_rows)
}

fn fleet_rows(this: &SessionFlow, cx: &mut Context<SessionFlow>) -> Vec<workspace::NavRow> {
    if this.live.fleets.is_empty() {
        return vec![
            workspace::NavRow::new("sf-nav-fleet-demo", "Aurora Demo Fleet")
                .icon(IconName::Sparkles)
                .count("sample")
                .selected(this.view.selected_source == FleetSource::Demo)
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.select_fleet_source(FleetSource::Demo, cx);
                })),
        ];
    }

    this.live
        .fleets
        .iter()
        .map(|entry| {
            let id = entry.id.clone();
            let selected = match &this.view.selected_source {
                FleetSource::Demo => false,
                FleetSource::LiveFleet { fleet_id: active } => active == &entry.id,
            };
            workspace::NavRow::new(
                SharedString::from(format!("sf-nav-fleet-{}", entry.id)),
                entry.name.clone(),
            )
            .icon(IconName::Ship)
            .count(fleet_badge(&entry.state))
            .selected(selected)
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.select_fleet_source(
                    FleetSource::LiveFleet {
                        fleet_id: id.clone(),
                    },
                    cx,
                );
            }))
        })
        .collect()
}
