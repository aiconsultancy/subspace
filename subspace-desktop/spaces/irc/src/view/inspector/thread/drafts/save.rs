//! Save prepared bytes from a reply whose root is no longer loaded.

use std::{
    fs,
    io::{self, Write as _},
    path::Path,
};

use gpui_kit::{AnyElement, App, AppContext as _, IntoElement as _, WeakEntity};
use subspace_api_client::{chat_uploads::UploadDraft, signed_in_generation};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

use crate::conversation::Conversation;
use crate::uploads::outgoing::{Item, ItemState};

pub(super) fn buttons(
    root: &str,
    items: &[Item],
    conversation: &WeakEntity<Conversation>,
) -> Vec<AnyElement> {
    items
        .iter()
        .filter_map(|item| {
            let ItemState::Ready(pending) = &item.state else {
                return None;
            };
            let draft = pending.draft.clone();
            let conversation = conversation.clone();
            Some(
                action_button(
                    format!("irc-save-reply:{root}:{}", item.id),
                    Intent::Quiet,
                    Some(IconName::Save),
                    "Save attachment…",
                )
                .tooltip(draft.name().to_owned())
                .accessibility_label(format!("Save {}…", draft.name()))
                .on_click(move |_, _, cx| save(draft.clone(), conversation.clone(), cx))
                .into_any_element(),
            )
        })
        .collect()
}

fn save(draft: UploadDraft, conversation: WeakEntity<Conversation>, cx: &mut App) {
    let account = signed_in_generation();
    let picker = cx.prompt_for_new_path(Path::new("."), Some(draft.name()));
    cx.spawn(async move |cx| {
        let path = match picker.await {
            Ok(Ok(Some(path))) => path,
            Ok(Err(_)) => {
                save_failed(&conversation, cx);
                return;
            }
            _ => return,
        };
        if signed_in_generation() != account {
            return;
        }
        let result = cx
            .background_spawn(async move { write_new(&path, draft.bytes()) })
            .await;
        if result.is_err() {
            save_failed(&conversation, cx);
        }
    })
    .detach();
}

fn save_failed(conversation: &WeakEntity<Conversation>, cx: &mut gpui_kit::AsyncApp) {
    _ = conversation.update(cx, |owner, cx| {
        owner.reacting.notice =
            Some("Couldn’t save the attachment. Choose a new file name and try again.".into());
        cx.notify();
    });
}

fn write_new(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = fs::File::create_new(path)?;
    let result = file.write_all(bytes);
    drop(file);
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}
