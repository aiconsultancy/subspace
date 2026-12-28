//! Decoded previews are bounded and admitted only for thumbnails in view.
use std::{
    cell::RefCell,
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

use crate::{Projects, requests::ProjectScope};

const CACHE_ITEMS: usize = 96;
const THUMBNAIL_REM: f32 = 6.;
const DECODED_EDGE: u32 = 192;

type Preview = Option<Arc<RenderImage>>;

#[derive(Default)]
pub(super) struct Thumbnails {
    cache: VecDeque<(Key, Preview)>,
    requests: PreviewRequests<Key>,
    current: HashSet<Key>,
    selected: HashSet<Key>,
}

impl Thumbnails {
    fn get(&self, key: &Key) -> Option<&Preview> {
        self.cache
            .iter()
            .find(|(id, _)| id == key)
            .map(|(_, preview)| preview)
    }

    fn insert(&mut self, id: Key, preview: Preview, cx: &mut App) {
        if self.cache.len() == CACHE_ITEMS {
            let Some(index) = self
                .cache
                .iter()
                .position(|(key, _)| !self.selected.contains(key))
            else {
                return;
            };
            if let Some((_, Some(image))) = self.cache.remove(index) {
                retire(image, cx);
            }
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
        self.selected.clear();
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
        self.selected.retain(|key| self.current.contains(key));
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

/// A frame selects distinct keys in viewport order, including cached and in-flight tiles.
pub(super) struct VisibleRequests {
    scope: ProjectScope,
    owner: WeakEntity<Projects>,
    tiles: Rc<RefCell<Vec<(Key, IssueMedia)>>>,
}

pub(super) fn visible_requests(
    board: &Projects,
    cx: &Context<Projects>,
) -> Option<VisibleRequests> {
    Some(VisibleRequests {
        scope: ProjectScope::selected(board)?,
        owner: cx.weak_entity(),
        tiles: Rc::default(),
    })
}

impl VisibleRequests {
    fn tile(&self, key: Key, media: IssueMedia) -> impl IntoElement {
        let tiles = self.tiles.clone();
        canvas(
            move |bounds, window, _| {
                if window.content_mask().bounds.intersects(&bounds) {
                    select_tile(&mut tiles.borrow_mut(), key, media);
                }
            },
            |_, (), _, _| {},
        )
        // Without the inset it starts below the tile's content, and an image
        // fills the tile, so its canvas would never be visible.
        .absolute()
        .inset_0()
    }

    pub(super) fn finish(self, cx: &mut App) {
        let tiles = self.tiles.take();
        cx.defer(move |cx| {
            _ = self.owner.update(cx, |board, cx| {
                update_visible(board, self.scope, tiles, cx);
            });
        });
    }
}

fn select_tile(tiles: &mut Vec<(Key, IssueMedia)>, key: Key, media: IssueMedia) {
    if tiles.len() < CACHE_ITEMS && !tiles.iter().any(|(selected, _)| *selected == key) {
        tiles.push((key, media));
    }
}

fn update_visible(
    board: &mut Projects,
    scope: ProjectScope,
    mut tiles: Vec<(Key, IssueMedia)>,
    cx: &mut Context<Projects>,
) {
    if !board.shows_evidence() || !scope.current(board) {
        return;
    }
    let thumbnails = &mut board.evidence.thumbnails;
    tiles.retain(|(key, _)| thumbnails.current.contains(key));
    let selected = tiles.iter().map(|(key, _)| key.clone()).collect();
    if thumbnails.selected != selected {
        thumbnails.selected = selected;
        cx.notify();
    }
    for (key, media) in tiles {
        if board.evidence.thumbnails.requests.remaining() == 0 {
            break;
        }
        load_evidence_thumbnail(board, scope.clone(), key, media, cx);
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
    let thumb = match key
        .as_ref()
        .filter(|key| thumbnails.selected.contains(*key))
    {
        Some(key) => match thumbnails.get(key) {
            Some(Some(image)) => Thumb::Image(image.clone()),
            Some(None) => Thumb::Retry,
            None => Thumb::Loading,
        },
        None => Thumb::File,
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
        .children(
            requests
                .zip(key)
                .map(|(requests, key)| requests.tile(key, media)),
        )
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
    let thumbnails = &mut board.evidence.thumbnails;
    if thumbnails.selected.contains(&key) && thumbnails.get(&key).is_none() {
        thumbnails.requests.start_worker(
            key.clone(),
            work,
            move |board, result, cx| {
                let current = scope.current(board);
                let thumbnails = &mut board.evidence.thumbnails;
                if let Some(result) = result {
                    thumbnails.requests.remove(&key);
                    if current && thumbnails.selected.contains(&key) {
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
