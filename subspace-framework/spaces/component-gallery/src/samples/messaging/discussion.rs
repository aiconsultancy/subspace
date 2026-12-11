//! A discussion: the composer with @mention completion.

use std::sync::Arc;

use gpui_kit::{App, AppContext as _, Context, Entity, Window};
use subspace_dashboard::Tokens;
use subspace_dashboard::composer::Composer;
use subspace_dashboard::composer::mention::{MentionCompletion, MentionPeople, Person};

use super::{COMPOSER_BOX, PEOPLE};
use crate::ComponentGallery;
use crate::samples::{Sample, bounded, sample};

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
