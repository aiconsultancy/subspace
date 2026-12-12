//! Decoded previews are bounded and admitted only for thumbnails in view.
use std::{collections::VecDeque, sync::Arc};

use gpui_kit::{
    App, Context, IntoElement, ParentElement as _, RenderImage, Styled as _, Task, canvas, div,
    rems,
};
use subspace_api_client::{
    Client, Error,
    model::IssueMedia,
    uploads::{MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS},
};
use subspace_framework::dashboard::{
    Tokens,
    images::{DecodeLimits, decode_thumbnail},
    media::{Thumb, thumbnail},
};

use crate::{Projects, Tab, requests::ProjectScope};

const CACHE_ITEMS: usize = 96;
const THUMBNAIL_REM: f32 = 6.;
const DECODED_EDGE: u32 = 192;

type Preview = Option<Arc<RenderImage>>;

#[derive(Default)]
pub(super) struct Thumbnails {
    cache: VecDeque<(String, Preview)>,
    task: Option<Task<()>>,
}

impl Thumbnails {
    fn get(&self, key: &str) -> Option<&Preview> {
        self.cache
            .iter()
            .find(|(id, _)| id == key)
            .map(|(_, preview)| preview)
    }

    fn insert(&mut self, id: String, preview: Preview, cx: &mut App) {
        if self.cache.len() == CACHE_ITEMS
            && let Some((_, Some(image))) = self.cache.pop_front()
        {
            retire(image, cx);
        }
        self.cache.push_back((id, preview));
    }

    pub(super) fn clear(&mut self, cx: &mut App) {
        self.task = None;
        for (_, preview) in self.cache.drain(..) {
            if let Some(image) = preview {
                retire(image, cx);
            }
        }
    }

    pub(super) fn retry_failures(&mut self) {
        self.cache.retain(|(_, image)| image.is_some());
    }
}

fn retire(image: Arc<RenderImage>, cx: &mut App) {
    // Drop the atlas entry once the updating window has returned to the App.
    cx.defer(move |cx| cx.drop_image(image, None));
}

pub(super) fn render(
    board: &Projects,
    media: IssueMedia,
    issue: &str,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> impl IntoElement {
    let owner = cx.weak_entity();
    let issue = issue.to_owned();
    let name = media.file_name.clone();
    let description = format!("Open {issue} · {name}");
    let key = cache_key(&media);
    let preview = board.evidence.thumbnails.get(&key);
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
        .children(
            preview
                .is_none()
                .then(|| visible_request(board, media, cx))
                .flatten(),
        )
}

fn visible_request(
    board: &Projects,
    media: IssueMedia,
    cx: &Context<Projects>,
) -> Option<impl IntoElement> {
    let scope = ProjectScope::selected(board)?;
    let owner = cx.weak_entity();
    Some(
        canvas(
            move |bounds, window, cx| {
                if window.content_mask().bounds.intersects(&bounds) {
                    cx.defer(move |cx| {
                        _ = owner.update(cx, |board, cx| {
                            board.load_evidence_thumbnail(scope, media, cx)
                        });
                    });
                }
            },
            |_, (), _, _| {},
        )
        .absolute()
        .size_full(),
    )
}

// qual:allow(coupling, oi) reason: "Projects supplies the active scope and retains one in-flight decode for its visible previews."
impl Projects {
    fn load_evidence_thumbnail(
        &mut self,
        scope: ProjectScope,
        media: IssueMedia,
        cx: &mut Context<Self>,
    ) {
        let thumbnails = &mut self.evidence.thumbnails;
        let key = cache_key(&media);
        if self.tab != Tab::Evidence || thumbnails.task.is_some() || thumbnails.get(&key).is_some()
        {
            return;
        }
        if !scope.current(self) {
            return;
        }
        self.evidence.thumbnails.task = Some(scope.spawn(
            move |client, _| decode(&client, &media),
            |board, result, cx| {
                let thumbnails = &mut board.evidence.thumbnails;
                thumbnails.task = None;
                thumbnails.insert(key, result.ok(), cx);
                cx.notify();
            },
            cx,
        ));
    }
}

fn cache_key(media: &IssueMedia) -> String {
    format!("{}:{}", media.media_id, media.sha256)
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
