//! Files into the tray: picks, drops and pastes take the first ones up to the
//! limits and say when some were left out.
use super::super::intake;
use super::Owner;
use super::{ItemState, LIMIT_NOTICE, changed, hold, pending};
use gpui_kit::{AppContext as _, Context, PathPromptOptions};
use subspace_api_client::signed_in_generation;
use subspace_framework::dashboard::chat_input::attachments::{AttachmentSource, IngestionBatch};

/// Open the system picker for this conversation's tray.
pub(crate) fn pick<O: Owner>(this: &mut O, cx: &mut Context<O>) {
    if !this.tray().idle() || !subspace_api_client::capabilities().chat_uploads {
        return;
    }
    let account = signed_in_generation();
    let picker = cx.prompt_for_paths(PathPromptOptions {
        files: true,
        directories: false,
        multiple: true,
        prompt: None,
    });
    cx.spawn(async move |this, cx| {
        let Ok(Ok(Some(chosen))) = picker.await else {
            return;
        };
        if !chosen.is_empty() && signed_in_generation() == account {
            _ = this.update(cx, |this, cx| paths(this, chosen, cx));
        }
    })
    .detach();
}

/// Files from the picker or from a drop.
pub(crate) fn paths<O: Owner>(this: &mut O, paths: Vec<std::path::PathBuf>, cx: &mut Context<O>) {
    let sources = paths.into_iter().map(AttachmentSource::Path).collect();
    add(this, sources, None, cx);
}

/// Pasted files and images.
pub(crate) fn ingest<O: Owner>(this: &mut O, batch: IngestionBatch, cx: &mut Context<O>) {
    // The paste budget's image limit is the tray total, so every notice the
    // clipboard reports is a count or total overflow: the tray's notice.
    let notice = batch.notice.is_some().then_some(LIMIT_NOTICE);
    add(this, batch.sources, notice, cx);
}

fn add<O: Owner>(
    this: &mut O,
    sources: Vec<AttachmentSource>,
    notice: Option<&'static str>,
    cx: &mut Context<O>,
) {
    // Where the organisation does not serve chat uploads, a paste stays
    // plain text.
    if !subspace_api_client::capabilities().chat_uploads {
        super::error(
            this,
            "Your organisation doesn't share files in Channels.",
            cx,
        );
        return;
    }
    if !this.tray().idle() {
        super::error(this, "Wait for the attachments to send first.", cx);
        return;
    }
    this.tray_mut().notice = notice;
    if !sources.is_empty() {
        hold(this, cx);
    }
    for source in sources {
        let Some(id) = this.tray_mut().push(ItemState::Preparing(None), None) else {
            break;
        };
        prepare(id, source, cx);
    }
    changed(this, cx);
}

fn prepare<O: Owner>(id: usize, source: AttachmentSource, cx: &mut Context<O>) {
    cx.spawn(async move |this, cx| {
        let result = cx
            .background_spawn(async move { intake::prepare(source) })
            .await;
        let _ = this.update(cx, |this, cx| {
            let Some(item) = this.tray_mut().items.iter_mut().find(|item| item.id == id) else {
                return;
            };
            if !matches!(item.state, ItemState::Preparing(None)) {
                return;
            }
            item.state = match result {
                Ok((draft, preview)) => ItemState::Preparing(Some(pending(draft, preview))),
                Err(e) => ItemState::Failed(e),
            };
            this.tray_mut().admit();
            changed(this, cx);
        });
    })
    .detach();
}
