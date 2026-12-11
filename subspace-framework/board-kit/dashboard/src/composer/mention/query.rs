//! Which `@word` at the cursor is being completed, and how people rank
//! for it.

use std::ops::Range;

use super::Person;

/// The longest query after `@` that still completes.
const MAX_QUERY_CHARS: usize = 64;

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

/// Up to `limit` people for `query`, best first: names that start with it,
/// then names with a word that starts with it, then names that contain it,
/// each alphabetical. Case does not matter; an empty query lists everyone
/// alphabetically.
pub fn rank<'a>(people: &'a [Person], query: &str, limit: usize) -> Vec<&'a Person> {
    let query = query.to_lowercase();
    let mut ranked: Vec<(u8, String, &Person)> = people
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

#[cfg(test)]
mod tests {
    use super::{Person, mention_query, rank};

    fn people() -> Vec<Person> {
        [
            ("u-1", "Sam Lee", false),
            ("u-2", "Alex Morgan", false),
            ("u-3", "Samira Khan", false),
            ("u-4", "Build agent", true),
        ]
        .into_iter()
        .map(|(id, name, agent)| Person::new(id, name, agent))
        .collect()
    }

    fn names<'a>(ranked: &[&'a Person]) -> Vec<&'a str> {
        ranked.iter().map(|person| person.name.as_ref()).collect()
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
}
