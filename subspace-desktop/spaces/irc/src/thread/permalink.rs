//! A thread permalink resolves only against its source network.

use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::{AnyView, App, Entity, Window};
use subspace_client_irc::{BufferKey, Target};

use crate::conversation::{Conversation, mentions_in};
use crate::hub::Hub;
use crate::message_preview::{self, Message};
use crate::state::{Buffer, Entry, IrcState};

const TITLE_CHARS: usize = 44;

pub(crate) fn fallback(channel: &str) -> String {
    format!("Thread in {channel}")
}

pub(crate) fn title(
    source: &Conversation,
    (channel, id): (&str, &str),
    cx: &App,
) -> Option<String> {
    let (key, held) = target(&source.hub.read(cx).state, &source.buffer, channel)?;
    let root = entry(key, held, id)?;
    let plain = crate::markup::rich(&root.line.text, &crate::markup::Mentions::default())
        .map_or_else(
            || subspace_client_irc::format::strip(&root.line.text),
            |rendered| rendered.plain,
        );
    let flat = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = flat.chars();
    let mut title: String = chars.by_ref().take(TITLE_CHARS).collect();
    if chars.next().is_some() {
        let end = title.rfind(' ').unwrap_or(title.len());
        title.truncate(end);
        title.push('…');
    }
    (!title.is_empty()).then_some(title)
}

pub(crate) fn tooltip(
    hub: &Entity<Hub>,
    source: &BufferKey,
    (channel, id): (&str, &str),
    window: &mut Window,
    cx: &mut App,
) -> AnyView {
    let loaded = target(&hub.read(cx).state, source, channel)
        .and_then(|(key, held)| super::model::build(key, held, id).map(|thread| (key, thread)));
    let Some((key, thread)) = loaded else {
        return Tooltip::new(format!("{} · Open to load messages", fallback(channel)))
            .build(window, cx);
    };
    let mentions = mentions_in(hub.read(cx), key, cx);
    let messages = std::iter::once(&thread.root)
        .chain(thread.replies.last())
        .map(|entry| Message::new(entry, &mentions, cx))
        .collect();
    let reply = if thread.reply_count == 1 {
        "reply"
    } else {
        "replies"
    };
    let heading = format!(
        "{} · {} {reply} loaded",
        fallback(channel),
        thread.reply_count
    );
    message_preview::tooltip(messages, Some(heading), window, cx)
}

fn target<'a>(
    state: &'a IrcState,
    source: &BufferKey,
    channel: &str,
) -> Option<(&'a BufferKey, &'a Buffer)> {
    state.buffers().find(|(key, _)| {
        key.network == source.network
            && matches!(&key.target, Target::Channel(name) if name.eq_ignore_ascii_case(channel))
            && !state.joins.retired(key)
    })
}

fn entry<'a>(key: &BufferKey, held: &'a Buffer, id: &str) -> Option<&'a Entry> {
    held.entries
        .iter()
        .find(|entry| entry.line.buffer == *key && entry.line.id.as_deref() == Some(id))
}
