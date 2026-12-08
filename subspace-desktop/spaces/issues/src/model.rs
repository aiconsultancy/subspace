//! The glyphs and tones the Issues views draw for the list's tabs and
//! priorities. The choices themselves, including each priority's name, come
//! from `subspace-issues-core`.

use subspace_framework::dashboard::Tone;
use subspace_framework::lucide::{IconName, SvgIcon};

pub(crate) use subspace_issues_core::model::{
    IssuePriority, ProjectScope, StateKind, SubIssues, Tab, chosen_project,
};

/// How a priority reads in the views: the glyph and tone drawn beside its
/// name, which the shared model supplies. The glyph is never the only way to
/// read it: the row's accessible name says the name.
pub(crate) struct PriorityLook {
    pub(crate) icon: SvgIcon,
    pub(crate) tone: Tone,
}

/// Each priority's glyph and tone, matched exhaustively so a new variant in
/// the shared model fails to compile here.
pub(crate) fn priority_look(priority: IssuePriority) -> PriorityLook {
    let (icon, tone) = match priority {
        IssuePriority::None => (IconName::Ellipsis, Tone::Muted),
        IssuePriority::Urgent => (IconName::CircleAlert, Tone::Orange),
        IssuePriority::High => (IconName::SignalHigh, Tone::Muted),
        IssuePriority::Medium => (IconName::SignalMedium, Tone::Muted),
        IssuePriority::Low => (IconName::SignalLow, Tone::Muted),
    };
    PriorityLook { icon, tone }
}

/// Each tab's glyph, matched exhaustively so a new variant in the shared
/// model fails to compile here.
// qual:allow(dry, boilerplate) reason: "Exhaustive so a new shared variant fails to compile here; a table would silently drift."
// qual:allow(dry, repeated_matches) reason: "Exhaustive so a new shared variant fails to compile here; the match is the point."
pub(crate) fn tab_icon(tab: Tab) -> SvgIcon {
    match tab {
        Tab::MyIssues => IconName::UserRound,
        Tab::Active => IconName::Contrast,
        Tab::Backlog => IconName::CircleDashed,
        Tab::All => IconName::List,
    }
}
