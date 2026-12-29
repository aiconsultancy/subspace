//! Following a document, so that its comments and new revisions reach the
//! person's Inbox. A viewer can follow a document in an active home.

use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{Context, Div, ParentElement as _, Styled as _, div};
use subspace_framework::dashboard::{
    DashboardEvent, Toast, Tokens,
    action::{Intent, action_button},
};
use subspace_framework::lucide::IconName;

use super::OpenDocument;
use crate::{Projects, requests::ProjectScope};

/// Follow or Unfollow, where the service says which applies.
pub(crate) fn control(
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<Div> {
    let allowed = super::comments::can_follow(document, cx)?;
    let following = document.record()?.subscription.as_ref()?.subscribed;
    let id = document.row.id.clone();
    let (label, icon) = if following {
        ("Unfollow", IconName::BellOff)
    } else {
        ("Follow", IconName::Bell)
    };
    let button = action_button("document-follow", Intent::Neutral, Some(icon), label)
        .disabled(!allowed || document.following.is_some())
        .on_click(
            cx.listener(move |this, _, _, cx| this.set_following(id.clone(), !following, cx)),
        );
    let reason = (!following).then(|| {
        div()
            .text_sm()
            .text_color(tokens.muted)
            .child("Follow to hear of comments and new revisions in your Inbox.")
    });
    Some(
        v_flex()
            .items_start()
            .gap_1()
            .child(button)
            .children(reason),
    )
}

// qual:allow(coupling, oi) reason: "The Space binds the choice to its account, project and document tab."
impl Projects {
    fn set_following(&mut self, id: String, follow: bool, cx: &mut Context<Self>) {
        let (Some(scope), Some(tab)) = (
            ProjectScope::selected(self),
            self.documents.open.get_mut(&id),
        ) else {
            return;
        };
        let document = id.clone();
        tab.following = Some(scope.spawn(
            move |client, _| client.set_document_subscription(&document, follow),
            move |this, result, cx| {
                let Some(tab) = this.documents.open.get_mut(&id) else {
                    return;
                };
                tab.following = None;
                let title = tab.title();
                let toast = match result {
                    Ok(now) if now.subscribed => Toast::info(format!("Following “{title}”.")),
                    Ok(_) => {
                        Toast::info(format!("Unfollowed “{title}”. Mentions still reach you."))
                    }
                    Err(error) => Toast::error(error.to_string()),
                };
                cx.emit(DashboardEvent::Toast(toast));
                this.reread_document(id, None, cx);
            },
            cx,
        ));
        cx.notify();
    }
}
