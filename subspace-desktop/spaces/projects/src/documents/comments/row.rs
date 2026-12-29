//! A thread in its card: the passage it is about, its comments, and what the
//! person may do with it.

mod comment;
mod quote;
use comment::comment;
use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _,
};
pub(super) use quote::new_quote;
use quote::quote_box;
use subspace_api_client::documents::DocumentThread;
use subspace_framework::dashboard::{Tokens, action::card_button, comment_thread};

use super::{actions, pane::CommentsPane, placement::Quote};

/// Starts the element IDs of every comment.
pub(super) const SCOPE: &str = "document";

pub(super) fn threads(
    pane: &CommentsPane,
    tokens: &Tokens,
    cx: &mut Context<CommentsPane>,
) -> Vec<AnyElement> {
    let threads = pane.discussion.read(cx).threads.clone().unwrap_or_default();
    let placed = pane.placement.threads.iter().filter_map(|placed| {
        let thread = threads.get(placed.thread)?;
        Some(card(pane, thread, placed.quote.as_ref(), tokens, cx))
    });
    placed.collect()
}

fn card(
    pane: &CommentsPane,
    thread: &DocumentThread,
    quote: Option<&Quote>,
    tokens: &Tokens,
    cx: &mut Context<CommentsPane>,
) -> AnyElement {
    let root = &thread.root;
    let quote = quote.map(|quote| {
        let shown = quote.range.is_some() && pane.reading.latest;
        let words = quote_box(quote, tokens);
        if !shown {
            return words.into_any_element();
        }
        let id = root.id.clone();
        card_button(
            SharedString::from(format!("document-comment-quote:{id}")),
            format!("Show in the text: “{}”", quote.words),
            words,
        )
        .on_click(cx.listener(move |this, _, _, cx| this.show_passage(&id, cx)))
        .into_any_element()
    });
    let replies: Vec<_> = thread
        .replies
        .iter()
        .map(|reply| comment(pane, reply, true, tokens, cx))
        .collect();
    let comments = comment_thread::thread(comment(pane, root, false, tokens, cx), replies);
    let border = if pane.is_active(&root.id) {
        tokens.yellow
    } else {
        tokens.hair
    };
    let card = v_flex()
        .id(SharedString::from(format!("document-thread:{}", root.id)))
        .test_support()
        .w_full()
        .min_w_0()
        .gap_2()
        .p_3()
        .border_1()
        .border_color(border)
        .rounded(tokens.surface_radius)
        .children(quote)
        .child(comments)
        .child(actions::of_thread(pane, root, tokens, cx));
    pane.anchored_comment(&root.id, card.into_any_element())
}
