//! The activity events of the detail panel.

use std::cell::RefCell;
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash as _, Hasher as _};

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    Div, ElementId, InteractiveElement as _, IntoElement, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, div, px,
};
use subspace_framework::client_github::model::{GhEvent, display_name};
use subspace_framework::core::text::safe_url;
use subspace_framework::dashboard::html;
use subspace_framework::dashboard::rich::rich_text_prepared;
use subspace_framework::dashboard::{Tokens, links};

use super::{
    EVENT_BODY_INDENT_PX, EVENT_GAP_PX, OnAction, PanelInput, SECTION_GAP_PX, action_bar, glyph,
    heading, note,
};
use crate::model::age;
use crate::rows::{person_glyph, reviewer_badge};

/// The activity events and the second action bar below them, in the panel
/// over the diff view.
pub fn activity(
    body: Div,
    input: &PanelInput<'_>,
    tokens: &Tokens,
    key: &str,
    on: &OnAction,
) -> Div {
    if input.detail.is_none() {
        return body;
    }
    events(body, input, tokens, key).child(
        div()
            .mt(px(SECTION_GAP_PX))
            .child(action_bar(input, "bottom", tokens, on)),
    )
}

/// The activity events under their heading, once the details have loaded.
pub fn events(body: Div, input: &PanelInput<'_>, tokens: &Tokens, key: &str) -> Div {
    let Some(detail) = input.detail else {
        return body;
    };
    body.child(heading(
        format!("Activity ({})", detail.events.len()),
        tokens,
    ))
    .children(
        detail
            .events
            .iter()
            .enumerate()
            .map(|(index, event)| event_row(index, event, input, tokens, key)),
    )
}

const MAX_CACHED_COMMENTS: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CommentKey {
    item_key: String,
    identity: String,
    created_at: String,
}

struct CachedComment {
    body_hash: u64,
    body_html: String,
    markdown: SharedString,
}

thread_local! {
    static COMMENT_MARKDOWN_CACHE: RefCell<HashMap<CommentKey, CachedComment>> =
        RefCell::new(HashMap::new());
}

pub(crate) fn clear_comment_markdown_cache() {
    COMMENT_MARKDOWN_CACHE.with(|cache| cache.borrow_mut().clear());
}

fn hash_html(body_html: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    body_html.hash(&mut hasher);
    hasher.finish()
}

fn comment_markdown(item_key: &str, index: usize, event: &GhEvent) -> SharedString {
    let identity = event
        .url
        .clone()
        .unwrap_or_else(|| format!("index:{index}"));
    let cache_key = CommentKey {
        item_key: item_key.to_owned(),
        identity,
        created_at: event.created_at.clone(),
    };
    let body_hash = hash_html(&event.body_html);
    COMMENT_MARKDOWN_CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        if let Some(entry) = cache.get(&cache_key)
            && entry.body_hash == body_hash
            && entry.body_html == event.body_html
        {
            return entry.markdown.clone();
        }
        if cache.len() >= MAX_CACHED_COMMENTS {
            cache.clear();
        }
        let markdown: SharedString = html::to_markdown(&event.body_html).into();
        cache.insert(
            cache_key,
            CachedComment {
                body_hash,
                body_html: event.body_html.clone(),
                markdown: markdown.clone(),
            },
        );
        markdown
    })
}

fn event_row(
    index: usize,
    event: &GhEvent,
    input: &PanelInput<'_>,
    tokens: &Tokens,
    key: &str,
) -> impl IntoElement {
    v_flex()
        .mt(px(EVENT_GAP_PX))
        .gap_1()
        .child(event_header(index, event, input, tokens))
        .when(!event.body_html.trim().is_empty(), |el| {
            let markdown = comment_markdown(key, index, event);
            el.child(div().pl(px(EVENT_BODY_INDENT_PX)).child(rich_text_prepared(
                ElementId::Name(format!("gh-event-{key}-{index}").into()),
                markdown,
                |_, _, _| false,
            )))
        })
}

fn event_header(
    index: usize,
    event: &GhEvent,
    input: &PanelInput<'_>,
    tokens: &Tokens,
) -> impl IntoElement {
    let name = event
        .author
        .as_ref()
        .map_or("ghost".to_string(), |user| display_name(user).to_string());
    let url = event.url.clone().filter(|url| safe_url(url).is_some());
    let when = format!("{} ago", age(&event.created_at, input.now));
    h_flex()
        .gap_2()
        .child(glyph(
            person_glyph(event.author.as_ref(), input.account),
            tokens,
        ))
        .child(div().text_color(tokens.fg_strong).child(name))
        .when_some(event.review_state, |row, state| {
            let (badge, tag) = reviewer_badge(state);
            row.child(glyph(badge, tokens)).child(note(tag, tokens))
        })
        .child(div().flex_1())
        .child(
            div()
                .id(("gh-event-time", index))
                .text_color(tokens.muted)
                .when(url.is_some(), |el| el.cursor_pointer())
                .child(when)
                .on_click(move |_, _, cx| {
                    if let Some(url) = &url {
                        links::open(url, cx);
                    }
                }),
        )
}

#[cfg(test)]
mod tests {
    use subspace_framework::client_github::model::{EventKind, GhEvent};
    use subspace_framework::dashboard::html;

    use super::comment_markdown;

    fn event(url: &str, body_html: &str) -> GhEvent {
        GhEvent {
            kind: EventKind::Comment,
            author: None,
            created_at: "2026-10-01T09:00:00Z".into(),
            body_html: body_html.into(),
            review_state: None,
            url: Some(url.into()),
        }
    }

    #[test]
    fn comment_markdown_caches_identical_html_and_invalidates_on_edit() {
        let initial_html = "<p>Looks good to me — ready to merge after CI passes.</p>";
        let first_event = event(
            "https://github.com/octo/app/pull/1#issuecomment-1",
            initial_html,
        );
        let first = comment_markdown("octo/app#1", 0, &first_event);
        let second = comment_markdown("octo/app#1", 0, &first_event);

        assert_eq!(first.as_ref(), html::to_markdown(initial_html));
        assert_eq!(
            first.as_ptr(),
            second.as_ptr(),
            "repeated renders should reuse the cached SharedString"
        );

        let edited_html = "<p>Updated comment with a requested change before merge.</p>";
        let edited_event = event(
            "https://github.com/octo/app/pull/1#issuecomment-1",
            edited_html,
        );
        let edited = comment_markdown("octo/app#1", 0, &edited_event);
        assert_eq!(edited.as_ref(), html::to_markdown(edited_html));
        assert_ne!(edited.as_ref(), first.as_ref());
    }
}
