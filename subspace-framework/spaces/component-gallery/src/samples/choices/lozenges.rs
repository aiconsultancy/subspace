//! `lozenge::LozengeGroup` in each state.

use gpui_kit::{Context, Window};
use subspace_dashboard::Tokens;
use subspace_dashboard::lozenge::{Lozenge, LozengeGroup};
use subspace_lucide::IconName;

use crate::ComponentGallery;
use crate::samples::{Sample, sample};

fn views() -> [Lozenge; 3] {
    [
        Lozenge::new("open", "Open")
            .icon(IconName::CircleDot)
            .count("12"),
        Lozenge::new("mine", "Mine").icon(IconName::User).count("3"),
        Lozenge::new("closed", "Closed").icon(IconName::CircleCheck),
    ]
}

/// A row of lozenge radio buttons: no choice yet, chosen, with a disabled
/// choice, and labels only. Left and Right move the choice; Space or Enter
/// chooses the focused one.
pub(crate) fn lozenge_groups(
    _: &ComponentGallery,
    _: &Tokens,
    _: &mut Window,
    _: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    let group = |id: &'static str, selected: Option<usize>| {
        LozengeGroup::new(id, "Views")
            .selected(selected)
            .on_select(|_, _, _| {})
    };
    vec![
        sample(
            "No choice yet",
            group("gallery-sample:lozenge-none", None).items(views()),
        ),
        sample(
            "Chosen, with icons and counts",
            group("gallery-sample:lozenge-chosen", Some(0)).items(views()),
        ),
        sample(
            "A disabled choice",
            group("gallery-sample:lozenge-disabled", Some(0)).items(
                views()
                    .into_iter()
                    .enumerate()
                    .map(|(index, item)| item.disabled(index == 2)),
            ),
        ),
        sample(
            "Labels only",
            group("gallery-sample:lozenge-labels", Some(1))
                .items([Lozenge::new("side", "Side"), Lozenge::new("top", "Top")]),
        ),
    ]
}
