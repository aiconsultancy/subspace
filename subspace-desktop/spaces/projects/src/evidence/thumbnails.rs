//! Decoded previews are bounded and admitted only for thumbnails in view.
use std::{
    cell::Cell,
    collections::{HashSet, VecDeque},
    future::Future,
    rc::Rc,
    sync::Arc,
};

use gpui_kit::{
    App, Context, IntoElement, ParentElement as _, RenderImage, Styled as _, WeakEntity, canvas,
    div, rems,
};
use subspace_api_client::{
    Client, Error,
    model::IssueMedia,
    project_evidence::ProjectEvidence,
    uploads::{MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS},
};
use subspace_framework::dashboard::{
    Tokens,
    images::{DecodeLimits, decode_thumbnail},
    media::{PreviewRequests, Thumb, thumbnail},
};

use crate::{Projects, Tab, requests::ProjectScope};

const CACHE_ITEMS: usize = 96;
const THUMBNAIL_REM: f32 = 6.;
const DECODED_EDGE: u32 = 192;

type Preview = Option<Arc<RenderImage>>;

#[derive(Default)]
pub(super) struct Thumbnails {
    cache: VecDeque<(Key, Preview)>,
    requests: PreviewRequests<Key>,
    current: HashSet<Key>,
}

impl Thumbnails {
    fn get(&self, key: &Key) -> Option<&Preview> {
        self.cache
            .iter()
            .find(|(id, _)| id == key)
            .map(|(_, preview)| preview)
    }

    fn insert(&mut self, id: Key, preview: Preview, cx: &mut App) {
        if self.cache.len() == CACHE_ITEMS
            && let Some((_, Some(image))) = self.cache.pop_front()
        {
            retire(image, cx);
        }
        self.cache.push_back((id, preview));
    }

    pub(super) fn clear(&mut self, cx: &mut App) {
        self.retire_requests();
        for (_, preview) in self.cache.drain(..) {
            if let Some(image) = preview {
                retire(image, cx);
            }
        }
    }

    pub(super) fn retire_requests(&mut self) {
        self.requests.clear();
        self.current.clear();
    }

    pub(super) fn retain_requests(&mut self, report: &ProjectEvidence) {
        self.current = report
            .items
            .iter()
            .flat_map(|row| &row.evidence)
            .flat_map(|entry| {
                entry.media.iter().map(|media| Key {
                    entry: entry.id.clone(),
                    media: media.id.clone(),
                    sha256: media.sha256.clone(),
                })
            })
            .collect();
        self.requests.retain(|key| self.current.contains(key));
    }

    pub(super) fn retry_failures(&mut self) {
        self.cache.retain(|(_, image)| image.is_some());
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    entry: String,
    media: String,
    sha256: String,
}

impl Key {
    fn from_media(media: &IssueMedia) -> Option<Self> {
        Some(Self {
            entry: media.evidence_entry()?.to_owned(),
            media: media.media_id.clone(),
            sha256: media.sha256.clone(),
        })
    }
}

/// A frame's free slots are shared by all tiles in viewport order.
#[derive(Clone)]
pub(super) struct VisibleRequests {
    scope: ProjectScope,
    owner: WeakEntity<Projects>,
    remaining: Rc<Cell<usize>>,
}

pub(super) fn visible_requests(
    board: &Projects,
    cx: &Context<Projects>,
) -> Option<VisibleRequests> {
    let remaining = board.evidence.thumbnails.requests.remaining();
    if remaining == 0 {
        return None;
    }
    Some(VisibleRequests {
        scope: ProjectScope::selected(board)?,
        owner: cx.weak_entity(),
        remaining: Rc::new(Cell::new(remaining)),
    })
}

impl VisibleRequests {
    fn tile(&self, key: Key, media: IssueMedia) -> impl IntoElement {
        let Self {
            scope,
            owner,
            remaining,
        } = self.clone();
        canvas(
            move |bounds, window, cx| {
                let free = remaining.get();
                if free > 0 && window.content_mask().bounds.intersects(&bounds) {
                    remaining.set(free - 1);
                    cx.defer(move |cx| {
                        _ = owner.update(cx, |board, cx| {
                            load_evidence_thumbnail(board, scope, key, media, cx)
                        });
                    });
                }
            },
            |_, (), _, _| {},
        )
        .absolute()
        .size_full()
    }
}

fn retire(image: Arc<RenderImage>, cx: &mut App) {
    // Drop the atlas entry once the updating window has returned to the App.
    cx.defer(move |cx| cx.drop_image(image, None));
}

pub(super) fn render(
    (board, requests): (&Projects, Option<&VisibleRequests>),
    media: IssueMedia,
    issue: &str,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> impl IntoElement {
    let owner = cx.weak_entity();
    let issue = issue.to_owned();
    let name = media.file_name.clone();
    let description = format!("Open {issue} · {name}");
    let thumbnails = &board.evidence.thumbnails;
    let key = Key::from_media(&media);
    let preview = key.as_ref().and_then(|key| thumbnails.get(key));
    let thumb = match preview {
        Some(Some(image)) => Thumb::Image(image.clone()),
        Some(None) => Thumb::Retry,
        None => Thumb::Loading,
    };
    div()
        .relative()
        .flex_none()
        .size(rems(THUMBNAIL_REM))
        .overflow_hidden()
        .child(thumbnail(
            format!("project-evidence-image:{}", media.media_id),
            thumb,
            (
                "Screenshot".into(),
                description.clone().into(),
                description.into(),
            ),
            (false, move |_, cx| {
                _ = owner.update(cx, |board, cx| board.open_linked_issue(&issue, cx));
            }),
            tokens,
        ))
        .children(requests.and_then(|requests| {
            let key = key?;
            (preview.is_none() && !thumbnails.requests.contains_key(&key))
                .then(|| requests.tile(key, media))
        }))
}

fn load_evidence_thumbnail(
    board: &mut Projects,
    scope: ProjectScope,
    key: Key,
    media: IssueMedia,
    cx: &mut Context<Projects>,
) {
    let worker_scope = scope.clone();
    start_evidence_thumbnail(
        board,
        scope,
        key,
        async move { worker_scope.run_scoped(|client, _| decode(&client, &media)) },
        cx,
    );
}

fn start_evidence_thumbnail(
    board: &mut Projects,
    scope: ProjectScope,
    key: Key,
    work: impl Future<Output = Result<Arc<RenderImage>, Error>> + Send + 'static,
    cx: &mut Context<Projects>,
) {
    if board.tab != Tab::Evidence || !scope.current(board) {
        return;
    }
    let thumbnails = &mut board.evidence.thumbnails;
    if thumbnails.current.contains(&key) && thumbnails.get(&key).is_none() {
        thumbnails.requests.start_worker(
            key.clone(),
            work,
            move |board, result, cx| {
                let current = scope.current(board);
                let thumbnails = &mut board.evidence.thumbnails;
                if let Some(result) = result {
                    thumbnails.requests.remove(&key);
                    if current {
                        thumbnails.insert(key, result.ok(), cx);
                    }
                }
                cx.notify();
            },
            cx,
        );
    }
}

fn decode(client: &Client, media: &IssueMedia) -> Result<Arc<RenderImage>, Error> {
    let bytes = client.fetch_image(media, MAX_IMAGE_BYTES)?;
    decode_thumbnail(
        &bytes,
        &media.content_type,
        DecodeLimits {
            encoded_bytes: MAX_IMAGE_BYTES,
            dimension: MAX_IMAGE_EDGE,
            pixels: MAX_IMAGE_PIXELS,
        },
        DECODED_EDGE,
    )
    .map_err(|_| Error::InvalidResponse)
}

#[cfg(test)]
mod tests;
