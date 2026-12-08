//! The glyphs and tones the Issues views draw for the list's tabs and
//! priorities. The choices themselves come from `subspace-issues-core`.

use subspace_framework::dashboard::Tone;
use subspace_framework::lucide::{IconName, SvgIcon};

pub(crate) use subspace_issues_core::model::{
    IssuePriority, ProjectScope, StateKind, SubIssues, Tab, chosen_project,
};

/// How a priority reads: its name, glyph and tone. The glyph is never the
/// only way to read it: the row's accessible name says the name.
pub(crate) struct PriorityLook {
    pub(crate) icon: SvgIcon,
    pub(crate) tone: Tone,
}

/// Each priority's glyph and tone, in [`IssuePriority`]'s order.
const PRIORITY_LOOKS: [(SvgIcon, Tone); 5] = [
    (IconName::Ellipsis, Tone::Muted),
    (IconName::CircleAlert, Tone::Orange),
    (IconName::SignalHigh, Tone::Muted),
    (IconName::SignalMedium, Tone::Muted),
    (IconName::SignalLow, Tone::Muted),
];

pub(crate) fn priority_look(priority: IssuePriority) -> PriorityLook {
    let (icon, tone) = PRIORITY_LOOKS[priority as usize];
    PriorityLook { icon, tone }
}

/// Each tab's glyph, in [`Tab`]'s order. Its label, key and empty message come
/// from the shared model.
const TAB_ICONS: [SvgIcon; 4] = [
    IconName::UserRound,
    IconName::Contrast,
    IconName::CircleDashed,
    IconName::List,
];

pub(crate) fn tab_icon(tab: Tab) -> SvgIcon {
    TAB_ICONS[tab as usize]
}
