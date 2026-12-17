//! Draft destinations and short, local menu labels.
use crate::{Irc, rows};
use gpui_kit::{App, Entity};
use subspace_client_irc::{BufferKey, Target};
use subspace_framework::dashboard::menu::MenuOption;
use subspace_framework::dashboard::{ChatInput, Glyph, Tone};

const PREVIEW_LENGTH: usize = 42;

pub(super) struct Editor<'a> {
    pub(super) buffer: &'a BufferKey,
    pub(super) root: Option<&'a str>,
    pub(super) input: &'a Entity<ChatInput>,
    files: usize,
}

pub(super) fn editors<'a>(board: &'a Irc, cx: &'a App) -> impl Iterator<Item = Editor<'a>> {
    board
        .dock
        .open
        .iter()
        .filter_map(move |(buffer, hosted)| {
            let view = hosted.entity.read(cx);
            if matches!(buffer.target, Target::Server) || view.hub.read(cx).state.is_retired(buffer)
            {
                return None;
            }
            let message = (view.draft.has_text || !view.tray.is_empty()).then_some(Editor {
                buffer,
                root: None,
                input: &view.draft.entity,
                files: view.tray.items.len(),
            });
            let replies = view.reply_drafts.pending(cx).map(reply);
            Some(message.into_iter().chain(replies))
        })
        .flatten()
}

fn reply(draft: &crate::compose::reply::ReplyDraft) -> Editor<'_> {
    Editor {
        buffer: &draft.buffer,
        root: Some(draft.root()),
        input: &draft.input,
        files: draft.tray.items.len(),
    }
}

pub(super) fn items(board: &Irc, cx: &App) -> Vec<MenuOption> {
    let mut drafts: Vec<_> = editors(board, cx).collect();
    drafts.sort_by_cached_key(|draft| rows::row_key(draft.buffer));
    drafts
        .into_iter()
        .map(|draft| item(board, draft, cx))
        .collect()
}

fn item(board: &Irc, draft: Editor<'_>, cx: &App) -> MenuOption {
    let destination = rows::title(draft.buffer);
    let text = draft.input.read(cx).text(cx);
    let summary = preview(&text, draft.files);
    let label = if draft.root.is_some() {
        format!("Reply · {summary}")
    } else {
        summary
    };
    let mut option = MenuOption::new(draft.input.entity_id().as_u64().to_string(), label);
    option.section = Some(if board.networks.len() > 1 {
        format!(
            "{destination} · {}",
            board.network_name(&draft.buffer.network)
        )
        .into()
    } else {
        destination.to_owned().into()
    });
    if draft.root.is_some() {
        option = option.icon(Glyph::new("↳", Tone::Muted));
    }
    option
}

/// Keep long channel names out of the preview line but still searchable.
pub(super) fn matching(options: &[MenuOption], query: &str) -> Vec<MenuOption> {
    let query = query.trim().to_lowercase();
    options
        .iter()
        .filter(|option| {
            option.label.to_lowercase().contains(&query)
                || option
                    .section
                    .as_ref()
                    .is_some_and(|heading| heading.to_lowercase().contains(&query))
        })
        .cloned()
        .collect()
}

/// Hide slash commands and keep even large multi-line pastes to one short line.
fn preview(text: &str, files: usize) -> String {
    match text.trim() {
        "" => match files {
            0 => "Blank reply".into(),
            1 => "1 attachment".into(),
            _ => format!("{files} attachments"),
        },
        command if command.starts_with('/') => "Command".into(),
        message => {
            let prefix: String = message.chars().take(PREVIEW_LENGTH).collect();
            let dots = if prefix.len() < message.len() {
                "…"
            } else {
                ""
            };
            format!("{}{dots}", prefix.replace(char::is_control, " "))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{MenuOption, PREVIEW_LENGTH, matching, preview};

    #[test]
    fn filter_matches_either_a_channel_heading_or_its_preview() {
        let mut option = MenuOption::new("10", "Reply · Send update");
        option.section = Some("#Long-Channel-Name".into());
        let options = [option];
        assert_eq!(matching(&options, "long-channel"), options);
        assert_eq!(matching(&options, "UPDATE"), options);
        assert!(matching(&options, "other").is_empty());
    }

    #[test]
    fn previews_fit_one_line_and_keep_commands_private() {
        assert_eq!(preview("  /msg NickServ test", 0), "Command");
        assert_eq!(preview("first\nsecond", 0), "first second");
        assert_eq!(preview("", 1), "1 attachment");
        assert_eq!(preview("", 2), "2 attachments");
        let text = "é".repeat(PREVIEW_LENGTH);
        assert_eq!(preview(&format!("{text}x"), 0), format!("{text}…"));
    }
}
