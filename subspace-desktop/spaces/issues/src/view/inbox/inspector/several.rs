//! Several notifications: how many, how many are unread, who sent them and
//! which they are, with Mark read, Mark unread and Clear selection.

use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, App, Context, IntoElement as _, ParentElement as _, SharedString, Styled as _, div,
};
use subspace_api_client::model::Notification;
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::workspace::{self, Inspector};

use super::muted;
use crate::Issues;
use crate::inbox;

/// How many selected items the inspector names before "and N more".
const ITEMS_SHOWN: usize = 12;
/// How many senders the inspector names before an ellipsis.
const SENDERS_SHOWN: usize = 4;

pub(super) fn several(issues: &Issues, ids: &[String], cx: &mut Context<Issues>) -> Inspector {
    let tokens = Tokens::current(cx);
    let items: Vec<&Notification> = ids
        .iter()
        .filter_map(|id| issues.inbox.notification(id))
        .collect();
    let unread = items.iter().filter(|item| !item.is_read).count();
    let selection = workspace::section("Selection", cx)
        .child(workspace::fact(
            "Notifications",
            items.len().to_string(),
            cx,
        ))
        .child(workspace::fact("Unread", unread.to_string(), cx))
        .child(workspace::fact("From", senders(issues, &items), cx));
    Inspector::new(
        "issues-inbox-inspector",
        format!("{} selected", items.len()),
    )
    .child(selection)
    .child(item_list(issues, &items, &tokens, cx))
    .footer(super::footer::for_several(ids, unread, items.len(), cx))
}

/// The senders' names, the first few of them.
fn senders(issues: &Issues, items: &[&Notification]) -> String {
    let mut names: Vec<SharedString> = Vec::new();
    for item in items {
        let name = inbox::sender_name(item, &issues.inbox.actors);
        if !names.contains(&name) {
            names.push(name);
        }
    }
    let more = if names.len() > SENDERS_SHOWN {
        "…"
    } else {
        ""
    };
    let shown: Vec<_> = names
        .iter()
        .take(SENDERS_SHOWN)
        .map(SharedString::as_ref)
        .collect();
    format!("{}{more}", shown.join(", "))
}

fn item_list(issues: &Issues, items: &[&Notification], tokens: &Tokens, cx: &App) -> AnyElement {
    let mono = gpui_kit::component::ActiveTheme::theme(cx)
        .mono_font_family
        .clone();
    let lines = items.iter().take(ITEMS_SHOWN).map(|item| {
        h_flex()
            .gap_2()
            .min_w_0()
            .text_size(tokens.secondary_size())
            .child(
                muted(issues.inbox.records.reference(item).to_owned(), tokens)
                    .font_family(mono.clone()),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(if item.is_read {
                        tokens.fg
                    } else {
                        tokens.fg_strong
                    })
                    .child(item.title.clone()),
            )
    });
    let rest = items.len().saturating_sub(ITEMS_SHOWN);
    workspace::section("Items", cx)
        .children(lines)
        .children((rest > 0).then(|| muted(format!("and {rest} more"), tokens)))
        .into_any_element()
}
