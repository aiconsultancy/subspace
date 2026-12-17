//! Stable presentation shared by current and earlier revisions.
use crate::{fleet::Rank, hub::briefings::Route, markup::Ref};
use chrono::{DateTime, Local};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{App, Div, FontWeight, ParentElement as _, Styled as _, div};
use subspace_api_client::channel_status::{Action, Briefing};
use subspace_framework::dashboard::{Tokens, avatar::FleetUniverse};
use subspace_framework::dashboard::{avatar, badge::Pill};
pub(super) fn reference(item: &Action) -> Option<Ref> {
    match item.kind.as_str() {
        "decision" => Some(Ref::Decision(item.reference.clone())),
        "issue" => Some(Ref::Issue(item.reference.clone())),
        _ => None,
    }
}

pub(crate) fn attention(freshness: &str, count: usize) -> Option<&'static str> {
    match freshness {
        "current" => (count == 0).then_some("Nothing needed from you"),
        "pending" => Some("Updates pending"),
        "empty" => Some("No status yet"),
        "stale" => Some("Status overdue"),
        _ => Some("Status unverified"),
    }
}

pub(crate) fn coverage(
    online: bool,
    status: &subspace_api_client::channel_status::ChannelStatus,
) -> &str {
    if !online
        || status
            .current
            .as_ref()
            .is_some_and(|item| item.phase == "unavailable")
    {
        "unverified"
    } else if status.current.is_none() && status.freshness == "current" {
        "empty"
    } else {
        &status.freshness
    }
}

pub(super) fn author_role(ship: bool) -> Rank {
    if ship {
        Rank::Captain
    } else {
        Rank::RearAdmiral
    }
}

pub(crate) fn byline(item: &Briefing, ship: bool, universe: FleetUniverse) -> String {
    let role = author_role(ship);
    let date = timestamp(item);
    let generated = if item.generated { " · Generated" } else { "" };
    format!(
        "{} · {} · {date} · Revision {}{generated}",
        item.author,
        role.note(universe),
        item.revision
    )
}

pub(super) fn detail(
    item: &Briefing,
    key: &Route,
    universe: FleetUniverse,
    context: &crate::transcript::RowContext,
    cx: &App,
) -> Div {
    use gpui_kit::base::TestTextExt as _;
    use subspace_framework::dashboard::Tone;
    let credit = byline(item, key.ship.is_some(), universe);
    let tokens = Tokens::current(cx);
    let mut body = v_flex().gap_2().child(
        div()
            .text_color(tokens.muted)
            .text_size(tokens.secondary_size())
            .child(credit.clone().test_text(credit)),
    );
    for (ix, value) in [&item.headline, &item.body, &item.next_step]
        .into_iter()
        .enumerate()
    {
        if value.is_empty() {
            continue;
        }
        let id = format!("brief-{}-{ix}", item.revision);
        if ix == 0 {
            body = body.child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(context.literal(id, value, Tone::Strong, cx)),
            );
        } else {
            body = body.child(context.literal(id, value, Tone::Fg, cx));
        }
    }
    body
}

fn timestamp(item: &Briefing) -> String {
    DateTime::parse_from_rfc3339(&item.updated_at).map_or_else(
        |_| item.updated_at.clone(),
        |d| d.with_timezone(&Local).format("%d %b %H:%M").to_string(),
    )
}

pub(super) fn officer(item: &Briefing, route: &Route, cx: &App) -> Div {
    use gpui_kit::base::TestTextExt as _;
    let t = Tokens::current(cx);
    let mode = FleetUniverse::current(cx);
    let rank = author_role(route.ship.is_some());
    let label = rank.note(mode);
    let tone = rank
        .tone()
        .unwrap_or(subspace_framework::dashboard::Tone::Blue);
    let mut row = h_flex().flex_wrap().gap_3().w_full();
    if let Some(role) = rank.avatar(mode) {
        row = row.child(avatar::agent("status-author", role, item.author.clone()));
    }
    let credit = byline(item, route.ship.is_some(), mode);
    row.child(
        div()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(t.tone(tone))
            .child(item.author.clone().test_text(credit)),
    )
    .child(
        Pill::new("status-role", label.to_ascii_uppercase())
            .aria_label(label)
            .hue(tone),
    )
    .child(div().flex_1())
    .child(
        div()
            .text_size(t.secondary_size())
            .text_color(t.muted)
            .child(format!("Updated {}", timestamp(item))),
    )
}
