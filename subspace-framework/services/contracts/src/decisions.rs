//! Navigation to a decision by its project-scoped reference. The answering
//! board opens and reads it in its own scope.

use crate::{Contract, Request};

const LINK_PREFIX: &str = "subspace-decision:";
const NUMBER_DIGITS: std::ops::RangeInclusive<usize> = 5..=10;
const PROJECT_KEY_LENGTH: std::ops::RangeInclusive<usize> = 2..=10;

pub struct Decisions;

impl Contract for Decisions {
    const NAME: &'static str = "decisions";
    const VERSION: u32 = 1;
}

/// Navigation capability used by the host's board navigation broker.
// qual:api - Declared by app Spaces through the Framework facade.
pub struct OpenDecision;

impl Request for OpenDecision {
    type Contract = Decisions;
    const NAME: &'static str = "open";
    type Response = ();
}

/// A decision reference such as `D-00042-EXA`, ignoring ASCII case.
pub fn is_identifier(identifier: &str) -> bool {
    let mut parts = identifier.split('-');
    let (Some(prefix), Some(number), Some(key), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    prefix.eq_ignore_ascii_case("D")
        && NUMBER_DIGITS.contains(&number.len())
        && number.bytes().all(|byte| byte.is_ascii_digit())
        && PROJECT_KEY_LENGTH.contains(&key.len())
        && key.starts_with(|ch: char| ch.is_ascii_alphabetic())
        && key.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

pub fn link(identifier: &str) -> Option<String> {
    is_identifier(identifier).then(|| format!("{LINK_PREFIX}{identifier}"))
}

pub fn from_link(link: &str) -> Option<&str> {
    link.strip_prefix(LINK_PREFIX)
        .filter(|identifier| is_identifier(identifier))
}

const COMMENT: &str = "#comment=";
const COMMENT_ID_LENGTH: std::ops::RangeInclusive<usize> = 1..=128;

fn valid_comment(id: &str) -> bool {
    COMMENT_ID_LENGTH.contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// A navigation reference only. The receiver reads the comment under its own account.
// qual:api - Calling Spaces build this link through the Framework facade.
pub fn comment_link(identifier: &str, id: &str) -> Option<String> {
    let base = link(identifier)?;
    valid_comment(id).then(|| format!("{base}{COMMENT}{id}"))
}

/// Accepts a single comment fragment on a valid decision reference.
// qual:api - The answering Space validates a comment target through the facade.
pub fn from_comment_link(url: &str) -> Option<(&str, &str)> {
    let (base, id) = url.split_once(COMMENT)?;
    let identifier = from_link(base)?;
    valid_comment(id).then_some((identifier, id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comment_links_are_distinct_from_plain_references_and_reject_extra_segments() {
        let reference = "D-00002-EX";
        let url = comment_link(reference, "a1-b_2").unwrap();
        assert_eq!(from_comment_link(&url), Some((reference, "a1-b_2")));
        assert!(from_link(&url).is_none());
        assert!(from_comment_link(&link(reference).unwrap()).is_none());
        assert!(comment_link("bad", "ok").is_none());
        assert!(comment_link(reference, &"x".repeat(129)).is_none());
        for id in [
            "",
            "/",
            "../other",
            "x%2fy",
            "a#comment=b",
            "a?b",
            "a b",
            "a\nb",
        ] {
            assert!(comment_link(reference, id).is_none());
            assert!(
                from_comment_link(&format!("subspace-decision:{reference}#comment={id}")).is_none()
            );
        }
    }

    #[test]
    fn references_round_trip_without_accepting_extra_segments() {
        for identifier in ["d-00001-ex", "D-100000-PNG"] {
            assert_eq!(from_link(&link(identifier).unwrap()), Some(identifier));
        }
        for identifier in ["D-1-EX", "D-00001-X", "D-00001-EX-more", "D-00001-EX?q=x"] {
            assert!(link(identifier).is_none());
        }
        assert!(from_link("https://example.com/D-00001-EX").is_none());
    }
}
