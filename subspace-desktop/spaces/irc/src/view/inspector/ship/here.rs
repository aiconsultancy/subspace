//! The people currently in the ship’s IRC channel.

use gpui_kit::component::h_flex;
use gpui_kit::{AnyElement, App, IntoElement as _, ParentElement as _, Styled as _};
use subspace_framework::dashboard::{Tokens, avatar, truncated, workspace};

use crate::Irc;

const HERE_NAMED: usize = 4;
const HERE_AVATARS: usize = 2;

/// Who is in the channel in front, by nick, in the member list's order.
pub(super) fn nicks(board: &Irc, hub: &crate::hub::Hub) -> Vec<String> {
    board
        .dock
        .focused
        .as_ref()
        .and_then(|buffer| hub.state.buffer(buffer))
        .map(|held| {
            held.members
                .iter()
                .map(|member| member.nick.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// **Here now**: who is in the channel, named up to [`HERE_NAMED`].
pub(super) fn section(here: &[String], cx: &App) -> Option<AnyElement> {
    if here.is_empty() {
        return None;
    }
    let tokens = Tokens::current(cx);
    let faces = h_flex().flex_shrink_0().gap_1().children(
        here.iter()
            .take(HERE_AVATARS)
            .map(|nick| avatar::member(nick.clone(), &tokens)),
    );
    Some(
        workspace::section(format!("Here now · {}", here.len()), cx)
            .child(
                h_flex()
                    .w_full()
                    .min_w_0()
                    .gap_2()
                    .items_center()
                    .child(faces)
                    .child(
                        truncated::text("irc-inspector-here", here_line(here))
                            .flex_1()
                            .text_size(tokens.secondary_size())
                            .text_color(tokens.muted),
                    ),
            )
            .into_any_element(),
    )
}

/// `aurora-lark, mira, tavi and 2 others`.
fn here_line(here: &[String]) -> String {
    let named = here
        .iter()
        .take(HERE_NAMED)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    match here.len().saturating_sub(HERE_NAMED) {
        0 => named,
        1 => format!("{named} and 1 other"),
        rest => format!("{named} and {rest} others"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn here_now_names_four_then_counts_the_rest() {
        let names = |count: usize| (0..count).map(|n| format!("p{n}")).collect::<Vec<_>>();
        assert_eq!(here_line(&names(2)), "p0, p1");
        assert_eq!(here_line(&names(5)), "p0, p1, p2, p3 and 1 other");
        assert_eq!(here_line(&names(7)), "p0, p1, p2, p3 and 3 others");
    }
}
