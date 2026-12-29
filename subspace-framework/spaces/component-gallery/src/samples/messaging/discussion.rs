//! A discussion: the composer with @mention completion, and a comment
//! thread with an edited reply and a deleted one.

use std::sync::Arc;

use gpui_kit::component::v_flex;
use gpui_kit::{App, AppContext as _, Context, Entity, ParentElement as _, Window, div};
use subspace_dashboard::comment_thread::{self, CommentFacts, CommentRow, DeleteQuestion};
use subspace_dashboard::composer::Composer;
use subspace_dashboard::composer::mention::{MentionCompletion, MentionPeople, Person};
use subspace_dashboard::{Tokens, rich};

use super::{COMPOSER_BOX, MESSAGE_WIDTH, PEOPLE};
use crate::ComponentGallery;
use crate::samples::{Sample, bounded, sample, sized};

/// The composer with the fixture people to mention.
pub(super) fn mention_composer(window: &mut Window, cx: &mut App) -> Entity<MentionCompletion> {
    let composer = cx.new(|cx| Composer::new("Comment", "Type @ to mention someone", window, cx));
    let people = cx.new(|cx| {
        let mut people = MentionPeople::default();
        let read = Arc::new(|| {
            Some(
                PEOPLE
                    .iter()
                    .enumerate()
                    .map(|(at, name)| Person::new(format!("fixture-{at}"), *name, false))
                    .chain([Person::new("fixture-agent", "Review agent", true)])
                    .collect(),
            )
        });
        people.set_source("gallery", read, cx);
        people
    });
    cx.new(|cx| MentionCompletion::new(composer, people, markup, window, cx))
}

/// What the gallery's chosen person becomes: the name, as plain text.
fn markup(person: &Person) -> String {
    format!("@{} ", person.name)
}

pub(crate) fn mention_completions(
    gallery: &ComponentGallery,
    tokens: &Tokens,
    _: &mut Window,
    _: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    vec![sample(
        "Type @ and part of a name; Up, Down and Enter choose",
        bounded(
            COMPOSER_BOX,
            tokens,
            gallery.retained.messaging.mention.clone(),
        ),
    )]
}

pub(crate) fn comment_rows(
    _: &ComponentGallery,
    tokens: &Tokens,
    _: &mut Window,
    _: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    let body = |id: &str, text: &str| div().child(rich::plain_text(format!("gallery-{id}"), text));
    let root = CommentFacts {
        author: PEOPLE[0].into(),
        notes: "2 hours ago".into(),
        ..CommentFacts::default()
    };
    let root = CommentRow::new("gallery", "root", root)
        .child(body(
            "root",
            "Should the review queue have an owner each week?",
        ))
        .render(tokens);
    let reply = CommentFacts {
        author: PEOPLE[1].into(),
        notes: "1 hour ago".into(),
        edited: true,
        nested: true,
        ..CommentFacts::default()
    };
    let reply = CommentRow::new("gallery", "reply", reply)
        .child(body("reply", "Yes. I can take the first week."))
        .render(tokens);
    let deleted = CommentFacts {
        deleted: true,
        nested: true,
        ..CommentFacts::default()
    };
    let deleted = CommentRow::new("gallery", "deleted", deleted).render(tokens);
    let question = DeleteQuestion {
        scope: "gallery".into(),
        id: "question".into(),
        notice: Some("You are offline. Try again.".into()),
        deleting: false,
    };
    vec![
        sample(
            "A root comment, an edited reply and a deleted reply",
            sized(
                MESSAGE_WIDTH,
                v_flex().child(comment_thread::thread(root, [reply, deleted])),
            ),
        ),
        sample(
            "The question before a comment is deleted, after a refused try",
            sized(
                MESSAGE_WIDTH,
                question.render(|_, _, _| {}, |_, _, _| {}, tokens),
            ),
        ),
    ]
}
