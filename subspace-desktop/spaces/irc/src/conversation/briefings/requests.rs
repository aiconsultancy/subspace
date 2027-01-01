//! Open the live request without changing its disposition.
use super::{Conversation, ConversationEvent, Route};
use crate::hub::attention::{Request, thread_root};
use crate::markup::Ref;
use gpui_kit::component::{Disableable as _, Sizable as _, Size, h_flex};
use gpui_kit::{Context, Div, FontWeight, ParentElement as _, Styled as _};
use subspace_api_client::channel_status::Action;
use subspace_client_irc::Target;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

/// The longest request title the API accepts, in characters.
const MAX_REQUEST_TITLE: usize = 200;

pub(super) fn open_request(
    conversation: &Conversation,
    key: &Route,
    item: &Action,
    cx: &Context<Conversation>,
) -> Div {
    let (fleet, item) = (key.fleet.clone(), item.clone());
    let destination = destination(conversation, key, &item, cx);
    let label = match &destination {
        Some(Destination::Reply) if thread_root(&item).is_some() => "Reply",
        Some(Destination::Reply) => "Ask in channel",
        Some(Destination::Open(Ref::Decision(_))) => "View decision",
        Some(Destination::Open(Ref::PullRequest(_))) => "View pull request",
        Some(_) => "View issue",
        None => "Request unavailable",
    };
    let id = format!("brief-open-{}", item.id);
    h_flex().child(
        action_button(id, Intent::Neutral, Some(IconName::ArrowRight), label)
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
        let buffer = hub.request_buffer(&key.fleet, item, cx)?;
        if buffer.network != conversation.buffer.network
            || !matches!(buffer.target, Target::Channel(_))
        {
            return None;
        }
        // A thread can outlive the officer who published the question.
        if thread_root(item).is_none() {
            crate::compose::ask::agent(&conversation.roster, &buffer)?;
        }
        return Some(Destination::Reply);
    }
    if item.kind == "decision" && !crate::decision_references::available(hub, cx) {
        return None;
    }
    crate::hub::attention::reference(item).map(Destination::Open)
}

impl Conversation {
    pub(crate) fn ask_in_channel(
        &mut self,
        title: &str,
        window: &mut gpui_kit::Window,
        cx: &mut Context<Self>,
    ) -> bool {
        self.prepare_question(question_prefix(title), window, cx)
    }
}

fn question_prefix(title: &str) -> String {
    // Keep IRC control codes out of a draft.
    let plain = title
        .chars()
        .take(MAX_REQUEST_TITLE)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>();
    let title = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.is_empty() {
        "/ask ".to_owned()
    } else {
        format!("/ask Regarding “{title}”, ")
    }
}

#[test]
fn fallback_is_one_plain_line() {
    assert_eq!(
        question_prefix(" Approve\x01\r\n\x02now?\x03"),
        "/ask Regarding “Approve now?”, "
    );
    assert_eq!(question_prefix("  "), "/ask ");
    assert_eq!(
        question_prefix(&"é".repeat(201)),
        format!("/ask Regarding “{}”, ", "é".repeat(200))
    );
}
