use gpui_kit::component::Disableable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{AnyElement, Context, IntoElement as _, Window};
mod loading;
mod options;

use loading::load;
use options::{available, display_selection, options};
use subspace_framework::dashboard::{
    action::{Intent, action_button, menu_button},
    fields,
    menu::{MenuContents, MenuEvent},
};
use subspace_framework::lucide::{IconName, SvgIcon};

use super::super::{EditTarget, IssueEditor};
use crate::Issues;
use subspace_issues_core::properties::Field;

pub(super) fn render(
    board: &Issues,
    editor: &IssueEditor,
    field: Field,
    locked: bool,
    cx: &mut Context<Issues>,
) -> AnyElement {
    fields::form_field(field.label(), control(board, editor, field, locked, cx)).into_any_element()
}

pub(super) fn control(
    board: &Issues,
    editor: &IssueEditor,
    field: Field,
    locked: bool,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let (id, label) = (field.id(), field.label());
    let icon = icon(field);
    let selected = editor.properties.selected(field);
    let value = display_selection(board, editor, field);
    if field == Field::Project
        && editor.editing_existing()
        && subspace_api_client::capabilities().issue_moves
    {
        return action_button(id, Intent::Neutral, Some(icon), value.clone())
            .accessibility_label(format!("Move {value} to another project"))
            .tooltip("Move to another project…")
            .disabled(locked)
            .on_click(cx.listener(|board, _, window, cx| board.move_from_issue_editor(window, cx)))
            .into_any_element();
    }
    let reason = disabled_reason(editor, field);
    let value = if field == Field::ReadyForAgents && reason.is_some() {
        field.empty_name().to_owned()
    } else {
        value
    };
    let button = menu_button(id, icon, value.clone(), !selected.is_empty())
        .accessibility_label(format!("{label}: {value}"))
        .loading(editor.saving_inline())
        .disabled(locked || reason.is_some())
        .when_some(reason, |button, reason| button.tooltip(reason))
        .on_click(cx.listener(move |board, _, window, cx| open(board, field, window, cx)));
    board
        .menu_anchors
        .trigger(id, button, cx)
        .into_any_element()
}

fn disabled_reason(editor: &IssueEditor, field: Field) -> Option<&'static str> {
    match field {
        Field::Project if editor.editing_existing() => {
            Some("This connection does not support moving issues.")
        }
        Field::ReadyForAgents => editor.properties.ready_for_agents_reason(),
        Field::State
            if editor.properties.tracker() && !editor.properties.can_move_tracker_children() =>
        {
            Some("Tracker state is derived from its children.")
        }
        Field::Cycle if editor.properties.tracker() => {
            Some("Trackers cannot join a cycle directly.")
        }
        Field::Estimate if editor.properties.tracker() => {
            Some("Trackers derive progress from children and accept no direct estimate.")
        }
        _ => None,
    }
}

pub(crate) fn open(
    board: &mut Issues,
    field: Field,
    window: &mut Window,
    cx: &mut Context<Issues>,
) {
    let Some(editor) = &board.editor else {
        return;
    };
    if editor.frozen() || disabled_reason(editor, field).is_some() {
        return;
    }
    let (id, label) = (field.id(), field.label());
    let autosave = editor.inline.is_some_and(EditTarget::saves_on_pick);
    let kept = field == Field::Labels && !autosave;
    let choices = options(board, editor, field);
    let contents =
        MenuContents::new(label, format!("Find {}", label.to_lowercase()), choices).keep_open(kept);
    let anchor = board.menu_anchors.anchor(id, cx);
    let Some(menu) = board.menu_anchors.open(anchor, contents, window, cx) else {
        return;
    };
    let key = editor.key.value();
    cx.subscribe_in(
        &menu,
        window,
        move |board, menu, event: &MenuEvent, window, cx| {
            if board.menu.as_ref() != Some(menu)
                || board
                    .editor
                    .as_ref()
                    .is_none_or(|editor| editor.key.value() != key)
            {
                return;
            }
            match event {
                MenuEvent::Pick(value) if pick(board, field, value, cx) => {
                    if autosave {
                        board.finish_inline_pick(window, cx);
                    } else if kept && let Some(editor) = &board.editor {
                        let options = options(board, editor, field);
                        menu.update(cx, |menu, cx| menu.set_options(options, cx));
                    } else {
                        board.menu = None;
                    }
                }
                MenuEvent::Close => board.dismiss_issue_picker(window, cx),
                _ => {}
            }
        },
    )
    .detach();
    board.menu = Some(menu.clone());
    load(board, editor, menu, field, cx);
    cx.notify();
}

fn pick(board: &mut Issues, field: Field, value: &str, cx: &mut Context<Issues>) -> bool {
    let Some(editor) = board.editor.as_ref() else {
        return false;
    };
    let choice = if value.is_empty() && field.can_clear() {
        None
    } else {
        let Some(choice) = available(board, editor, field)
            .into_iter()
            .chain(editor.properties.selected(field).iter().cloned())
            .find(|choice| choice.id() == value)
        else {
            return false;
        };
        Some(choice)
    };
    if let Some(editor) = &mut board.editor {
        editor.properties.pick(field, choice);
    }
    board.editor_changed(cx);
    true
}

/// The field's glyph, drawn beside its name. Matched exhaustively so a new
/// field in the shared model fails to compile here.
// qual:allow(dry, boilerplate) reason: "Exhaustive so a new shared field fails to compile here; a table would silently drift."
fn icon(field: Field) -> SvgIcon {
    match field {
        Field::Project => IconName::Folder,
        Field::State => IconName::CircleDot,
        Field::Priority => IconName::SignalHigh,
        Field::Assignee => IconName::UserRound,
        Field::Labels => IconName::Tags,
        Field::Estimate => IconName::Gauge,
        Field::Type => IconName::Layers,
        Field::Milestone => IconName::Flag,
        Field::Cycle => IconName::Calendar,
        Field::Owner => IconName::Shield,
        Field::ReadyForAgents => IconName::Flag,
    }
}
