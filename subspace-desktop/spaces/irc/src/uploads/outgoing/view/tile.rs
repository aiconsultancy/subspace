//! Attachment thumbnails in the shared Channels tray.

use super::super::{Item, ItemState, Owner, Pending};
use crate::uploads::intake::Preview;
use gpui_kit::component::attachment::{
    Attachment, AttachmentActions, AttachmentContent, AttachmentMedia, AttachmentStatus,
    AttachmentTitle,
};
use gpui_kit::component::{Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::{icon_button::IconButton, media::size_text};
use subspace_framework::lucide::IconName;

pub(super) fn thumbnail<O: Owner>(item: &Item, idle: bool, cx: &mut Context<O>) -> AnyElement {
    let (media, name, tooltip, status) = face(item);
    let id = item.id;
    let label = SharedString::from(format!("{name}: {}", tooltip.replace('\n', ". ")));
    let remove = idle.then(|| remove_button(id, &name, cx));
    let card = Attachment::new()
        .id(SharedString::from(format!("irc-attachment-card:{id}")))
        .xsmall()
        .status(status)
        .media(media)
        .content(AttachmentContent::new().title(AttachmentTitle::new(name)))
        .tooltip(tooltip)
        .when_some(remove, |card, remove| {
            card.actions(AttachmentActions::new().child(remove))
        });
    div()
        .id(SharedString::from(format!("irc-attachment:{id}")))
        .aria_label(label)
        .child(card)
        .test_support()
        .into_any_element()
}

/// A visible, labelled ×, rather than the Kit's hover-only "Remove".
fn remove_button<O: Owner>(id: usize, name: &str, cx: &mut Context<O>) -> IconButton {
    IconButton::new(SharedString::from(format!("irc-attachment-remove:{id}")))
        .icon(IconName::X)
        .compact()
        .flat()
        .accessibility_label(format!("Remove {name}"))
        .on_click(cx.listener(move |this, _, window, cx| {
            super::super::remove(this, id, window, cx);
        }))
}

/// The thumbnail's media, name, tooltip and status.
fn face(item: &Item) -> (AttachmentMedia, String, String, AttachmentStatus) {
    match &item.state {
        ItemState::Preparing(_) => (
            AttachmentMedia::new().child(Icon::from(IconName::File)),
            "Preparing…".to_owned(),
            "Preparing attachment…".to_owned(),
            AttachmentStatus::Processing,
        ),
        ItemState::Failed(error) => (
            AttachmentMedia::new().child(Icon::from(IconName::FileX)),
            "Can’t attach".to_owned(),
            error.to_string(),
            AttachmentStatus::Failed,
        ),
        ItemState::Ready(p) => ready(p),
    }
}

fn ready(p: &Pending) -> (AttachmentMedia, String, String, AttachmentStatus) {
    let media = match &p.preview {
        Preview::Image(image) => AttachmentMedia::new().src(image.clone()),
        Preview::Text(_) => AttachmentMedia::new().child(Icon::from(IconName::FileText)),
        Preview::File => AttachmentMedia::new().child(Icon::from(IconName::File)),
    };
    let name = p.draft.name().to_owned();
    let mut tooltip = format!("{name} · {}", size_text(p.draft.bytes().len()));
    if let Some(error) = &p.error {
        tooltip = format!("{tooltip}\n{error}");
    }
    let status = if p.busy {
        AttachmentStatus::Uploading
    } else if p.error.is_some() {
        AttachmentStatus::Failed
    } else {
        AttachmentStatus::Complete
    };
    (media, name, tooltip, status)
}
