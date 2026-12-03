//! Sending the line: once every file uploaded in this session, the text
//! and every reference go to IRC in as few lines as fit, and the tray
//! waits for their echo.
use super::Owner;
use super::{Delivery, Echo, ItemState, Phase, delivery};
use gpui_kit::{Context, Window};
use subspace_api_client::chat_uploads::{self, UploadError};
use subspace_client_irc::Command;

/// Every upload, once each is ready to send in this session. An upload
/// made before the session changed becomes unclear: Check upload confirms
/// it with the same ID, so nothing uploads or sends again by itself.
fn ready_uploads<O: Owner>(
    this: &mut O,
    cx: &mut Context<O>,
) -> Result<Vec<chat_uploads::Upload>, UploadError> {
    let hub = this.hub().clone();
    let session = &hub.read(cx).uploads.session;
    let mut uploads = Vec::new();
    let mut failure = None;
    for item in &mut this.tray_mut().items {
        let ItemState::Ready(p) = &mut item.state else {
            failure.get_or_insert(UploadError::Unavailable);
            continue;
        };
        let (Some(upload), Some(scope)) = (&p.uploaded, &p.scope) else {
            failure.get_or_insert(UploadError::Unavailable);
            continue;
        };
        if !session.matches(scope) {
            p.uncertain = true;
            p.error = Some(UploadError::Unconfirmed);
            failure.get_or_insert(UploadError::Unconfirmed);
        } else if upload.expired() {
            // Marks the file; the next explicit send uploads it afresh.
            p.forget_upload();
            p.error = Some(UploadError::Expired);
            failure.get_or_insert(UploadError::Expired);
        } else {
            uploads.push(upload.clone());
        }
    }
    failure.map_or(Ok(uploads), Err)
}

/// Sends the text and every reference, in as few lines as fit.
pub(super) fn queue<O: Owner>(this: &mut O, window: &mut Window, cx: &mut Context<O>) {
    let Phase::Uploading { text } = std::mem::take(&mut this.tray_mut().phase) else {
        return;
    };
    if let Some(problem) = super::delivery::destination_problem(this, cx) {
        let message = if this.reply_root().is_some() {
            problem
        } else {
            "Uploaded. Reconnect, then press Enter to send."
        };
        delivery::failed(this, text, message, cx);
        return;
    }
    let uploads = match ready_uploads(this, cx) {
        Ok(uploads) => uploads,
        Err(failure) => return delivery::failed(this, text, &failure.to_string(), cx),
    };
    let budget = crate::hub::message_budget(this.hub().read(cx), this.buffer());
    let references: Vec<String> = uploads
        .iter()
        .map(|upload| chat_uploads::reference_text(upload, budget))
        .collect();
    // Keep the draft and references in one IRC message so a recipient can
    // handle them together. The runtime refuses before writing if they split.
    let buffer = this.buffer().clone();
    let reply_to = this.reply_root().map(str::to_owned);
    let lines = chat_uploads::lines(&text, &references, budget);
    let queued = this.hub().update(cx, |hub, _| {
        let id = hub.state.next_send();
        let echo = Echo::expected(hub.state.buffer(&buffer), &lines);
        hub.send(Command::SendAllTogether {
            buffer,
            id,
            lines,
            reply_to,
        })
        .then_some((id, echo))
    });
    let Some((id, echo)) = queued else {
        delivery::failed(
            this,
            text,
            "This connection can no longer send messages. Draft kept.",
            cx,
        );
        return;
    };
    this.tray_mut().phase = Phase::Queued {
        text,
        echo,
        window: window.window_handle(),
        id,
        delivery: Delivery::Pending,
    };
    cx.notify();
}
