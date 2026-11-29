//! Distinguishes a server's echo of this connection's send from another
//! client's message under the same IRC nickname.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rustls::crypto::aws_lc_rs;

use super::Session;
use crate::codec::CLIENT_TAGS_LIMIT;
use crate::proto::{Message, serialise};

const NONCE_BYTES: usize = 16;

pub(super) struct Labels {
    prefix: Option<String>,
    last: u64,
}

impl Labels {
    pub(super) fn new() -> Self {
        let mut nonce = [0; NONCE_BYTES];
        let prefix = aws_lc_rs::default_provider()
            .secure_random
            .fill(&mut nonce)
            .ok()
            .map(|()| format!("send-{}-", URL_SAFE_NO_PAD.encode(nonce)));
        Self { prefix, last: 0 }
    }

    pub(super) fn tag(&mut self, messages: &mut [Message]) {
        let Some(prefix) = &self.prefix else {
            return;
        };
        for message in messages.iter_mut().filter(|message| labelable(message)) {
            let Some(next) = self.last.checked_add(1) else {
                return;
            };
            let label = format!("{prefix}{next}");
            if fits_label(message, &label) {
                message.tags.insert("label".into(), label);
                self.last = next;
            }
        }
    }

    pub(super) fn matches(&self, label: Option<&str>) -> bool {
        label
            .zip(self.prefix.as_deref())
            .and_then(|(label, prefix)| label.strip_prefix(prefix))
            .and_then(|serial| serial.parse::<u64>().ok())
            .is_some_and(|serial| serial > 0 && serial <= self.last)
    }
}

pub(super) fn enabled(session: &Session) -> bool {
    ["batch", "labeled-response", "echo-message"]
        .iter()
        .all(|cap| session.has_cap(cap))
}

fn labelable(message: &Message) -> bool {
    let standalone = matches!(message.command.as_str(), "PRIVMSG" | "NOTICE");
    let multiline = message.command == "BATCH"
        && message.param(0).starts_with('+')
        && message.param(1) == "draft/multiline";
    message.tag("batch").is_none() && message.tag("label").is_none() && (standalone || multiline)
}

fn fits_label(message: &Message, label: &str) -> bool {
    if message.tags.is_empty() {
        return true;
    }
    let wire = serialise(message);
    let tag_prefix = wire.split_once(' ').map_or(0, |(tags, _)| tags.len() + 1);
    tag_prefix + ";label=".len() + label.len() <= CLIENT_TAGS_LIMIT
}
