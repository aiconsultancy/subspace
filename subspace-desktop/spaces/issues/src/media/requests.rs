//! Preview admission and fetch/decode lifecycle for the current issue.
#[cfg(test)]
mod tests;

use super::{MediaView, Preview, PreviewKey, key, retire_previews};
use crate::Issues;
use gpui_kit::{App, AppContext as _, Context};
use subspace_api_client::uploads::{
    MAX_IMAGE_BYTES as MAX_ENCODED_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS,
};
use subspace_api_client::{
    hub::{Hub, ScopeGeneration},
    model::IssueMedia,
};
use subspace_framework::dashboard::images::{DecodeLimits, decode_thumbnail, decode_with_limits};

const BYTES_PER_PIXEL: usize = 4;
/// Longest edge for 7-rem inline/gallery tiles (covers up to 4.5x HiDPI while
/// capping decoded VRAM at ~1 MiB instead of 64 MiB).
const THUMBNAIL_MAX_EDGE: u32 = 512;

struct Request {
    issue: String,
    id: PreviewKey,
    scope: ScopeGeneration,
    revision: u64,
}

impl MediaView {
    fn viewer_key(&self) -> Option<PreviewKey> {
        self.viewer.as_ref().map(|viewer| key(&viewer.media))
    }

    fn can_request(&self, id: &PreviewKey) -> bool {
        let viewer = self.viewer_key().as_ref() == Some(id);
        self.tasks.can_start(id, viewer)
            && match self.cache.peek(id) {
                None => true,
                Some(Preview::Evicted) => viewer,
                Some(Preview::Ready(_)) => viewer && !self.full_res.contains_key(id),
                _ => false,
            }
    }

    fn request(&self, id: PreviewKey) -> Option<Request> {
        if !self.can_request(&id) {
            return None;
        }
        Some(Request {
            id,
            issue: self.issue.clone(),
            scope: self.scope?,
            revision: self.revision?,
        })
    }

    fn record(&mut self, request: &Request, preview: Preview, full_res: bool, cx: &mut App) {
        let keep = self.viewer_key();
        let bytes = preview_bytes(&preview);
        if full_res && matches!(preview, Preview::Ready(_)) {
            self.full_res.insert(request.id.clone(), true);
        } else {
            self.full_res.remove(&request.id);
        }
        let dropped =
            self.cache
                .insert(&request.id, &request.issue, (preview, bytes), keep.as_ref());
        retire_previews(dropped, cx);
        self.full_res
            .retain(|id, _| matches!(self.cache.peek(id), Some(Preview::Ready(_))));
    }
}

// qual:allow(coupling, oi) reason: "Image tasks coordinate board state and the async hub admission boundary."
impl Issues {
    pub(super) fn ensure_image(&mut self, media: IssueMedia, cx: &mut Context<Self>) {
        if !self.current_image(&media) {
            return;
        }
        let Some(request) = self.media.request(key(&media)) else {
            return;
        };
        if media.size_bytes > MAX_ENCODED_BYTES as i64 {
            self.media.record(&request, Preview::TooLarge, false, cx);
            cx.notify();
            return;
        }
        if let Some(hub) = self.hub.clone() {
            self.start_image(hub, media, request, cx);
        }
    }

    fn start_image(
        &mut self,
        hub: Hub,
        media: IssueMedia,
        request: Request,
        cx: &mut Context<Self>,
    ) {
        let has_ready = matches!(self.media.cache.peek(&request.id), Some(Preview::Ready(_)));
        if !has_ready {
            self.media.record(&request, Preview::Loading, false, cx);
        }
        let id = request.id.clone();
        let content_type = media.content_type.clone();
        let viewer = self.media.viewer_key().as_ref() == Some(&id);
        self.media.tasks.start(id, viewer, || {
            cx.spawn(async move |this, cx| {
                let preview = match hub
                    .fetch_image(
                        request.scope,
                        request.revision,
                        media.clone(),
                        MAX_ENCODED_BYTES,
                    )
                    .await
                {
                    Ok(bytes) => {
                        cx.background_spawn(
                            async move { decode_preview(&bytes, &content_type, viewer) },
                        )
                        .await
                    }
                    Err(_) => Preview::Failed,
                };
                let _ = this.update(cx, |this, cx| {
                    this.finish_image(&request, &media, preview, viewer, cx)
                });
            })
        });
    }

    fn finish_image(
        &mut self,
        request: &Request,
        media: &IssueMedia,
        preview: Preview,
        full_res: bool,
        cx: &mut Context<Self>,
    ) {
        if self.media_current(request) && self.current_image(media) {
            if full_res
                && !matches!(preview, Preview::Ready(_))
                && matches!(self.media.cache.peek(&request.id), Some(Preview::Ready(_)))
            {
                retire_previews(std::iter::once(preview), cx);
                self.media.full_res.insert(request.id.clone(), false);
            } else {
                self.media.record(request, preview, full_res, cx);
            }
            self.media.tasks.remove(&request.id);
            self.ensure_viewer_image(cx);
            // Let visible tiles ask again now that a slot is free.
            cx.notify();
        } else {
            retire_previews(std::iter::once(preview), cx);
        }
    }

    fn current_image(&self, media: &IssueMedia) -> bool {
        media.evidence_entry().is_none_or(|entry| {
            self.issue_evidence_images(entry).is_some_and(|images| {
                images.iter().any(|image| {
                    image.media.media_id == media.media_id && image.media.sha256 == media.sha256
                })
            })
        })
    }

    fn media_current(&self, request: &Request) -> bool {
        self.media.scope == Some(request.scope)
            && self.media.issue == request.issue
            && self.media.revision == Some(request.revision)
            && self.hub.as_ref().is_some_and(|hub| {
                let current = hub.snapshot();
                current.generation() == request.scope
                    && current.issue_revision() == request.revision
            })
    }

    pub(super) fn ensure_viewer_image(&mut self, cx: &mut Context<Self>) {
        if let Some(viewer) = &self.media.viewer {
            self.ensure_image(viewer.media.clone(), cx);
        }
    }

    pub(super) fn retry_image(&mut self, media: IssueMedia, cx: &mut Context<Self>) {
        let id = key(&media);
        self.media.full_res.remove(&id);
        if let Some(removed) = self.media.cache.remove(&id) {
            retire_previews(std::iter::once(removed), cx);
        }
        self.ensure_image(media, cx);
        // A retry that is waiting for a slot needs a fresh visible tile.
        cx.notify();
    }
}

fn decode_preview(bytes: &[u8], content_type: &str, full_res: bool) -> Preview {
    let limits = DecodeLimits {
        encoded_bytes: MAX_ENCODED_BYTES,
        dimension: MAX_IMAGE_EDGE,
        pixels: MAX_IMAGE_PIXELS,
    };
    let decoded = if full_res {
        decode_with_limits(bytes, content_type, limits)
    } else {
        decode_thumbnail(bytes, content_type, limits, THUMBNAIL_MAX_EDGE)
    };
    match decoded {
        Ok(image) => Preview::Ready(image),
        Err(error) if error.contains("exceeds") => Preview::TooLarge,
        Err(_) => Preview::Failed,
    }
}

fn preview_bytes(preview: &Preview) -> usize {
    match preview {
        Preview::Ready(image) => {
            let size = image.size(0);
            size.width.0 as usize * size.height.0 as usize * BYTES_PER_PIXEL
        }
        _ => 0,
    }
}
