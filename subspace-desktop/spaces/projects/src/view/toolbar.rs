//! The pane's toolbar, on one line under the tab strip. Back and the view
//! menu keep their places at its start. Then come the initiative picker and
//! the evidence filters, which move into the overflow menu as the pane
//! narrows, or the open document's breadcrumb, or what its draft is.

use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Context, FontWeight, IntoElement as _, ParentElement as _, Styled as _,
    WeakEntity, div,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, icon_button},
    icon_button::IconButton,
    overflow_toolbar::{OverflowToolbar, OverflowUnit},
    truncated,
    workspace::Toolbar,
};
use subspace_framework::lucide::IconName;

use super::project_label;
use crate::{ProjectSection, Projects, initiative, menus, navigation::Shown};

pub(super) fn render(this: &mut Projects, cx: &mut Context<Projects>) -> Toolbar {
    let view_menu = this
        .needs_view_menu(cx)
        .then(|| menus::view_button(this, cx));
    let content = match this.shown() {
        Shown::Document(document) => {
            let draft = document.draft_bar(cx).map(|draft| says(draft.says, cx));
            draft.unwrap_or_else(|| document_breadcrumb(this, view_menu.is_none(), cx))
        }
        Shown::Section(_) | Shown::Milestone(_) => controls(this, cx),
    };
    Toolbar::new("projects-toolbar")
        .one_line()
        .when_some(back_button(this, cx), Toolbar::fixed)
        .when_some(view_menu, Toolbar::fixed)
        .leading(content)
}

fn back_button(this: &Projects, cx: &Context<Projects>) -> Option<IconButton> {
    let id = match this.shown() {
        Shown::Document(_) => "project-document-back",
        Shown::Section(_) | Shown::Milestone(_) => "milestone-back",
    };
    this.back_label().map(|label| {
        icon_button(id, Intent::Quiet, IconName::ArrowLeft, label)
            .on_click(cx.listener(|this, _, window, cx| this.go_back(window, cx)))
    })
}

/// What the draft on show is, in place of where its document is.
fn says(draft: String, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    div()
        .min_w_0()
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(truncated::text("projects-draft", draft))
        .into_any_element()
}

/// Where the open document is: its project, then Documents, unless the view
/// menu before it says so.
fn document_breadcrumb(this: &Projects, section: bool, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let project = this
        .directory_projects()
        .find(|project| Some(&project.id) == this.selected.as_ref())
        .map(project_label)
        .unwrap_or_default();
    h_flex()
        .min_w_0()
        .gap_1()
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(truncated::text("projects-breadcrumb-project", project))
        .when(section, |breadcrumb| {
            breadcrumb
                .child(Icon::from(IconName::ChevronRight).xsmall())
                .child(
                    div()
                        .flex_shrink_0()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(tokens.fg_strong)
                        .child(ProjectSection::Documents.label()),
                )
        })
        .into_any_element()
}

/// The controls that move into the overflow menu as the pane narrows.
fn controls(this: &mut Projects, cx: &mut Context<Projects>) -> AnyElement {
    let units = leading_units(this, cx);
    let leading = OverflowToolbar::sync(&mut this.leading, units, cx);
    // A hidden initiative picker opens from the overflow menu's chevron.
    this.menu_anchors.set_toolbar(&leading);
    div()
        .min_w_0()
        .max_w_full()
        .child(leading)
        .into_any_element()
}

/// The initiative, then the evidence filters while they apply.
fn leading_units(this: &Projects, cx: &Context<Projects>) -> Vec<OverflowUnit> {
    let owner = cx.entity().downgrade();
    let filters = crate::evidence::view::filter_units(this, &owner);
    initiative_unit(this, owner, cx)
        .into_iter()
        .chain(filters.into_iter().flatten())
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
