//! Navigation to a project's or an initiative's document, and to a comment on
//! it, by ID. The answering board opens and reads them under its own account.

use crate::{Contract, Request};

const LINK_PREFIX: &str = "subspace-shared-document:";
const COMMENT: &str = "#comment=";
const ID_LENGTH: std::ops::RangeInclusive<usize> = 1..=128;

pub struct Documents;

impl Contract for Documents {
    const NAME: &'static str = "documents";
    const VERSION: u32 = 1;
}

/// Navigation capability used by the host's board navigation broker.
// qual:api - Declared by app Spaces through the Framework facade.
pub struct OpenDocument;

impl Request for OpenDocument {
    type Contract = Documents;
    const NAME: &'static str = "open";
    type Response = ();
}

fn is_id(id: &str) -> bool {
    ID_LENGTH.contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// A link to `document`, at `comment_id` if there is one. None for an ID that no
/// service gives.
// qual:api - Calling Spaces build this link through the Framework facade.
pub fn link(document: &str, comment_id: Option<&str>) -> Option<String> {
    if !is_id(document) || !comment_id.is_none_or(is_id) {
        return None;
    }
    let comment_id = comment_id.map(|id| format!("{COMMENT}{id}"));
    Some(format!(
        "{LINK_PREFIX}{document}{}",
        comment_id.unwrap_or_default()
    ))
}

/// The document that `link` names, and the comment.
// qual:api - The answering Space reads the link through the facade.
pub fn from_link(link: &str) -> Option<(&str, Option<&str>)> {
    let target = link.strip_prefix(LINK_PREFIX)?;
    let (document, comment_id) = match target.split_once(COMMENT) {
        Some((document, comment_id)) => (document, Some(comment_id)),
        None => (target, None),
    };
    (is_id(document) && comment_id.is_none_or(is_id)).then_some((document, comment_id))
}

#[cfg(test)]
mod tests {
    use super::{from_link, link};

    #[test]
    fn links_lead_back_to_their_document_and_comment() {
        for comment in [None, Some("a1-b_2")] {
            let link = link("0198-doc", comment).unwrap();
            assert_eq!(from_link(&link), Some(("0198-doc", comment)));
        }
    }

    #[test]
    fn other_links_and_ids_are_refused() {
        let long = "x".repeat(129);
        for id in [
            "",
            "/",
            "../other",
            "a#comment=b",
            "a?b",
            "a b",
            "a\nb",
            &long,
        ] {
            assert!(link(id, None).is_none(), "{id:?}");
            assert!(link("doc", Some(id)).is_none(), "{id:?}");
            let url = format!("subspace-shared-document:doc#comment={id}");
            assert!(from_link(&url).is_none(), "{id:?}");
        }
        assert!(from_link("subspace-decision:doc").is_none());
        assert!(from_link("https://example.com/doc").is_none());
    }
}
