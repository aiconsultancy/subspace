//! Issue-level images, with a small preview for raster attachments.

use std::collections::HashSet;

use gpui_kit::component::{Sizable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement, ObjectFit, ParentElement as _,
    Styled as _, StyledImage as _, TestSupportExt as _, div, img, rems,
};
use subspace_api_client::{hub::IssueSnapshot, model::IssueMedia};
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{ActionState, Intent, action_button},
    },
    lucide::IconName,
};

use super::{Preview, TilePlacement, key, tile, visible_request};
use crate::Issues;

const THUMBNAIL_WIDTH_REMS: f32 = 3.75;
const THUMBNAIL_HEIGHT_REMS: f32 = 2.6;

pub(crate) fn panel(
    issues: &Issues,
    open: &IssueSnapshot,
    cx: &mut Context<Issues>,
) -> Option<AnyElement> {
    let images = open.images();
    if !images.is_visible() {
        return None;
    }
    let files: HashSet<_> = open
        .files()
        .items()
        .iter()
        .map(|file| file.media_id.as_str())
        .collect();
    let gallery: Vec<_> = images
        .items()
        .iter()
        .filter(|image| !files.contains(image.media.media_id.as_str()))
        .collect();
    if gallery.is_empty() && !(images.is_loading() || images.is_failed() || images.has_more()) {
        return None;
    }
    let tokens = Tokens::current(cx);
    let mut panel = v_flex()
        .id("issue-images")
        .test_support()
        .gap_3()
        .min_w_0()
        .child(crate::view::section_heading(
            format!(
                "Images · {}{}",
                gallery.len(),
                if images.is_partial() { "+" } else { "" }
            ),
            IconName::Images,
            &tokens,
        ));
    panel = panel.child(h_flex().items_start().gap_2().flex_wrap().children(
        gallery.into_iter().map(|image| {
            tile(
                issues,
                image.media.clone(),
                &image.alt_text,
                TilePlacement::Images,
                cx,
            )
        }),
    ));
    if images.is_loading() || images.is_failed() || images.has_more() {
        panel = panel.child(more_images(images.is_loading(), images.is_failed(), cx));
    }
    Some(panel.into_any_element())
}

fn more_images(loading: bool, failed: bool, cx: &Context<Issues>) -> impl IntoElement {
    let label = if failed {
        "Retry"
    } else if loading {
        "Loading images…"
    } else {
        "Look further for images"
    };
    let button = action_button(
        "issue-images-more",
        Intent::Neutral,
        Some(IconName::Images),
        label,
    )
    .small()
    .on_click(cx.listener(|this, _, _, _| {
        if let Some(hub) = &this.hub {
            _ = hub.load_images(None);
        }
    }));
    if loading {
        ActionState::Busy.apply(button)
    } else {
        button
    }
}

pub(in crate::media) fn attachment_thumbnail(
    issues: &Issues,
    media: &IssueMedia,
    tokens: &Tokens,
) -> Div {
    use gpui_kit::component::{Icon, Sizable as _};
    let frame = div()
        .relative()
        .w(rems(THUMBNAIL_WIDTH_REMS))
        .h(rems(THUMBNAIL_HEIGHT_REMS))
        .flex_shrink_0()
        .overflow_hidden()
        .rounded(tokens.surface_radius)
        .bg(tokens.surface);
    match issues.media.cache.get(&key(media)) {
        Some(Preview::Ready(image)) => frame.child(
            img(image.clone())
                .size_full()
                .object_fit(ObjectFit::Contain),
        ),
        preview => frame
            .flex()
            .items_center()
            .justify_center()
            .text_color(tokens.muted)
            .child(Icon::from(IconName::Image).small())
            .children(
                preview
                    .is_none()
                    .then(|| visible_request(issues, media.clone())),
            ),
    }
}
