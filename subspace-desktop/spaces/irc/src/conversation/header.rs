//! Context shared by the dock title, the board's toolbar heading and the
//! heading of a standalone conversation: a fleet channel's glyph, the name,
//! the topic and, on a ship's channel, its captain's live status.

use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::{
    AnyElement, App, Div, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _,
    div, px,
};
use subspace_client_irc::{Member, Target};
use subspace_framework::dashboard::avatar::AgentRank;
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::badge::{Pill, PillTone};
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{Tokens, Tone, avatar, truncated};

mod status;
use super::Conversation;
use subspace_client_fleet::model::Activity;

use crate::fleet::ChannelKind;
use crate::live::ShipLive;
use crate::state::Statuses;

/// What the header shows, read from the hub.
pub(super) struct HeaderFacts {
    pub title: String,
    pub network: String,
    /// The topic without formatting codes.
    pub topic: Option<String>,
    /// What a fleet channel is for, when the Space knows it.
    pub kind: Option<ChannelKind>,
    /// A ship channel's captain's status, while it has one.
    pub live: Option<Live>,
}

/// The most characters of a status the live pill shows; a longer one ends
/// in an ellipsis, and its accessible name keeps the whole status.
const LIVE_MAX_CHARS: usize = 40;
/// The least of the live pill a narrow heading keeps in view, so the
/// status's start still shows once the topic has given way.
const LIVE_MIN_PX: f32 = 96.;

/// A ship's captain's current status, for the header's live pill.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Live {
    pub text: String,
    /// The accessible name: whose status it is, then the status.
    pub spoken: String,
}

/// The live pill of a ship channel: its captain's state and, when the
/// fleet's Fleet API counts the ship's crew, how many are busy, as in
/// `Lark is working · 3 of 4 crew busy`. The captain's state is its nick
/// status while the server vouches for it, else the Fleet API's word for
/// what the captain is doing. Without live data (`ship` is `None`), the
/// vouched status alone, as before; nothing for any other channel, or while
/// there is nothing to say, so no idle state is invented.
pub(super) fn live(
    kind: Option<&ChannelKind>,
    statuses: &Statuses,
    members: &[Member],
    ship: Option<&ShipLive>,
    universe: FleetUniverse,
) -> Option<Live> {
    let Some(ChannelKind::Ship { captain }) = kind else {
        return None;
    };
    let status = vouched_status(captain, statuses, members);
    let lead = status
        .map(str::to_owned)
        .or_else(|| ship.and_then(captain_phrase))?;
    let crew = ship
        .and_then(|ship| ship.crew)
        .map(|counts| crew_busy(counts, universe));
    let parts = |lead: String| {
        std::iter::once(lead)
            .chain(crew.clone())
            .collect::<Vec<_>>()
            .join(" · ")
    };
    let role = universe.word("Captain", "Actor", "Tech lead");
    Some(Live {
        text: parts(shortened(&lead, LIVE_MAX_CHARS)),
        spoken: format!("{role} {captain}: {}", parts(lead.clone())),
    })
}

/// `3 of 4 crew busy`.
fn crew_busy((busy, people): (usize, usize), universe: FleetUniverse) -> String {
    let team = universe.crew().counted(people);
    format!("{busy} of {people} {team} busy")
}

/// What the Fleet API says the ship's captain is doing, as a phrase about
/// the ship, such as `Lark is working`.
fn captain_phrase(ship: &ShipLive) -> Option<String> {
    let phrase = match ship.activity {
        Activity::Running => "is working",
        Activity::Queued => "has work queued",
        Activity::Idle => "is idle",
        Activity::Uncertain => "is uncertain",
        Activity::Unprovisioned => "has not started",
        Activity::Unknown => return None,
    };
    Some(format!("{} {phrase}", ship.name))
}

/// `captain`'s nick status from `statuses`, only while a member of
/// `members` with the captain's nick is signed in to the account of that
/// nick, so a status shows only for the agent the server vouches for.
pub(crate) fn vouched_status<'a>(
    captain: &str,
    statuses: &'a Statuses,
    members: &[Member],
) -> Option<&'a str> {
    let vouched = members.iter().any(|member| {
        member.nick.eq_ignore_ascii_case(captain)
            && member
                .account
                .as_deref()
                .is_some_and(|account| account.eq_ignore_ascii_case(captain))
    });
    vouched.then(|| statuses.get(captain)).flatten()
}

/// `text` cut to at most `max` characters, the last an ellipsis when cut.
fn shortened(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let kept: String = text.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", kept.trim_end())
}

/// The glyph, its tone and its name for a fleet channel's `kind`.
fn kind_glyph(kind: &ChannelKind, universe: FleetUniverse) -> (IconName, Tone, String) {
    let (tone, space, movies, business) = match kind {
        ChannelKind::Ship { .. } => (
            Tone::Blue,
            (IconName::Navigation, "ship channel"),
            (IconName::Star, "set channel"),
            (IconName::Network, "team channel"),
        ),
        ChannelKind::Starbase => (
            Tone::Accent,
            (IconName::Orbit, "Starbase"),
            (IconName::Clapperboard, "Studio"),
            (IconName::Building2, "Office"),
        ),
        ChannelKind::Command => (
            Tone::Accent,
            (IconName::RadioTower, "fleet command"),
            (IconName::Film, "production channel"),
            (IconName::ListChecks, "engineering channel"),
        ),
        ChannelKind::Audit => {
            let label = format!("{} audit", universe.fleet().one);
            return (IconName::Hash, Tone::Muted, label);
        }
    };
    let (icon, label) = match universe {
        FleetUniverse::Space => space,
        FleetUniverse::Movies => movies,
        FleetUniverse::Business => business,
    };
    (icon, tone, label.to_owned())
}

impl HeaderFacts {
    /// The network and topic, for the dock tab's tooltip.
    pub(super) fn context(&self) -> String {
        match self.topic.as_deref().filter(|topic| !topic.is_empty()) {
            Some(topic) => format!("{} · {topic}", self.network),
            None => self.network.clone(),
        }
    }

    /// The quiet text beside the name: the topic, or the network (for the
    /// server buffer, its status) while there is none.
    fn quiet(&self) -> String {
        match self.topic.as_deref().filter(|topic| !topic.is_empty()) {
            Some(topic) => topic.to_owned(),
            None => self.network.clone(),
        }
    }

    fn spoken(&self, universe: FleetUniverse) -> String {
        let kind = self
            .kind
            .as_ref()
            .map(|kind| format!(", {}", kind_glyph(kind, universe).2))
            .unwrap_or_default();
        match self.topic.as_deref().filter(|topic| !topic.is_empty()) {
            Some(topic) => format!("{}{kind}, {}, topic: {topic}", self.title, self.network),
            None => format!("{}{kind}, {}", self.title, self.network),
        }
    }
}

impl Conversation {
    pub(super) fn standalone_header(&self, tokens: &Tokens, cx: &App) -> Option<Div> {
        if self.tab.group.is_some() {
            return None;
        }
        let title = self.heading(true, cx)?;
        Some(
            h_flex()
                .flex_shrink_0()
                .min_h(tokens.toolbar_height)
                .px_3()
                .gap_2()
                .border_b_1()
                .border_color(tokens.line)
                .child(title),
        )
    }

    /// The heading for a host that shows it outside the conversation, as the
    /// board's toolbar does for the conversation in front. With `named`
    /// false the name is left to a control beside it, such as a menu that
    /// already says it.
    pub(crate) fn heading(&self, named: bool, cx: &App) -> Option<AnyElement> {
        let facts = self.header_facts(cx)?;
        if named
            && self.reading_status(cx)
            && let Some(title) = status::briefing_title(self, &facts, cx)
        {
            return Some(title);
        }
        Some(title(&self.buffer.target, &facts, named, cx))
    }
}

/// A fleet channel's mark before the name: a ship channel's captain's agent
/// avatar, or the Starbase's or command channel's glyph in its tone.
fn glyph(kind: &ChannelKind, tokens: &Tokens, universe: FleetUniverse) -> AnyElement {
    if let ChannelKind::Ship { captain } = kind {
        return avatar::agent("irc-header-kind", AgentRank::Captain, captain.clone())
            .small()
            .into_any_element();
    }
    let (icon, tone, _) = kind_glyph(kind, universe);
    div()
        .id("irc-header-kind")
        .test_support()
        .flex_shrink_0()
        .text_color(tokens.tone(tone))
        .child(Icon::from(icon).small())
        .into_any_element()
}

/// The captain's status in the shared pill, after the topic.
fn live_pill(live: &Live) -> Pill {
    Pill::new("irc-header-live", live.text.clone())
        .tone(PillTone::Muted)
        .aria_label(live.spoken.clone())
}

/// The leading part of the header row: a fleet channel's glyph, the avatar
/// for a person and the name in strong text when `named`, then the topic in
/// quiet text on the same line, and a ship captain's live status at its
/// end. The accessible name still says the network.
fn title(target: &Target, facts: &HeaderFacts, named: bool, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let universe = FleetUniverse::current(cx);
    let person = match target {
        Target::Query(nick) if named => Some(nick.clone()),
        _ => None,
    };
    h_flex()
        .id("irc-header")
        .role(Role::Heading)
        .aria_label(facts.spoken(universe))
        .test_support()
        .w_full()
        .min_w_0()
        .gap_2()
        .overflow_hidden()
        .children(
            facts
                .kind
                .as_ref()
                .map(|kind| glyph(kind, &tokens, universe)),
        )
        .children(person.map(|nick| avatar::member(nick, &tokens)))
        .children(named.then(|| {
            div()
                .flex_shrink_0()
                .whitespace_nowrap()
                .text_size(tokens.row_font)
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child(facts.title.clone())
        }))
        .child(
            truncated::text("irc-header-context", facts.quiet())
                .flex_1()
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted),
        )
        .children(facts.live.as_ref().map(|live| {
            // The pill shares the row with the topic: the topic gives way
            // first, then the pill is clipped rather than pushing the row.
            div()
                .flex()
                .min_w(px(LIVE_MIN_PX))
                .overflow_hidden()
                .child(live_pill(live))
        }))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    fn live(
        kind: Option<&ChannelKind>,
        statuses: &Statuses,
        members: &[Member],
        ship: Option<&ShipLive>,
    ) -> Option<super::Live> {
        super::live(kind, statuses, members, ship, Default::default())
    }

    use subspace_client_irc::Member;

    use super::{HeaderFacts, Live};
    use crate::fleet::ChannelKind;
    use crate::live::ShipLive;
    use crate::state::Statuses;

    fn facts(topic: Option<&str>) -> HeaderFacts {
        HeaderFacts {
            title: "#subspace".to_owned(),
            network: "Acme IRC".to_owned(),
            topic: topic.map(str::to_owned),
            kind: None,
            live: None,
        }
    }

    #[test]
    fn a_ship_channel_s_live_pill_says_its_captain_s_status_and_nothing_without_one() {
        let ship = ChannelKind::Ship {
            captain: "aurora-lark".into(),
        };
        let mut statuses = Statuses::default();
        let lark = |account: Option<&str>| Member {
            nick: "Aurora-Lark".into(),
            prefixes: String::new(),
            away: false,
            account: account.map(str::to_owned),
        };
        let signed = [lark(Some("aurora-lark"))];
        assert_eq!(
            live(Some(&ship), &statuses, &signed, None),
            None,
            "no invented idle state"
        );
        statuses.set("Aurora-Lark", Some("Lark is delegating NAV-2"));
        statuses.set("aurora-admiral", Some("Reviewing the plan"));
        assert_eq!(
            live(Some(&ship), &statuses, &signed, None),
            Some(Live {
                text: "Lark is delegating NAV-2".into(),
                spoken: "Captain aurora-lark: Lark is delegating NAV-2".into(),
            })
        );
        for unvouched in [lark(None), lark(Some("mira"))] {
            assert_eq!(live(Some(&ship), &statuses, &[unvouched], None), None);
        }
        assert_eq!(live(Some(&ship), &statuses, &[], None), None, "not here");
        assert_eq!(
            live(Some(&ChannelKind::Starbase), &statuses, &signed, None),
            None
        );
        assert_eq!(live(None, &statuses, &signed, None), None);
    }

    #[test]
    fn a_long_status_ends_in_an_ellipsis_and_is_still_said_whole() {
        let ship = ChannelKind::Ship {
            captain: "aurora-lark".into(),
        };
        let long =
            "Lark is delegating NAV-2 to Juniper while Wren reviews NAV-7 and Quill runs the tests";
        let mut statuses = Statuses::default();
        statuses.set("aurora-lark", Some(long));
        let signed = [Member {
            nick: "aurora-lark".into(),
            prefixes: String::new(),
            away: false,
            account: Some("aurora-lark".into()),
        }];
        let Some(live) = live(Some(&ship), &statuses, &signed, None) else {
            panic!("a vouched captain's status shows");
        };
        assert!(live.text.chars().count() <= super::LIVE_MAX_CHARS);
        assert!(live.text.ends_with('…'));
        let whole = statuses.get("aurora-lark").unwrap_or_default();
        assert!(whole.chars().count() > super::LIVE_MAX_CHARS);
        assert!(
            live.spoken.ends_with(whole),
            "the accessible name keeps it all"
        );
        assert_eq!(super::shortened("Short", 40), "Short");
    }

    #[test]
    fn beside_the_name_the_topic_shows_alone_and_the_network_stands_in_for_none() {
        assert_eq!(facts(Some("Release day")).quiet(), "Release day");
        assert_eq!(facts(Some("")).quiet(), "Acme IRC");
        assert_eq!(facts(None).quiet(), "Acme IRC");
        assert_eq!(
            facts(Some("Release day")).context(),
            "Acme IRC · Release day",
            "the tab's tooltip still names the network"
        );
    }

    #[test]
    fn the_crew_count_names_one_member_in_the_singular() {
        use subspace_framework::dashboard::avatar::FleetUniverse;
        for (universe, one, many) in [
            (
                FleetUniverse::Space,
                "1 of 1 crew member busy",
                "3 of 4 crew busy",
            ),
            (
                FleetUniverse::Movies,
                "1 of 1 runner busy",
                "3 of 4 runners busy",
            ),
            (
                FleetUniverse::Business,
                "1 of 1 engineer busy",
                "3 of 4 engineers busy",
            ),
        ] {
            assert_eq!(super::crew_busy((1, 1), universe), one);
            assert_eq!(super::crew_busy((3, 4), universe), many);
        }
    }

    #[test]
    fn with_live_data_the_pill_says_the_captain_s_state_and_the_crew_busy() {
        use subspace_client_fleet::model::Activity;
        let ship = ChannelKind::Ship {
            captain: "aurora-lark".into(),
        };
        let lark = crate::live::tests::lark();
        let mut statuses = Statuses::default();
        let signed = [Member {
            nick: "aurora-lark".into(),
            prefixes: String::new(),
            away: false,
            account: Some("aurora-lark".into()),
        }];
        assert_eq!(
            live(Some(&ship), &statuses, &signed, Some(&lark)),
            Some(Live {
                text: "Lark is working · 3 of 4 crew busy".into(),
                spoken: "Captain aurora-lark: Lark is working · 3 of 4 crew busy".into(),
            }),
            "the Fleet API's word while the captain sets no status"
        );
        statuses.set("aurora-lark", Some("Lark is delegating"));
        assert_eq!(
            live(Some(&ship), &statuses, &signed, Some(&lark)).map(|live| live.text),
            Some("Lark is delegating · 3 of 4 crew busy".into()),
            "a vouched status leads"
        );
        let idle = crate::live::ShipLive {
            activity: Activity::Idle,
            crew: None,
            ..lark.clone()
        };
        assert_eq!(
            live(Some(&ship), &Statuses::default(), &[], Some(&idle)).map(|live| live.text),
            Some("Lark is idle".into()),
            "no crew count without one from the API"
        );
        let unknown = crate::live::ShipLive {
            activity: Activity::Unknown,
            ..idle
        };
        assert_eq!(
            live(Some(&ship), &Statuses::default(), &[], Some(&unknown)),
            None
        );
        assert_eq!(
            live(
                Some(&ChannelKind::Starbase),
                &statuses,
                &signed,
                Some(&lark)
            ),
            None
        );
    }
}
