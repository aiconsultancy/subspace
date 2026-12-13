//! The Ship tab: the ship's card (its captain's icon with the crew ring,
//! its name, the captain's model and state, and the figures the Fleet API
//! gives), its crew and what each is on, what is in play in the
//! conversation, and who is here now. Crew never speak in the channel, so
//! this list is the only place they show.

use chrono::{DateTime, Utc};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, Context, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _,
};
use subspace_client_fleet::{FleetApi, model::Activity};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::avatar::{self, AgentIcons, AgentRank};
use subspace_framework::dashboard::badge::Pill;
use subspace_framework::dashboard::{Tokens, Tone, dates, feedback, truncated, workspace};

use super::reason;
use super::{Front, activity, crew, play};
use crate::Irc;
use crate::live::ship::state_word;
use crate::live::{CrewLine, ShipLive};

mod here;

/// The Ship tab's body for the ship of `captain`, the roster's captain of
/// the channel in front.
pub(super) fn body(board: &Irc, front: &Front, captain: &str, cx: &mut Context<Irc>) -> AnyElement {
    let ship = front.ship();
    let content = board.ship_panel.content(front, ship.as_ref());
    let fleet = front.fleet_id.as_deref();
    if let Some(turns) = activity::body(board, fleet, captain, cx) {
        return turns;
    }
    if let Some(detail) = crew::body(board, fleet, captain, ship.as_ref(), cx) {
        return detail;
    }
    if content.loading {
        let universe = FleetUniverse::current(cx);
        let loading = format!("Loading {} details…", universe.ship().one_lower);
        return reason::view(loading, reason::waiting(universe), cx);
    }
    let hub = board.hub.as_ref().map(|hub| hub.read(cx));
    let now = hub.map_or_else(Utc::now, |hub| hub.now);
    let here = hub.map(|hub| here::nicks(board, hub)).unwrap_or_default();
    let route = ShipRoute {
        fleet,
        captain,
        board,
        activity: content.ship.zip(fleet).map(|(shown, fleet)| {
            activity::action(board, (fleet, captain, &shown.id), ship.is_some(), cx)
        }),
    };
    v_flex()
        .w_full()
        .min_w_0()
        .gap_4()
        .child(fleet_part(content.ship, front, route, now, cx))
        .children(content.last_known.then(|| {
            feedback::empty_line(
                &Tokens::current(cx),
                "irc-inspector-last-known-text",
                format!(
                    "Showing the last known {} status.",
                    FleetUniverse::current(cx).ship().one_lower
                ),
            )
            .id("irc-inspector-last-known")
            .role(Role::Status)
            .test_support()
        }))
        .children(play::section(board, cx))
        .children(here::section(&here, cx))
        .into_any_element()
}

struct ShipRoute<'a> {
    fleet: Option<&'a str>,
    captain: &'a str,
    board: &'a Irc,
    activity: Option<AnyElement>,
}

/// The card and the crew while the ship is live, else why not.
fn fleet_part(
    ship: Option<&ShipLive>,
    front: &Front,
    ShipRoute {
        fleet,
        captain,
        board,
        activity,
    }: ShipRoute<'_>,
    now: DateTime<Utc>,
    cx: &mut Context<Irc>,
) -> AnyElement {
    let state = super::state_of(front.fleet.as_ref());
    let universe = FleetUniverse::current(cx);
    match (ship, reason::reason(&state, universe)) {
        (Some(ship), _) => v_flex()
            .w_full()
            .min_w_0()
            .gap_4()
            .child(card(ship, captain, activity, cx))
            .child(crew_section(ship, fleet, now, board, cx))
            .into_any_element(),
        (None, Some((title, sentence))) => reason::view(title, sentence, cx),
        (None, None) => {
            let (title, sentence) = reason::unshown(front.fleet.as_ref(), universe);
            reason::view(title, sentence, cx)
        }
    }
}

/// The ship's header card: icon, name, `captain · model`, state, then the
/// figures.
fn card(ship: &ShipLive, captain: &str, activity: Option<AnyElement>, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let universe = FleetUniverse::current(cx);
    let avatar = avatar::agent(
        "irc-inspector-captain",
        AgentRank::Captain,
        captain.to_owned(),
    );
    let avatar = match ship.crew {
        Some((busy, people)) => avatar.crew(busy, people),
        None => avatar,
    };
    let icon = avatar::agent_icon(avatar, AgentIcons::current(cx));
    let pill = state_word(ship.activity)
        .map(|word| Pill::new("irc-inspector-state", word).hue(state_tone(ship.activity)));
    let head = h_flex()
        .id("irc-inspector-ship")
        .test_support()
        .w_full()
        .min_w_0()
        .gap_3()
        .items_center()
        .children(icon)
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .child(
                    truncated::text("irc-inspector-ship-name", ship.name.clone())
                        .text_size(tokens.row_font)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(tokens.fg_strong),
                )
                .child(
                    truncated::text("irc-inspector-ship-model", subtitle(ship, universe))
                        .text_size(tokens.secondary_size())
                        .text_color(tokens.muted),
                ),
        )
        .children(pill);
    let facts = figures(ship, universe)
        .into_iter()
        .map(|(label, value)| workspace::fact(label, value, cx));
    let unavailable = ship.unavailable.clone().map(|reason| {
        let reason = reason.unwrap_or_else(|| crew_unavailable(universe).to_owned());
        feedback::empty_line(&tokens, "irc-inspector-unavailable", reason)
    });
    v_flex()
        .w_full()
        .min_w_0()
        .gap_2()
        .child(head)
        .children(facts)
        .children(unavailable)
        .children(activity)
        .into_any_element()
}

/// `captain · claude-opus-5-5`, or `captain` when the API names no model.
pub(super) fn subtitle(ship: &ShipLive, universe: FleetUniverse) -> String {
    let role = AgentRank::Captain.title_in(universe);
    match &ship.model {
        Some(model) => format!("{role} · {model}"),
        None => role.to_owned(),
    }
}

/// The state pill's tones: green while the captain works, yellow while
/// its outcome is uncertain; muted otherwise.
const STATE_TONES: [(Activity, Tone); 2] = [
    (Activity::Running, Tone::Green),
    (Activity::Uncertain, Tone::Yellow),
];

pub(super) fn state_tone(activity: Activity) -> Tone {
    STATE_TONES
        .iter()
        .find(|(state, _)| *state == activity)
        .map_or(Tone::Muted, |(_, tone)| *tone)
}

/// The facts the API gives the card about the captain and crew.
pub(super) fn figures(ship: &ShipLive, universe: FleetUniverse) -> Vec<(&'static str, String)> {
    let reasoning = ship
        .reasoning_effort
        .clone()
        .map(|effort| ("Reasoning", effort));
    let busy = ship.crew.map(|(busy, people)| {
        (
            universe.word("Crew busy", "Runners busy", "Engineers busy"),
            format!("{busy} of {people}"),
        )
    });
    let queued = ship.queued.map(|queued| ("Queued", queued.to_string()));
    let done = ship.done.map(|done| ("Done", done.to_string()));
    [reasoning, busy, queued, done]
        .into_iter()
        .flatten()
        .collect()
}

/// **Crew**: each member, what they are on and since when.
fn crew_section(
    ship: &ShipLive,
    fleet: Option<&str>,
    now: DateTime<Utc>,
    board: &Irc,
    cx: &mut Context<Irc>,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    let universe = FleetUniverse::current(cx);
    let crew = universe.crew().many;
    let title = if ship.crew_partial {
        format!("{crew} · partial roster")
    } else {
        crew.to_owned()
    };
    let section = workspace::section(title, cx);
    if ship.members.is_empty() {
        let note = crew_note(ship, universe);
        return section
            .child(feedback::empty_line(
                &tokens,
                "irc-inspector-crew-none",
                note,
            ))
            .into_any_element();
    }
    let fleet = fleet.filter(|_| FleetApi::current(cx).is_some());
    let focus = &board.inspector_crew_focus;
    let members = crew::list::visible_members(ship, focus.show_all);
    let toggle = (ship.members.len() > crate::live::ship::MAX_CREW).then(|| {
        let label = if focus.show_all {
            "Show fewer members".to_owned()
        } else {
            format!("Show all {} members", ship.members.len())
        };
        action_button("irc-crew-toggle-roster", Intent::Quiet, None, label).on_click(cx.listener(
            |board, _, _, cx| {
                board.inspector_crew_focus.show_all = !board.inspector_crew_focus.show_all;
                cx.notify();
            },
        ))
    });
    section
        .children(toggle)
        .children(members.iter().map(|member| {
            let since = member.since.map(|at| age(at, now)).unwrap_or_default();
            crew::list::row(board, member, (ship, fleet), since, cx)
        }))
        .into_any_element()
}

/// Why a ship shows no crew lines: its crew's detail is kept, not
/// current; it has not arrived; or the ship has no crew.
pub(super) fn crew_note(ship: &ShipLive, universe: FleetUniverse) -> &'static str {
    match ship.crew {
        _ if ship.unavailable.is_some() => crew_unavailable(universe),
        Some((_, people)) if people > 0 && ship.crew_kept => universe.word(
            "The crew's detail is kept from an earlier read and not current, so it is not shown.",
            "The runner details are out of date.",
            "The engineer details are out of date.",
        ),
        Some((_, people)) if people > 0 => universe.word(
            "The crew's detail has not arrived yet.",
            "Runner details have not arrived yet.",
            "Engineer details have not arrived yet.",
        ),
        _ => universe.word(
            "This ship has no crew.",
            "This set has no runners.",
            "This team has no engineers.",
        ),
    }
}

/// That a ship's crew cannot be read, when the API gives no reason.
pub(super) fn crew_unavailable(universe: FleetUniverse) -> &'static str {
    universe.word(
        "Crew status unavailable.",
        "Runner status unavailable.",
        "Engineer status unavailable.",
    )
}

/// What a crew member is on: the task's phase and summary while working,
/// else `idle`.
pub(crate) fn work(member: &CrewLine) -> String {
    let parts: Vec<&str> = [member.phase.as_deref(), member.task.as_deref()]
        .into_iter()
        .flatten()
        .collect();
    match (member.working, parts.is_empty()) {
        (true, false) => parts.join(" · "),
        (true, true) => "working".to_owned(),
        (false, _) => "idle".to_owned(),
    }
}

/// How long since `at` (epoch milliseconds), as rows say it: `35m`, `3h`.
pub(crate) fn age(at: i64, now: DateTime<Utc>) -> String {
    DateTime::<Utc>::from_timestamp_millis(at)
        .map(|at| dates::age(&at.to_rfc3339(), now))
        .unwrap_or_default()
}
