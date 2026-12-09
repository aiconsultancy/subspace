//! Layout shared by the transcript's reactions and the inspector's reaction strip.

use gpui_kit::component::h_flex;
use gpui_kit::{AnyElement, IntoElement as _, ParentElement as _, Styled as _};

use super::{Entry, ReactionSummary, RowContext, SHOWN_PILLS, add_control, frame, overflow, pill};
use crate::transcript::actions::thread_stop;
use subspace_irc_core::reactions::choices::choices;

/// The reactions row under a transcript message, if it has reactions.
pub(crate) fn row(entry: &Entry, context: &RowContext) -> Option<AnyElement> {
    let summaries = context.reactions.get(&entry.seq)?;
    Some(reaction_row(entry, context, summaries, false))
}

fn reaction_row(
    entry: &Entry,
    context: &RowContext,
    summaries: &[ReactionSummary],
    thread: bool,
) -> AnyElement {
    let agent = context.stops.get(&entry.seq);
    let msgid = entry
        .line
        .id
        .as_deref()
        .filter(|_| thread || context.can_react);
    let (shown, hidden) = summaries.split_at(summaries.len().min(SHOWN_PILLS));
    let pills = shown.iter().enumerate().map(|(index, summary)| {
        let id = format!("irc-line:{}:reaction:{index}", entry.seq);
        pill(id, summary, agent, msgid, context)
    });
    let overflow = (!hidden.is_empty())
        .then(|| overflow((entry.seq, agent), hidden, msgid, &context.conversation));
    let add =
        msgid.map(|msgid| add_control(entry.seq, choices(summaries), msgid, &context.conversation));
    let (prefix, actions) = if thread {
        (
            "irc-thread-line",
            thread_actions(add, thread_stop(entry, context)),
        )
    } else {
        ("irc-line", add)
    };
    frame(entry.seq, prefix, pills.chain(overflow).chain(actions))
}

/// Keep the same reaction strip when the connection temporarily loses support.
pub(crate) fn thread_reply(entry: &Entry, context: &RowContext) -> Option<AnyElement> {
    let summaries = context
        .reactions
        .get(&entry.seq)
        .map_or(&[][..], Vec::as_slice);
    (entry.line.id.is_some() || !summaries.is_empty() || context.stops.contains_key(&entry.seq))
        .then(|| reaction_row(entry, context, summaries, true))
}

/// Keep Add reaction and Stop together when reaction pills wrap.
fn thread_actions(add: Option<AnyElement>, stop: Option<AnyElement>) -> Option<AnyElement> {
    (add.is_some() || stop.is_some()).then(|| {
        h_flex()
            .flex_none()
            .gap_1()
            .children(add)
            .children(stop)
            .into_any_element()
    })
}
