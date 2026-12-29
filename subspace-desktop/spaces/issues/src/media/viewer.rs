mod focus;
mod gallery;
mod view;
use crate::Issues;
pub(crate) use gallery::ImageSet;
use gpui_kit::{AnyWindowHandle, Context, FocusHandle, Window};
use subspace_api_client::{hub::IssueSnapshot, media::IssueImage, model::IssueMedia};
pub(crate) use view::render;

pub(super) struct Viewer {
    pub media: IssueMedia,
    pub alt: String,
    pub comment: Option<String>,
    pub close: FocusHandle,
    pub previous: FocusHandle,
    pub next: FocusHandle,
    pub show: FocusHandle,
    pub return_to: Option<FocusHandle>,
    pub waiting_next: bool,
    source: ImageSet,
    window: AnyWindowHandle,
    pub pending_anchor: Option<String>,
    pub requested_anchor: bool,
}

// qual:allow(coupling, oi) reason: "Viewer commands coordinate the board's navigation, focus and image task owner."
impl Issues {
    pub(crate) fn open_image(
        &mut self,
        media: IssueMedia,
        alt: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let source = ImageSet::for_media(&media);
        self.open_image_in((media, alt), source, window, cx);
    }

    pub(crate) fn open_image_in(
        &mut self,
        (media, alt): (IssueMedia, String),
        source: ImageSet,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !source.is_issue_backed() && source.position(self, &media.media_id).is_none() {
            return;
        }
        let (comment, anchor) = self.viewer_origin(&media.media_id, &source);
        let close = cx.focus_handle();
        let viewer = Viewer {
            media: media.clone(),
            alt,
            comment,
            close: close.clone(),
            previous: cx.focus_handle(),
            next: cx.focus_handle(),
            show: cx.focus_handle(),
            return_to: window.focused(cx),
            waiting_next: false,
            source,
            window: window.window_handle(),
            pending_anchor: anchor.then(|| media.media_id.clone()),
            requested_anchor: anchor,
        };
        let id = super::key(&media);
        if self.media.full_res.get(&id) == Some(&false) {
            self.media.full_res.remove(&id);
        }
        self.media.viewer = Some(viewer);
        close.focus(window, cx);
        cx.defer_in(window, |this, window, cx| {
            if let Some(viewer) = &this.media.viewer {
                viewer.close.focus(window, cx);
            }
        });
        self.read_image_anchor();
        self.ensure_image(media, cx);
        cx.notify();
    }

    fn viewer_origin(&self, media: &str, source: &ImageSet) -> (Option<String>, bool) {
        let Some(issue) = self.issue_view.snapshot.as_ref() else {
            return (None, false);
        };
        if !source.is_issue_backed() {
            return (None, false);
        }
        let occurrence = issue
            .images()
            .items()
            .iter()
            .find(|image| image.media.media_id == media);
        let comment = occurrence
            .and_then(|image| image.comment_id.clone())
            .or_else(|| comment_source(issue, media));
        (comment, *source == ImageSet::Issue && occurrence.is_none())
    }

    pub(crate) fn close_image(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(viewer) = self.media.viewer.take() {
            focus::return_target(self, viewer).focus(window, cx);
            cx.notify();
        }
    }

    pub(crate) fn step_image(&mut self, forward: bool, cx: &mut Context<Self>) {
        let Some(viewer) = self.media.viewer.as_ref() else {
            return;
        };
        let Some(gallery) = viewer.source.gallery(self) else {
            return;
        };
        let Some(ix) = gallery
            .images
            .iter()
            .position(|image| image.media.media_id == viewer.media.media_id)
        else {
            return;
        };
        let target = if forward {
            ix.checked_add(1)
        } else {
            ix.checked_sub(1)
        };
        if let Some(image) = target.and_then(|ix| gallery.images.get(ix)).cloned() {
            self.select_image(image, cx);
        } else if forward
            && gallery.more
            && let (Some(viewer), Some(hub)) = (self.media.viewer.as_mut(), self.hub.as_ref())
        {
            viewer.waiting_next = true;
            let _ = hub.load_images(None);
        }
        cx.notify();
    }

    fn select_image(&mut self, image: IssueImage, cx: &mut Context<Self>) {
        if let Some(viewer) = self.media.viewer.as_mut() {
            viewer.media = image.media.clone();
            viewer.alt = image.alt_text;
            viewer.comment = image.comment_id.or_else(|| {
                if !viewer.source.is_issue_backed() {
                    return None;
                }
                self.issue_view
                    .snapshot
                    .as_ref()
                    .and_then(|issue| comment_source(issue, &image.media.media_id))
            });
            viewer.waiting_next = false;
        }
        let id = super::key(&image.media);
        if self.media.full_res.get(&id) == Some(&false) {
            self.media.full_res.remove(&id);
        }
        self.ensure_image(image.media, cx);
    }

    pub(crate) fn follow_viewer(&mut self, issue: &IssueSnapshot) {
        let Some(viewer) = self.media.viewer.as_mut() else {
            return;
        };
        if !viewer.source.is_issue_backed() {
            return;
        }
        if viewer.requested_anchor
            && issue.images().is_anchor_gone()
            && issue.images().anchor_id() == Some(viewer.media.media_id.as_str())
        {
            viewer.source = ImageSet::Single;
        }
        if let Some(image) = issue
            .images()
            .items()
            .iter()
            .find(|image| image.media.media_id == viewer.media.media_id)
        {
            viewer.comment = image
                .comment_id
                .clone()
                .or_else(|| comment_source(issue, &image.media.media_id));
            if viewer.alt.is_empty() {
                viewer.alt.clone_from(&image.alt_text);
            }
        }
        if viewer.waiting_next && !issue.images().is_loading() {
            let next = issue
                .images()
                .items()
                .iter()
                .position(|image| image.media.media_id == viewer.media.media_id)
                .and_then(|ix| issue.images().items().get(ix + 1));
            if let Some(image) = next {
                viewer.media = image.media.clone();
                viewer.alt.clone_from(&image.alt_text);
                viewer.comment = image
                    .comment_id
                    .clone()
                    .or_else(|| comment_source(issue, &image.media.media_id));
            }
            viewer.waiting_next = false;
        }
    }

    pub(crate) fn follow_evidence_viewer(&mut self, cx: &mut Context<Self>) {
        self.evidence_tile_focus(cx);
        let Some(viewer) = self
            .media
            .viewer
            .as_ref()
            .filter(|viewer| !viewer.source.is_issue_backed())
        else {
            return;
        };
        let image = viewer.source.gallery(self).and_then(|gallery| {
            gallery
                .images
                .iter()
                .find(|image| image.media.media_id == viewer.media.media_id)
        });
        if let Some(image) = image.cloned() {
            self.select_image(image, cx);
        } else if let Some(viewer) = self.media.viewer.take() {
            focus::restore_after_refresh(self, viewer, cx);
        }
    }

    pub(super) fn reveal_image(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(viewer) = self.media.viewer.as_ref() else {
            return;
        };
        let id = viewer.media.media_id.clone();
        let issue = self.media.issue.clone();
        if viewer.comment.is_some()
            && let Some(page) = self
                .issue_view
                .snapshot
                .as_ref()
                .and_then(|issue| issue.timeline().page())
        {
            self.issue_view.timeline.show_all_loaded(&page.items);
        }
        self.close_image(window, cx);
        cx.on_next_frame(window, move |_, window, cx| {
            cx.on_next_frame(window, move |this, window, cx| {
                if this.media.issue == issue {
                    if let Some(anchor) = this.media.anchors.get(&id) {
                        anchor.scroll_to(window, cx);
                    }
                    if let Some(focus) = this.media.focus.get(&id) {
                        focus.focus(window, cx);
                    }
                }
            });
        });
    }

    pub(crate) fn read_image_anchor(&mut self) {
        let Some(viewer) = self.media.viewer.as_mut() else {
            return;
        };
        let Some(anchor) = viewer.pending_anchor.as_deref() else {
            return;
        };
        let Some(hub) = &self.hub else {
            return;
        };
        if hub
            .snapshot()
            .issue()
            .is_none_or(|issue| issue.images().is_loading())
        {
            return;
        }
        let _ = hub.load_images(Some(anchor));
        viewer.pending_anchor = None;
    }
}

fn comment_source(issue: &IssueSnapshot, id: &str) -> Option<String> {
    issue
        .timeline()
        .page()?
        .items
        .iter()
        .filter_map(|entry| entry.comment.as_ref())
        .find(|comment| {
            comment.deleted_at.is_none() && comment.media.iter().any(|media| media.media_id == id)
        })
        .map(|comment| comment.id.clone())
}
