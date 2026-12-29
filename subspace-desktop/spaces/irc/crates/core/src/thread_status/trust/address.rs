//! Resolve channel addressees from a request, independently of the
//! server account used to authenticate any progress notice.

use crate::nick::{is_mention_nick, is_nick_char};

pub(super) fn channel_addressees(text: &str) -> Vec<String> {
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
    if let Some((_, body)) = text
        .strip_prefix("[on behalf of ")
        .and_then(|rest| rest.split_once(']'))
    {
        return body.trim_start();
    }
    // A client can attribute a request to a person and model. Strip
    // only the leading attribution. It never authenticates the reply.
    let Some((author, body)) = text
        .strip_prefix("On behalf of ")
        .and_then(|rest| rest.split_once(':'))
    else {
        return text;
    };
    let Some((name, model)) = author
        .strip_suffix(')')
        .and_then(|author| author.rsplit_once(" ("))
    else {
        return text;
    };
    if name.trim().is_empty() || model.trim().is_empty() || author.contains(['\n', '\r']) {
        return text;
    }
    body.trim_start()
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
