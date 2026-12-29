//! Plain text keeps an Inbox preview compact and does not fetch inline media.
use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _, Styled as _, div};
use subspace_api_client::{Error, model::Notification};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    workspace,
};
use subspace_framework::lucide::IconName;

use super::muted;
use crate::{Issues, inbox::comments::Source};

pub(super) fn preview(
    issues: &Issues,
    item: &Notification,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> Option<AnyElement> {
    let source = Source::of(item)?;
    let preview = issues
        .inbox
        .preview
        .as_ref()
        .filter(|preview| preview.source == source)?;
    let section = workspace::section("Comment", cx);
    let mut section = match &preview.result {
        Some(Ok(comment)) => section.child(
            div()
                .min_w_0()
                .text_color(tokens.fg)
                .child(comment.body.clone()),
        ),
        None => section.child(muted("Loading comment…".into(), tokens)),
        Some(Err(Error::NotFound | Error::Forbidden | Error::Unsupported)) => section.child(muted(
            "Comment unavailable. Open the record to check the discussion.".into(),
            tokens,
        )),
        Some(Err(_)) => section
            .child(muted("Couldn’t load the comment.".into(), tokens))
            .child(
                action_button(
                    "issues-inbox-retry",
                    Intent::Quiet,
                    Some(IconName::RefreshCw),
                    "Retry",
                )
                .on_click(cx.listener(|this, _, _, cx| this.preview_selection(true, cx))),
            ),
    };
    if let Some(draft) = issues.inbox.replies.get(&source) {
        section = section.child(draft.editor.clone());
    } else if issues.reply_root(&source).is_some() {
        section = section.child(
            action_button(
                "issues-inbox-reply",
                Intent::Neutral,
                Some(IconName::Reply),
                "Reply",
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.begin_inbox_reply(source.clone(), window, cx)
            })),
        );
    }
    Some(section.into_any_element())
}
