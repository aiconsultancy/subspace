//! The pane's toolbar is its strip. Back leads when a milestone is open. The initiative and project views
//! move into the overflow menu as the pane narrows.

use gpui_kit::component::Disableable as _;
use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{App, Context, ParentElement as _, Styled as _, WeakEntity, div};
use subspace_framework::dashboard::{
    action::{Intent, action_button, icon_button},
    overflow_toolbar::{OverflowToolbar, OverflowUnit, PopupEntry},
    workspace,
};
use subspace_framework::lucide::IconName;

use crate::{ProjectSection, Projects, initiative, navigation::Destination};

pub(super) fn render(this: &mut Projects, cx: &mut Context<Projects>) -> workspace::Toolbar {
    let units = leading_units(this, cx);
    let leading = OverflowToolbar::sync(&mut this.leading, units, cx);
    // A hidden initiative picker opens from the overflow menu's chevron.
    this.menu_anchors.set_toolbar(&leading);
    let mut bar = workspace::Toolbar::new("projects-toolbar").strip();
    if this.milestone_pages.detail.is_some() {
        let label = format!("Back to {}", this.section.label().to_lowercase());
        bar = bar.leading(
            icon_button("milestone-back", Intent::Quiet, IconName::ArrowLeft, label)
                .on_click(cx.listener(|this, _, _, cx| this.close_milestone(cx))),
        );
    }
    bar.leading(div().min_w_0().max_w_full().child(leading))
}

/// The initiative and the open project's views, in that order.
fn leading_units(this: &Projects, cx: &mut Context<Projects>) -> Vec<OverflowUnit> {
    let owner = cx.entity().downgrade();
    let initiative = initiative_unit(this, owner.clone(), cx);
    initiative
        .into_iter()
        .chain(
            ProjectSection::ALL
                .into_iter()
                .filter_map(|section| page_unit(this, section, owner.clone())),
        )
        .collect()
}

/// The initiative picker, once there are initiatives to pick from. Its key
/// is the picker's anchor, so a hidden picker opens from the chevron.
fn initiative_unit(this: &Projects, owner: WeakEntity<Projects>, cx: &App) -> Option<OverflowUnit> {
    let catalog = this.initiatives.read(cx);
    if !catalog.has_memberships() {
        return None;
    }
    let opener = owner.clone();
    Some(catalog.overflow_unit(
        initiative::ANCHOR,
        this.editing_held(),
        move |_, cx| {
            owner
                .update(cx, |this, cx| initiative::button(this, cx))
                .ok()
                .flatten()
        },
        move |window, cx| {
            _ = opener.update(cx, |this, cx| initiative::open(this, window, cx));
        },
    ))
}

/// Project pages, with the current view latched.
fn page_unit(
    this: &Projects,
    section: ProjectSection,
    owner: WeakEntity<Projects>,
) -> Option<OverflowUnit> {
    this.selected.as_ref()?;
    if this.available_page(section) != section {
        return None;
    }
    let blocked = this.editing_held();
    let label = section.label();
    let active = if this.milestone_pages.detail.is_some() {
        ProjectSection::Milestones
    } else {
        this.section
    };
    let open = section == active;
    let show = move |owner: &WeakEntity<Projects>, cx: &mut App| {
        _ = owner.update(cx, |this, cx| {
            this.show_page(Destination::Page(section), cx)
        });
    };
    let menu_owner = owner.clone();
    let entry = PopupEntry::new(move || {
        let owner = menu_owner.clone();
        PopupMenuItem::new(label)
            .checked(open)
            .disabled(blocked)
            .on_click(move |_, _, cx| show(&owner, cx))
    });
    Some(OverflowUnit::inline(
        label,
        OverflowUnit::UNMEASURED_WIDTH,
        move |_, _| {
            let owner = owner.clone();
            action_button(label, Intent::Quiet, None, label)
                .latched(open)
                .disabled(blocked)
                .on_click(move |_, _, cx| show(&owner, cx))
        },
        vec![entry],
    ))
}
