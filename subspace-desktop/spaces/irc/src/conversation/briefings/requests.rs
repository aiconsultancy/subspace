//! Open the live request without changing its disposition.
use super::{Conversation, ConversationEvent, Route};
use crate::hub::attention::Request;
use crate::markup::Ref;
use gpui_kit::component::{Disableable as _, Sizable as _, Size, h_flex};
use gpui_kit::{Context, Div, FontWeight, ParentElement as _, Styled as _};
use subspace_api_client::channel_status::Action;
use subspace_client_irc::Target;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

pub(super) fn open_request(
    conversation: &Conversation,
    key: &Route,
    item: &Action,
    intent: Intent,
    cx: &Context<Conversation>,
) -> Div {
    let (fleet, item) = (key.fleet.clone(), item.clone());
    let destination = destination(conversation, key, &item, cx);
    let label = match &destination {
        Some(Destination::Reply) if !conversation.draft.entity.read(cx).text(cx).is_empty() => {
            "Resume draft"
        }
        Some(Destination::Reply) => "Reply",
        Some(Destination::Open(Ref::Channel(_))) => "Reply in channel",
        Some(Destination::Open(Ref::Decision(_))) => "View decision",
        Some(Destination::Open(Ref::PullRequest(_))) => "View pull request",
        Some(_) => "View issue",
        None => "Request unavailable",
    };
    let id = format!("brief-open-{}", item.id);
    h_flex().child(
        action_button(id, intent, Some(IconName::ArrowRight), label)
            .with_size(Size::Medium)
            .font_weight(FontWeight::SEMIBOLD)
            .disabled(destination.is_none())
            .on_click(cx.listener(move |this, _, _, cx| {
                let Some((route, status)) = this.hub.read(cx).briefing(&this.buffer, cx) else {
                    return;
                };
                if route.fleet != fleet || !status.actions.contains(&item) || destination.is_none()
                {
                    return;
                }
                cx.emit(ConversationEvent::OpenRequest(Box::new(Request {
                    fleet: fleet.clone(),
                    action: item.clone(),
                    unread: true,
                })));
            })),
    )
}

enum Destination {
    Reply,
    Open(Ref),
}

fn destination(
    conversation: &Conversation,
    key: &Route,
    item: &Action,
    cx: &Context<Conversation>,
) -> Option<Destination> {
    let hub = conversation.hub.read(cx);
    if crate::hub::attention::channel_reply(item) {
        if key.ship == item.ship_id {
            crate::compose::ask::agent(&conversation.roster, &conversation.buffer)?;
            return Some(Destination::Reply);
        }
        let buffer = hub.request_buffer(&key.fleet, item, cx)?;
        return match buffer.target {
            Target::Channel(name) if buffer.network == conversation.buffer.network => {
                Some(Destination::Open(Ref::Channel(name)))
            }
            _ => None,
        };
    }
    if item.kind == "decision" && !crate::decision_references::available(hub, cx) {
        return None;
    }
    crate::hub::attention::reference(item).map(Destination::Open)
}

impl Conversation {
    pub(crate) fn reply_to_request(
        &mut self,
        request: &Request,
        window: &mut gpui_kit::Window,
        cx: &mut Context<Self>,
    ) {
        let hub = self.hub.read(cx);
        let action = &request.action;
        if !hub
            .requests(cx)
            .iter()
            .any(|(fleet, item)| *fleet == request.fleet && *item == action)
            || hub.request_buffer(&request.fleet, action, cx).as_ref() != Some(&self.buffer)
            || crate::compose::ask::agent(&self.roster, &self.buffer).is_none()
        {
            return;
        }
        self.prepare_question(
            format!("/ask Regarding request {}, ", action.id),
            window,
            cx,
        );
        self.hub.update(cx, |hub, cx| {
            hub.briefings.read(&request.fleet, action);
            hub.briefings.save_receipts(cx);
            cx.notify();
        });
    }
}
