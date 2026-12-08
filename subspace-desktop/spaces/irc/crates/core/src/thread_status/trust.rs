//! Which progress notices Channels trusts, and so folds.
//!
//! The tag is the sender's to choose, so a notice is trusted only when the
//! server vouches for who sent it. It must be a recognised progress notice
//! ([`super::marker`]) that replies to a request this buffer holds: a
//! message or action, and in a private conversation our own. The request
//! names the accounts it asks with `@nick` mentions, or a leading `nick:`
//! or `nick,` address.
//! A private conversation's request names its partner. The
//! notice's `account` tag, which only the server sets, must equal that
//! nick, ignoring ASCII case. A request that asks its own sender, by nick
//! or by the sender's account, is none.
//!
//! Owner decision, 21 November 2026: a notice is trusted when its server
//! account equals the addressed nick. Fleet IRC servers are private and
//! tie each nick to the account of the same name, so only the agent's own
//! account can send as its nick there.

use subspace_client_irc::{Line, LineKind, Target};

use super::requests::{Arrival, Asked, Ending, Notice};
use super::{Phase, marker};
use crate::nick::{is_mention_nick, is_nick_char};
use crate::state::{Buffer, IrcState};

/// What live `line`, to be held as `seq`, brings to its buffer's requests:
/// progress, trusted or not, or a request.
pub(crate) fn arrival(state: &IrcState, line: &Line, seq: i64) -> Arrival {
    if let Some(notice) = notice(line, seq) {
        let trusted = state
            .buffer(&line.buffer)
            .is_some_and(|held| held.requests.trusts(&notice));
        return Arrival::Progress { notice, trusted };
    }
    request(line).map_or(Arrival::Other, Arrival::Request)
}

/// Every request `held` holds.
pub(crate) fn asked(held: &Buffer) -> Vec<Asked> {
    held.entries
        .iter()
        .filter_map(|entry| request(&entry.line))
        .collect()
}

/// Every progress notice `held` holds.
pub(crate) fn notices(held: &Buffer) -> Vec<Notice> {
    held.entries
        .iter()
        .filter_map(|entry| notice(&entry.line, entry.seq))
        .collect()
}

/// `line` as progress on the request it answers. `None` when it is no
/// progress notice.
fn notice(line: &Line, seq: i64) -> Option<Notice> {
    let marker = marker(line)?;
    Some(Notice {
        seq,
        request: line.reply_to.clone()?,
        ending: match marker.phase {
            Phase::Finished(outcome) => Some(Ending {
                outcome: Some(outcome),
                at: Some(line.time),
            }),
            _ => None,
        },
        account: line.account.clone(),
    })
}

/// `line` as a request: a message or action with a message ID that asks
/// an agent other than its sender, by nick or by the sender's account. Its
/// ID, and the nick it asks in ASCII lower case.
fn request(line: &Line) -> Option<Asked> {
    let eligible = matches!(line.kind, LineKind::Privmsg | LineKind::Action);
    let id = line.id.as_deref().filter(|id| eligible && !id.is_empty())?;
    let mut nicks = addressees(line);
    nicks.retain(|nick| {
        ![line.from.as_deref(), line.account.as_deref()]
            .into_iter()
            .flatten()
            .any(|sender| sender.eq_ignore_ascii_case(nick))
    });
    (!nicks.is_empty()).then(|| Asked {
        id: id.to_owned(),
        nicks,
    })
}

/// A query addresses its partner. A channel message addresses the people
/// it mentions and any leading bare nick address.
fn addressees(request: &Line) -> Vec<String> {
    match &request.buffer.target {
        Target::Query(partner) if request.own => vec![partner.to_ascii_lowercase()],
        Target::Channel(_) => {
            let plain = subspace_client_irc::format::strip(&request.text);
            channel_addressees(&plain)
        }
        Target::Query(_) | Target::Server => Vec::new(),
    }
}

fn channel_addressees(text: &str) -> Vec<String> {
    let text = without_attribution(text.trim_start());
    let leading = leading_mentions(text);
    if !leading.is_empty() {
        return leading;
    }
    if let Some(nick) = leading_nick(text) {
        return vec![nick.to_ascii_lowercase()];
    }
    distinct(mentions(text))
}

/// Recognise a list such as `@one @two` or `@one and @two` before prose.
fn leading_mentions(text: &str) -> Vec<String> {
    let mut words = text.split_whitespace();
    let Some(first) = words.next().and_then(leading_mention) else {
        return Vec::new();
    };
    let rest = std::iter::from_fn(|| {
        let word = words.next()?;
        let mention = if word.eq_ignore_ascii_case("and") {
            words.next()?
        } else {
            word
        };
        leading_mention(mention)
    });
    distinct(std::iter::once(first).chain(rest))
}

fn without_attribution(text: &str) -> &str {
    text.strip_prefix("[on behalf of ")
        .and_then(|attribution| attribution.split_once(']'))
        .map_or(text, |(_, body)| body.trim_start())
}

fn distinct<'a>(nicks: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut distinct = Vec::new();
    for nick in nicks.map(str::to_ascii_lowercase) {
        if !distinct.contains(&nick) {
            distinct.push(nick);
        }
    }
    distinct
}

fn leading_mention(word: &str) -> Option<&str> {
    word.strip_prefix('@')?
        .split(|character| character != '@' && !is_nick_char(character))
        .next()
        .filter(|nick| is_mention_nick(nick))
}

/// A leading bare `nick:` or `nick,` is also an address. The comma
/// before an explicit mention may just end a greeting, as in `Thanks, @nick`.
fn leading_nick(text: &str) -> Option<&str> {
    let first = text.split_whitespace().next()?;
    let comma = !text[first.len()..].trim_start().starts_with('@');
    first
        .strip_suffix(':')
        .or_else(|| comma.then(|| first.strip_suffix(',')).flatten())
        .filter(|nick| is_mention_nick(nick))
}

/// Explicit tagged addressees, including a list after an attribution or
/// in the body, as Stargate receives them. Skip URLs and email addresses.
fn mentions(text: &str) -> impl Iterator<Item = &str> {
    text.split_whitespace()
        .filter(|word| !word.contains("://"))
        .flat_map(|word| word.split(|character| character != '@' && !is_nick_char(character)))
        .filter_map(|word| word.strip_prefix('@').filter(|nick| is_mention_nick(nick)))
}
