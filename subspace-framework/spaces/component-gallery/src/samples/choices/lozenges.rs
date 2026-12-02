//! `lozenge::LozengeGroup` in each state.

use gpui_kit::{Context, Window, px};
use subspace_dashboard::Tokens;
use subspace_dashboard::lozenge::{Lozenge, LozengeGroup};
use subspace_lucide::IconName;

use crate::ComponentGallery;
use crate::samples::{self, Sample, sample};

const SIZES: [(&str, &str, f32, f32); 3] = [
    ("gallery-sample:lozenge-compact", "Compact · 22 px", 22., 8.),
    (
        "gallery-sample:lozenge-regular",
        "Regular · 28 px",
        28.,
        10.,
    ),
    ("gallery-sample:lozenge-roomy", "Roomy · 34 px", 34., 12.),
];
const THEME_SIZE: &str = "gallery-sample:lozenge-joined";
const THEME_LABEL: &str = "Theme-defined size";

fn controlled(
    group: LozengeGroup,
    id: &'static str,
    gallery: &ComponentGallery,
    cx: &mut Context<ComponentGallery>,
) -> LozengeGroup {
    let values = gallery.retained.values.clone();
    group
        .selected(Some(samples::number(&values, id, 1, cx)))
        .on_select(move |ix, _, cx| samples::store_number(&values, id, *ix, cx))
}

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
    gallery: &ComponentGallery,
    _: &Tokens,
    _: &mut Window,
    cx: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    let group = |id: &'static str, selected: Option<usize>| {
        LozengeGroup::new(id, "Views")
            .selected(selected)
            .on_select(|_, _, _| {})
    };
    let sizes = SIZES.map(|(id, label, height, padding)| {
        sample(
            label,
            controlled(
                LozengeGroup::joined_with_size(id, label, px(height), px(padding)),
                id,
                gallery,
                cx,
            )
            .items(views()),
        )
    });
    sizes
        .into_iter()
        .chain([
            sample(
                THEME_LABEL,
                controlled(
                    LozengeGroup::joined(THEME_SIZE, THEME_LABEL),
                    THEME_SIZE,
                    gallery,
                    cx,
                )
                .items(views()),
            ),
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
        ])
        .collect()
}
