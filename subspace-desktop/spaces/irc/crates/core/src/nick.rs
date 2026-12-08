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
