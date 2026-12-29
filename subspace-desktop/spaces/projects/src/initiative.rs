//! The same initiative choice that scopes Issues and Channels.

use gpui_kit::component::Disableable as _;
use gpui_kit::{AnyElement, Context, Div, Window};
use subspace_api_client::initiatives::{Catalog, not_a_member};
use subspace_api_client::may_serve_initiative_channels;
use subspace_framework::dashboard::{Tokens, fields};

use crate::{Projects, menus};

pub(crate) const ANCHOR: &str = "projects-initiative";

pub(super) fn scope(catalog: &Catalog) -> (Option<String>, bool) {
    let selected = catalog.selected().map(|initiative| initiative.id.clone());
    let hidden = not_a_member(subspace_api_client::capabilities(), catalog)
        || (selected.is_none() && may_serve_initiative_channels() && !catalog.memberships_known());
    (selected, hidden)
}

pub(super) fn button(this: &Projects, cx: &mut Context<Projects>) -> Option<AnyElement> {
    let catalog = this.initiatives.read(cx);
    if !catalog.has_memberships() {
        return None;
    }
    let button = catalog
        .button("projects-initiative-button")
        .disabled(this.editing_held())
        .on_click(cx.listener(|this, _, window, cx| open(this, window, cx)));
    Some(this.menu_anchors.trigger(ANCHOR, button, cx))
}

pub(crate) fn open(this: &mut Projects, window: &mut Window, cx: &mut Context<Projects>) {
    let Some((menu, revision)) =
        Catalog::open_picker(&this.initiatives, &this.menu_anchors, ANCHOR, window, cx)
    else {
        return;
    };
    menus::follow(this, Some(menu), window, cx, move |this, value, _, cx| {
        this.initiatives.update(cx, |catalog, cx| {
            if catalog.revision() == revision {
                catalog.pick(value, cx);
            }
        });
    });
}

pub(super) fn warning(this: &Projects, tokens: &Tokens) -> Option<Div> {
    let record = this.record.as_ref()?.as_ref().ok()?;
    (!this.in_scope(&record.project)).then(|| {
        fields::field_error(
            tokens,
            "milestone-initiative-changed",
            "The selected initiative changed. Copy any edits before closing this form.",
        )
    })
}
