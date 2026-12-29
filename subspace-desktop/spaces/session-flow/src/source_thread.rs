//! Parser for Stargate prompt source identity lines (`s=...;c=...;t=...;m=...;u=...[;r=...]`)
//! used to extract canonical conversation thread IDs from IRC, Slack, and Teams turns.

/// Messaging transport that originated a conversation thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum ThreadTransport {
    Irc,
    Slack,
    Teams,
}

impl ThreadTransport {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Irc => "IRC",
            Self::Slack => "Slack",
            Self::Teams => "Teams",
        }
    }

    pub(crate) fn scheme(self) -> &'static str {
        match self {
            Self::Irc => "irc",
            Self::Slack => "slack",
            Self::Teams => "teams",
        }
    }
}

/// Canonical unique identity of a conversation thread extracted from a message header.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ThreadRef {
    pub transport: ThreadTransport,
    pub channel: String,
    pub root_id: String,
}

impl ThreadRef {
    pub(crate) fn new(transport: ThreadTransport, channel: &str, root_id: &str) -> Self {
        Self {
            transport,
            channel: channel.to_owned(),
            root_id: root_id.to_owned(),
        }
    }

    /// Stable unique identifier suitable for URLs and cross-Space links.
    pub(crate) fn canonical_id(&self) -> String {
        format!(
            "{}:{}:{}",
            self.transport.scheme(),
            self.channel,
            self.root_id
        )
    }

    /// Compact display badge (e.g. `IRC #bridge · msg_91a4`).
    pub(crate) fn display_badge(&self) -> String {
        format!(
            "{} {} · {}",
            self.transport.label(),
            self.channel,
            self.root_id
        )
    }
}

/// Extract a canonical [`ThreadRef`] from the first line of a Stargate-framed prompt.
///
/// Matches Stargate's `sourceLine` format in `src/backends/backend.ts`:
/// `s=<transport>;c=<channel>;t=<thread>;m=<message>;u=<user>[;r=<irc-root>]`.
pub(crate) fn extract_thread_from_prompt(prompt_text: &str) -> Option<ThreadRef> {
    let first_line = prompt_text.lines().next()?.trim();
    if !first_line.starts_with("s=") {
        return None;
    }

    let mut transport = None;
    let mut channel = None;
    let mut thread = None;
    let mut reply_root = None;

    for part in first_line.split(';') {
        let Some((key, raw_value)) = part.split_once('=') else {
            continue;
        };
        match key {
            "s" => transport = parse_transport(raw_value),
            "c" => channel = decode_percent(raw_value),
            "t" => thread = decode_percent(raw_value),
            "r" => reply_root = decode_percent(raw_value),
            _ => {}
        }
    }

    let transport = transport?;
    let channel = channel.filter(|value| !value.is_empty())?;
    let root_id = match transport {
        ThreadTransport::Irc | ThreadTransport::Teams => reply_root.or(thread),
        ThreadTransport::Slack => thread,
    }
    .filter(|value| !value.is_empty())?;

    Some(ThreadRef {
        transport,
        channel,
        root_id,
    })
}

/// Strip the leading Stargate `s=...` source header from prompt prose for clean display.
pub(crate) fn strip_source_header(prompt_text: &str) -> &str {
    let Some((first_line, rest)) = prompt_text.split_once('\n') else {
        return prompt_text;
    };
    if first_line.trim().starts_with("s=") {
        rest.trim_start_matches('\n')
    } else {
        prompt_text
    }
}

const TRANSPORTS: &[(&str, ThreadTransport)] = &[
    ("irc", ThreadTransport::Irc),
    ("slack", ThreadTransport::Slack),
    ("teams", ThreadTransport::Teams),
];

fn parse_transport(raw: &str) -> Option<ThreadTransport> {
    TRANSPORTS
        .iter()
        .find(|(name, _)| *name == raw)
        .map(|(_, transport)| *transport)
}

pub(crate) fn decode_percent(encoded: &str) -> Option<String> {
    const HEX_RADIX: u32 = 16;
    const HEX_SHIFT: u8 = 4;
    let mut bytes = encoded.bytes();
    let mut out = Vec::with_capacity(encoded.len());
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let hi = char::from(bytes.next()?).to_digit(HEX_RADIX)? as u8;
            let lo = char::from(bytes.next()?).to_digit(HEX_RADIX)? as u8;
            out.push((hi << HEX_SHIFT) | lo);
        } else {
            out.push(byte);
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::{ThreadRef, ThreadTransport, extract_thread_from_prompt, strip_source_header};

    #[test]
    fn extracts_irc_thread_root_preferring_reply_root_tag() {
        let prompt = "s=irc;c=%23bridge;t=msg_reply_99;m=msg_reply_99;u=vega;r=msg_root_14\n\nFollow up on SQLite WAL reads.";
        let parsed = extract_thread_from_prompt(prompt);
        assert_eq!(
            parsed,
            Some(ThreadRef::new(
                ThreadTransport::Irc,
                "#bridge",
                "msg_root_14"
            ))
        );
        assert_eq!(
            strip_source_header(prompt),
            "Follow up on SQLite WAL reads."
        );
    }

    #[test]
    fn extracts_slack_and_teams_threads() {
        let slack = "s=slack;c=C08OPS;t=1734391200.001100;m=1734391245.001200;u=U42\n\nCheck pairing revocation.";
        assert_eq!(
            extract_thread_from_prompt(slack),
            Some(ThreadRef::new(
                ThreadTransport::Slack,
                "C08OPS",
                "1734391200.001100"
            ))
        );

        let teams = "s=teams;c=19%3Adesktop;t=1734220800007;m=1734220800009;u=aad-7;r=1734220800001\n\nAudit hairlines.";
        assert_eq!(
            extract_thread_from_prompt(teams),
            Some(ThreadRef::new(
                ThreadTransport::Teams,
                "19:desktop",
                "1734220800001"
            ))
        );
    }
}
