//! Nick syntax for finding mentions in message text, shared by message
//! markup and request trust.

/// Nick characters beyond letters and digits (RFC 2812 `special` and `-`).
const NICK_SPECIAL: &[char] = &['[', ']', '\\', '`', '_', '^', '{', '|', '}', '-'];

pub(crate) fn is_nick_char(character: char) -> bool {
    character.is_alphanumeric() || NICK_SPECIAL.contains(&character)
}

/// Whether `name` could be a nick mentioned in text. Deliberately looser
/// than RFC 2812: any letter or digit, Unicode included, may come first.
/// Use it only to find mentions, never to validate a nick.
pub fn is_mention_nick(name: &str) -> bool {
    !name.is_empty() && name.chars().all(is_nick_char)
}

/// Match a personal address without stripping punctuation that belongs
/// to the nick, or mistaking part of an email or a longer nick for it.
pub fn addresses(text: &str, nick: &str) -> bool {
    if nick.is_empty() {
        return false;
    }
    let text = subspace_client_irc::format::strip(text).to_lowercase();
    let nick = nick.to_lowercase();
    text.split_whitespace().enumerate().any(|(index, word)| {
        if index == 0 && word.strip_suffix([':', ',']) == Some(nick.as_str()) {
            return true;
        }
        word.trim_start_matches(['(', '"', '\'', '*', '<'])
            .strip_prefix('@')
            .and_then(|name| name.strip_prefix(&nick))
            .is_some_and(|tail| !tail.starts_with(is_nick_char))
    })
}

#[test]
fn explicit_addresses_preserve_the_whole_nick() {
    assert!(addresses("Check @Alex], please", "alex]"));
    assert!(addresses("Alex]: please check", "alex]"));
    assert!(addresses("(@\x0304alex)", "alex"));
    assert!(!addresses("@alex]", "alex"));
    assert!(!addresses("@alex-test", "alex"));
    assert!(!addresses("alex@example.org", "example"));
    assert!(!addresses("see https://example.org/@alex", "alex"));
}
