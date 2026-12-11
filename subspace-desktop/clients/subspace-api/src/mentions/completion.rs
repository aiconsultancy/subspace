//! What the Framework's @mention completion needs from the API: the people
//! a comment can mention, as its [`Person`], and the `member:` Markdown a
//! chosen person becomes.

use std::sync::Arc;

use subspace_framework::dashboard::composer::mention::{PeopleRead, Person};

use super::{MentionCandidate, markup};

/// The [`Markup`](subspace_framework::dashboard::composer::mention::Markup)
/// for Subspace comments: `@[Name](member:<id>) `.
pub fn member_markup(person: &Person) -> String {
    markup(&person.name, &person.id)
}

/// A [`PeopleRead`] over `read`, such as a scoped `mention_candidates`.
pub fn people_read(
    read: impl Fn() -> Option<Vec<MentionCandidate>> + Send + Sync + 'static,
) -> PeopleRead {
    Arc::new(move || Some(read()?.into_iter().map(person).collect()))
}

fn person(candidate: MentionCandidate) -> Person {
    Person::new(candidate.user_id, candidate.name, candidate.agent)
}

#[cfg(test)]
mod tests {
    use super::{MentionCandidate, member_markup, people_read};

    #[test]
    fn people_carry_their_id_and_become_member_markup() {
        let read = people_read(|| Some(vec![MentionCandidate::new("user-1", "Sam [x]", true)]));
        let people = read().unwrap();
        assert!(people[0].agent);
        assert_eq!(member_markup(&people[0]), "@[Sam x](member:user-1) ");
        assert!(
            people_read(|| None)().is_none(),
            "a failed read stays failed"
        );
    }
}
