mod gallery;

pub(super) use gallery::attachment_thumbnail;
pub(crate) use gallery::panel;

use super::{MediaView, Preview, key, viewer::ImageSet};
use crate::Issues;
use gpui_kit::component::{Sizable as _, button::ButtonVariants as _, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Context, Div, FocusHandle, IntoElement as _, ObjectFit, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, StyledImage as _, TestSupportExt as _, Window,
    canvas, img, rems,
};
use subspace_api_client::model::IssueMedia;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    icon_button::IconButton,
};
use subspace_framework::lucide::IconName;
const PREVIEW_HEIGHT_REM: f32 = 7.;
const VIEWPORT_PREFETCH_SCREENS: f32 = 2.;

pub(crate) fn descriptor(issues: &Issues, id: &str) -> Option<IssueMedia> {
    let open = issues.issue_view.snapshot.as_ref()?;
    open.files()
        .items()
        .iter()
        .chain(
            open.timeline()
                .page()
                .into_iter()
                .flat_map(|page| page.items.iter())
                .filter_map(|entry| entry.comment.as_ref())
                .filter(|comment| comment.deleted_at.is_none())
                .flat_map(|comment| comment.media.iter()),
        )
        .chain(open.images().items().iter().map(|image| &image.media))
        .chain(
            open.timeline()
                .projected()
                .iter()
                .filter(|comment| comment.deleted_at.is_none())
                .flat_map(|comment| &comment.media),
        )
        .find(|media| media.media_id == id)
        .cloned()
}

pub(crate) fn markdown(
    text: subspace_framework::dashboard::rich::RichText,
    issues: &Issues,
) -> subspace_framework::dashboard::rich::RichText {
    super::plugin::install(text, &issues.weak)
}

pub(crate) fn file_chip(label: &str, cx: &App) -> Div {
    let tokens = Tokens::current(cx);
    subspace_framework::dashboard::media::file_chip(label.to_owned(), &tokens)
}

pub(crate) enum TilePlacement<'a> {
    Inline,
    Images,
    Evidence(&'a str),
}

impl TilePlacement<'_> {
    fn focus(&self, media: &MediaView, id: &str) -> Option<FocusHandle> {
        match self {
            Self::Inline => media.focus.get(id),
            Self::Images => media.focus.get(&format!("panel:{id}")),
            Self::Evidence(_) => media.evidence_focus.get(id),
        }
        .cloned()
    }

    fn test_prefix(&self) -> (&'static str, &'static str) {
        match self {
            Self::Inline => ("image-inline", "image-inline-open"),
            Self::Images => ("image-tile", "image-panel-open"),
            Self::Evidence(_) => ("issue-evidence-image", "issue-evidence-image-open"),
        }
    }

    fn source(&self, media: &IssueMedia) -> ImageSet {
        match self {
            Self::Evidence(entry) => ImageSet::EvidenceEntry((*entry).to_owned()),
            _ => ImageSet::for_media(media),
        }
    }
}

#[derive(Clone)]
struct TileOpener {
    media: IssueMedia,
    alt: String,
    source: ImageSet,
    focus: Option<FocusHandle>,
}

impl TileOpener {
    fn open(&self, issues: &mut Issues, window: &mut Window, cx: &mut Context<Issues>) {
        if let Some(focus) = &self.focus {
            focus.focus(window, cx);
        }
        issues.open_image_in(
            (self.media.clone(), self.alt.clone()),
            self.source.clone(),
            window,
            cx,
        );
    }
}

pub(crate) fn tile(
    issues: &Issues,
    media: IssueMedia,
    alt: &str,
    placement: TilePlacement<'_>,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    let preview = issues.media.cache.get(&key(&media));
    let inline = matches!(placement, TilePlacement::Inline);
    let (tile_id, open_id) = placement.test_prefix();
    let mut tile = subspace_framework::dashboard::media::tile(
        format!("{tile_id}:{}", media.media_id),
        alt.to_owned(),
        &tokens,
    )
    .test_support();
    if inline && let Some(anchor) = issues.media.anchors.get(&media.media_id) {
        tile = tile.anchor_scroll(Some(anchor.clone()));
    }
    let ready = matches!(preview, Some(Preview::Ready(_)));
    tile = tile
        .when(ready && !inline, |tile| tile.min_h_0())
        .child(preview_body(preview, &media, &tokens))
        .when(ready && inline, |tile| tile.child(media.file_name.clone()));
    let opener = TileOpener {
        source: placement.source(&media),
        focus: placement.focus(&issues.media, &media.media_id),
        alt: alt.to_owned(),
        media: media.clone(),
    };
    tile = tile.child(tile_action(
        format!("{open_id}:{}", media.media_id),
        opener.clone(),
        preview,
        inline,
        cx,
    ));
    tile = tile.on_click(cx.listener(move |this, _, window, cx| {
        cx.stop_propagation();
        opener.open(this, window, cx);
    }));
    if preview.is_none() {
        tile = tile.child(visible_request(issues, media));
    }
    tile.into_any_element()
}

fn visible_request(issues: &Issues, media: IssueMedia) -> impl gpui_kit::IntoElement {
    let weak = issues.weak.clone();
    let scope = issues.media.scope;
    let issue = issues.media.issue.clone();
    let revision = issues.media.revision;
    canvas(
        move |bounds, window, cx| {
            let height = window.viewport_size().height;
            if bounds.origin.y < height * VIEWPORT_PREFETCH_SCREENS && bounds.bottom() > -height {
                cx.defer(move |cx| {
                    let _ = weak.update(cx, |this, cx| {
                        if this.media.scope == scope
                            && this.media.issue == issue
                            && this.media.revision == revision
                        {
                            this.ensure_image(media, cx);
                        }
                    });
                });
            }
        },
        |_, (), _, _| {},
    )
    .absolute()
    .size_full()
}

pub(super) fn preview_body(
    preview: Option<&Preview>,
    media: &IssueMedia,
    tokens: &Tokens,
) -> AnyElement {
    match preview {
        Some(Preview::Ready(image)) => img(image.clone())
            .w_full()
            .h(rems(PREVIEW_HEIGHT_REM))
            .object_fit(ObjectFit::Contain)
            .into_any_element(),
        _ => {
            let label = match preview {
                Some(Preview::TooLarge) => "Too large to preview here",
                Some(Preview::Failed) => "Couldn’t load image",
                Some(Preview::Evicted) => "Preview cleared to save memory",
                _ => "Loading image…",
            };
            v_flex()
                .min_h(rems(PREVIEW_HEIGHT_REM))
                .justify_center()
                .text_color(tokens.muted)
                .gap_1()
                .child(label)
                .child(media.file_name.clone())
                .child(subspace_issues_core::markdown::format_file_size(
                    media.size_bytes.max(0) as u64,
                ))
                .into_any_element()
        }
    }
}

pub(crate) use super::viewer::render as viewer;

fn tile_action(
    id: String,
    opener: TileOpener,
    preview: Option<&Preview>,
    inline: bool,
    cx: &mut Context<Issues>,
) -> IconButton {
    let failed = matches!(preview, Some(Preview::Failed));
    let button = match preview {
        Some(Preview::Ready(_)) if !inline => {
            let name = format!("Open {}", opener.media.file_name);
            IconButton::new(id)
                .secondary()
                .icon(IconName::Expand)
                .accessibility_label(name.clone())
                .tooltip(name)
                .absolute()
                .top_2()
                .right_2()
        }
        Some(Preview::Failed) => {
            action_button(id, Intent::Neutral, Some(IconName::RotateCw), "Retry")
        }
        _ => action_button(id, Intent::Neutral, Some(IconName::Expand), "Open image"),
    };
    button
        .small()
        .map(|button| match &opener.focus {
            Some(focus) => button.track_focus(focus),
            None => button,
        })
        .on_click(cx.listener(move |this, _, window, cx| {
            cx.stop_propagation();
            if failed {
                this.retry_image(opener.media.clone(), cx);
            } else {
                opener.open(this, window, cx);
            }
        }))
}
