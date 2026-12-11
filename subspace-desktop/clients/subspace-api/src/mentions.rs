//! @mentions in comments: who can be mentioned, which `@word` at the cursor
//! is being completed, how candidates rank for it, and the Markdown a chosen
//! person becomes, `@[Name](member:<id>)`. The Issues and Decisions comment
//! composers share it; [`completion`] is the list they show.

use std::ops::Range;

use serde::Deserialize;

use crate::issue_writes::choices::all_pages;
use crate::memberships::{MembershipError, Scope};
use crate::query::MAX_LIST_PAGE_SIZE;
use crate::{Backend, Client, Error};

#[cfg(feature = "gpui")]
pub mod completion;

/// The longest query after `@` that still completes.
const MAX_QUERY_CHARS: usize = 64;
/// The longest name kept in a mention's label.
const MAX_LABEL_CHARS: usize = 120;

/// A person or agent a comment can mention.
#[derive(Clone, PartialEq, Eq)]
pub struct MentionCandidate {
    pub user_id: String,
    pub name: String,
    pub agent: bool,
}

impl std::fmt::Debug for MentionCandidate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MentionCandidate([redacted])")
    }
}

impl MentionCandidate {
    pub fn new(user_id: impl Into<String>, name: impl Into<String>, agent: bool) -> Self {
        Self {
            user_id: user_id.into(),
            name: name.into(),
            agent,
        }
    }

    /// The Markdown that mentions this person, with a space after it so
    /// typing carries on.
    pub fn markup(&self) -> String {
        format!("@[{}](member:{}) ", label(&self.name), self.user_id)
    }
}

/// The `@word` that ends at `cursor`: its byte range, `@` included, and the
/// query after the `@`. None when the word does not start with `@`, or it is
/// already a mention's Markdown.
pub fn mention_query(text: &str, cursor: usize) -> Option<(Range<usize>, &str)> {
    let mut cursor = cursor.min(text.len());
    while !text.is_char_boundary(cursor) {
        cursor -= 1;
    }
    let start = text[..cursor]
        .char_indices()
        .rev()
        .find(|(_, character)| character.is_whitespace())
        .map_or(0, |(at, character)| at + character.len_utf8());
    let query = text[start..cursor].strip_prefix('@')?;
    let plain = !query.contains(['@', '[', ']', '(', ')']);
    (plain && query.chars().count() <= MAX_QUERY_CHARS).then_some((start..cursor, query))
}

/// Up to `limit` candidates for `query`, best first: names that start with
/// it, then names with a word that starts with it, then names that contain
/// it, each alphabetical. Case does not matter; an empty query lists
/// everyone alphabetically.
pub fn rank<'a>(
    people: &'a [MentionCandidate],
    query: &str,
    limit: usize,
) -> Vec<&'a MentionCandidate> {
    let query = query.to_lowercase();
    let mut ranked: Vec<(u8, String, &MentionCandidate)> = people
        .iter()
        .filter_map(|person| {
            let name = person.name.to_lowercase();
            closeness(&name, &query).map(|close| (close, name, person))
        })
        .collect();
    ranked.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    ranked
        .into_iter()
        .take(limit)
        .map(|(_, _, person)| person)
        .collect()
}

fn closeness(name: &str, query: &str) -> Option<u8> {
    if name.starts_with(query) {
        Some(0)
    } else if name.split_whitespace().any(|word| word.starts_with(query)) {
        Some(1)
    } else {
        name.contains(query).then_some(2)
    }
}

/// A name the mention syntax can carry: no brackets, backslashes or line
/// breaks, at most 120 characters.
fn label(name: &str) -> String {
    let kept: String = name
        .chars()
        .filter(|character| !matches!(character, '[' | ']' | '\\' | '\n' | '\r'))
        .take(MAX_LABEL_CHARS)
        .collect();
    let kept = kept.trim();
    if kept.is_empty() {
        "member".to_owned()
    } else {
        kept.to_owned()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct User {
    id: String,
    display_name: String,
    kind: String,
}

// qual:allow(coupling, oi) reason: "The mention read prefers the project roster and falls back to the organisation's people, as the API allows each."
impl Client {
    /// Who a comment in `project` can mention: the project's members when
    /// the caller may read them, otherwise the organisation's people and
    /// agents.
    pub fn mention_candidates(
        &self,
        project: Option<&str>,
    ) -> Result<Vec<MentionCandidate>, Error> {
        self.current()?;
        let members = match project {
            Some(project) if self.backend == Backend::Subspace => self.project_members(project)?,
            _ => Vec::new(),
        };
        let people = if members.is_empty() {
            self.organisation_people()?
        } else {
            members
        };
        self.current()?;
        Ok(people)
    }

    /// The project's roster, or nothing when the API keeps it from the
    /// caller.
    fn project_members(&self, project: &str) -> Result<Vec<MentionCandidate>, Error> {
        match self.membership_roster(Scope::Project, project) {
            Ok(roster) => Ok(roster
                .members
                .into_iter()
                .map(|member| MentionCandidate::new(member.user_id, member.display_name, false))
                .collect()),
            Err(MembershipError::Read(Error::Forbidden | Error::NotFound)) => Ok(Vec::new()),
            Err(MembershipError::Read(error)) => Err(error),
            Err(MembershipError::Conflict | MembershipError::Unconfirmed) => Ok(Vec::new()),
        }
    }

    fn organisation_people(&self) -> Result<Vec<MentionCandidate>, Error> {
        if self.backend == Backend::Nett {
            return Ok(self
                .nett_members()?
                .into_iter()
                .map(|(id, name)| MentionCandidate::new(id, name, false))
                .collect());
        }
        let rows: Vec<User> =
            all_pages(|page| self.get(&["users"], &page.parameters(MAX_LIST_PAGE_SIZE)?))?;
        Ok(rows
            .into_iter()
            .filter(|user| matches!(user.kind.as_str(), "human" | "agent"))
            .map(|user| {
                let agent = user.kind == "agent";
                MentionCandidate::new(user.id, user.display_name, agent)
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::{MentionCandidate, label, mention_query, rank};

    fn people() -> Vec<MentionCandidate> {
        [
            ("u-1", "Sam Lee", false),
            ("u-2", "Alex Morgan", false),
            ("u-3", "Samira Khan", false),
            ("u-4", "Build agent", true),
        ]
        .into_iter()
        .map(|(id, name, agent)| MentionCandidate::new(id, name, agent))
        .collect()
    }

    fn names<'a>(ranked: &[&'a MentionCandidate]) -> Vec<&'a str> {
        ranked.iter().map(|person| person.name.as_str()).collect()
    }

    #[test]
    fn only_a_word_that_starts_with_at_completes() {
        assert_eq!(mention_query("@", 1), Some((0..1, "")));
        assert_eq!(mention_query("hi @sa", 6), Some((3..6, "sa")));
        assert_eq!(
            mention_query("hi @sa there", 6),
            Some((3..6, "sa")),
            "mid-text"
        );
        assert_eq!(mention_query("hi sam", 6), None);
        assert_eq!(mention_query("alex@example.com", 16), None, "an address");
        assert_eq!(mention_query("@[Sam", 5), None, "already a mention");
        assert_eq!(mention_query("x @sam ", 7), None, "after the space");
        assert_eq!(mention_query("é@", 1), None, "inside a character");
        assert_eq!(mention_query(&format!("@{}", "a".repeat(65)), 66), None);
    }

    #[test]
    fn names_rank_by_prefix_then_word_then_substring() {
        let people = people();
        assert_eq!(names(&rank(&people, "sam", 8)), ["Sam Lee", "Samira Khan"]);
        assert_eq!(
            names(&rank(&people, "MOR", 8)),
            ["Alex Morgan"],
            "a later word"
        );
        assert_eq!(
            names(&rank(&people, "an", 8)),
            ["Alex Morgan", "Samira Khan"]
        );
        assert_eq!(
            names(&rank(&people, "a", 8)),
            ["Alex Morgan", "Build agent", "Sam Lee", "Samira Khan"]
        );
        assert_eq!(
            names(&rank(&people, "", 2)),
            ["Alex Morgan", "Build agent"],
            "everyone, alphabetical, up to the limit"
        );
        assert!(rank(&people, "zed", 8).is_empty());
    }

    #[test]
    fn markup_carries_a_safe_label_and_the_id() {
        let person = MentionCandidate::new("0000-1", "Sam [ops]\\\nLee", false);
        assert_eq!(person.markup(), "@[Sam opsLee](member:0000-1) ");
        assert_eq!(label("[]"), "member");
        assert_eq!(label(&"x".repeat(200)).chars().count(), 120);
        assert_eq!(format!("{person:?}"), "MentionCandidate([redacted])");
    }
}
