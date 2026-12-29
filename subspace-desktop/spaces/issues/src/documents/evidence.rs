use std::sync::Arc;

use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, AppContext as _, Context, InteractiveElement as _, IntoElement as _,
    ObjectFit, ParentElement as _, RenderImage, Styled as _, StyledImage as _, Task,
    TestSupportExt as _, img, rems,
};
use subspace_api_client::uploads::{MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::images::{DecodeLimits, decode_with_limits};
use subspace_framework::dashboard::{Tokens, feedback};
use subspace_framework::lucide::IconName;

use crate::Issues;

#[derive(Default)]
pub(super) struct Evidence {
    selection: Option<Selection>,
}

impl Evidence {
    pub(crate) fn clear(&mut self, cx: &mut App) {
        if let Some(Selection {
            image: Some(Ok(image)),
            ..
        }) = self.selection.take()
        {
            cx.defer(move |cx| cx.drop_image(image, None));
        }
    }
}

struct Selection {
    id: String,
    image: Option<Result<Arc<RenderImage>, ()>>,
    _task: Task<()>,
}

const SCREENSHOT_HEIGHT: f32 = 32.;

pub(crate) fn screenshot(
    issues: &Issues,
    id: &str,
    name: &str,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let selected = issues
        .document
        .as_ref()
        .and_then(|reader| reader.evidence.selection.as_ref())
        .filter(|selected| selected.id == id);
    let id = id.to_owned();
    let button = |label: String, cx: &mut Context<Issues>| {
        let id = id.clone();
        action_button(
            format!("design-screenshot-open:{id}"),
            Intent::Quiet,
            Some(IconName::Expand),
            label,
        )
        .on_click(cx.listener(move |this, _, _, cx| read_evidence(this, &id, cx)))
    };
    let tokens = Tokens::current(cx);
    match selected {
        None => button(name.to_owned(), cx).into_any_element(),
        Some(Selection { image: None, .. }) => {
            feedback::loading_line(&tokens, "document-image-loading", "Loading screenshot…")
                .into_any_element()
        }
        Some(Selection {
            image: Some(Ok(image)),
            ..
        }) => v_flex()
            .id(format!("document-image:{id}"))
            .test_support()
            .gap_1()
            .child(name.to_owned())
            .child(
                img(image.clone())
                    .w_full()
                    .h(rems(SCREENSHOT_HEIGHT))
                    .object_fit(ObjectFit::Contain),
            )
            .into_any_element(),
        Some(Selection {
            image: Some(Err(())),
            ..
        }) => v_flex()
            .child(feedback::empty_line(
                &tokens,
                "document-image-error",
                "Couldn’t load screenshot",
            ))
            .child(button(format!("Retry {name}"), cx))
            .into_any_element(),
    }
}

fn read_evidence(issues: &mut Issues, id: &str, cx: &mut Context<Issues>) {
    let (Some(hub), Some(reader)) = (issues.hub.clone(), issues.document.as_mut()) else {
        return;
    };
    let Some(media) = reader.image(id).cloned() else {
        return;
    };
    let read = cx.background_spawn(async move {
        let bytes = hub.read_document_image(&media).map_err(|_| ())?;
        decode_with_limits(
            &bytes,
            &media.content_type,
            DecodeLimits {
                encoded_bytes: MAX_IMAGE_BYTES,
                dimension: MAX_IMAGE_EDGE,
                pixels: MAX_IMAGE_PIXELS,
            },
        )
        .map_err(|_| ())
    });
    let expected = id.to_owned();
    let task = cx.spawn(async move |this, cx| {
        let image = read.await;
        _ = this.update(cx, |this, cx| {
            if let Some(selected) = this
                .document
                .as_mut()
                .and_then(|reader| reader.evidence.selection.as_mut())
                && selected.id == expected
            {
                selected.image = Some(image);
                cx.notify();
            }
        });
    });
    reader.evidence.clear(cx);
    reader.evidence.selection = Some(Selection {
        id: id.into(),
        image: None,
        _task: task,
    });
    cx.notify();
}
