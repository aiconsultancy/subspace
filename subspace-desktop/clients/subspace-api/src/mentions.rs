//! @mentions in comments: who can be mentioned and the Markdown a chosen
//! person becomes, `@[Name](member:<id>)`. The Issues and Decisions comment
//! composers use the Framework's mention completion; [`completion`] hands it
//! these people and this markup.

use serde::Deserialize;

use crate::issue_writes::choices::all_pages;
use crate::memberships::{MembershipError, Scope};
use crate::query::MAX_LIST_PAGE_SIZE;
use crate::{Backend, Client, Error};

#[cfg(feature = "gpui")]
pub mod completion;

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
}

/// The Markdown that mentions `user_id` as `name`, with a space after it.
pub fn markup(name: &str, user_id: &str) -> String {
    format!("@[{}](member:{user_id}) ", label(name))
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
    use super::{MentionCandidate, label, markup};

    #[test]
    fn markup_carries_a_safe_label_and_the_id() {
        assert_eq!(
            markup("Sam [ops]\\\nLee", "0000-1"),
            "@[Sam opsLee](member:0000-1) "
        );
        let person = MentionCandidate::new("0000-1", "Sam", false);
        assert_eq!(label("[]"), "member");
        assert_eq!(label(&"x".repeat(200)).chars().count(), 120);
        assert_eq!(format!("{person:?}"), "MentionCandidate([redacted])");
    }
}
