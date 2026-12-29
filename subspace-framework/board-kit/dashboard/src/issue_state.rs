//! How an issue's workflow state is drawn, the same in every Space.

use subspace_contracts::issues::StateType;
use subspace_lucide::{IconName, SvgIcon};

use crate::Tone;

/// The glyph and tone of a state's category. `None` is a state whose category
/// is not known.
// qual:api - Consumed by the Spaces that show issues.
pub fn glyph(kind: Option<StateType>) -> (SvgIcon, Tone) {
    match kind {
        Some(StateType::Triage) => (IconName::CircleDotDashed, Tone::Orange),
        Some(StateType::Backlog) => (IconName::CircleDashed, Tone::Muted),
        Some(StateType::Unstarted) => (IconName::Circle, Tone::Fg),
        Some(StateType::Started) => (IconName::Contrast, Tone::Yellow),
        Some(StateType::Completed) => (IconName::CircleCheck, Tone::Accent),
        Some(StateType::Canceled) => (IconName::CircleX, Tone::Muted),
        Some(StateType::Duplicate) => (IconName::CircleSlash, Tone::Muted),
        _ => (IconName::Circle, Tone::Muted),
    }
}

#[cfg(test)]
mod tests {
    use super::{StateType, glyph};

    #[test]
    fn every_category_a_tracker_names_has_a_glyph_or_a_tone_of_its_own() {
        let names = [
            "triage",
            "backlog",
            "unstarted",
            "started",
            "completed",
            "canceled",
            "duplicate",
        ];
        let mut looks: Vec<_> = names
            .iter()
            .map(|name| StateType::parse(name).expect(name))
            .map(|kind| glyph(Some(kind)))
            .collect();
        assert_eq!(StateType::parse("paused"), None);
        looks.push(glyph(None));
        for (at, look) in looks.iter().enumerate() {
            assert!(!looks[..at].contains(look), "{at}");
        }
    }
}
