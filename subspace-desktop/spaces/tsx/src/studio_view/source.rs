//! The source pane: the file list, then the open file in a code editor.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, ClickEvent, ClipboardItem, Context, Div, ElementId, InteractiveElement as _,
    IntoElement, ParentElement as _, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, div, px, relative,
};
use subspace_framework::dashboard::action::Intent;
use subspace_framework::dashboard::icon_button::IconButton;
use subspace_framework::dashboard::workspace;
use subspace_framework::dashboard::{Tokens, feedback, fields};
use subspace_framework::lucide::IconName;

use crate::TsxSpaces;
use crate::drafts::RelPath;
use crate::studio::{Owner, Source};

/// The width of the source pane's file list.
const FILE_LIST_WIDTH_PX: f32 = 200.;
/// Keep the active editor usable when several buffers need recovery.
const RECOVERY_MAX_SHARE: f32 = 0.5;

/// The source pane: the file list, then the open file in a code editor.
pub(crate) fn source_pane(
    this: &TsxSpaces,
    tokens: &Tokens,
    cx: &mut Context<TsxSpaces>,
) -> AnyElement {
    let content = match &this.source {
        None => feedback::empty(
            tokens,
            "tsx-source-empty",
            "No source open",
            "Select a package or draft.",
        )
        .into_any_element(),
        Some(source) => h_flex()
            .size_full()
            .child(file_list(source, tokens, cx))
            .child(editor_column(source, tokens, cx))
            .into_any_element(),
    };
    v_flex()
        .size_full()
        .when(
            this.saved.developer_mode && !this.recovery_source.is_empty(),
            |pane| {
                pane.child(
                    v_flex()
                        .id("tsx-retained-sources")
                        .test_support()
                        .w_full()
                        .min_h_0()
                        .max_h(relative(RECOVERY_MAX_SHARE))
                        .flex_shrink_0()
                        .overflow_y_scroll()
                        .children(
                            this.recovery_source
                                .iter()
                                .map(|source| retained_source(this, source, tokens, cx)),
                        ),
                )
            },
        )
        .child(div().flex_1().min_h_0().child(content))
        .into_any_element()
}

fn retained_source(
    this: &TsxSpaces,
    source: &Source,
    tokens: &Tokens,
    cx: &mut Context<TsxSpaces>,
) -> AnyElement {
    let Owner::Draft(owner) = &source.owner else {
        return div().into_any_element();
    };
    let id = format!("tsx-retained-{}", owner.install);
    let copy = copy_source(format!("{id}-copy"), "Copy retained edits", source, cx);
    let guidance = if this.drafts.iter().any(|draft| owner.matches(draft)) {
        "Select the original draft to resume, or copy before closing."
    } else {
        "Original install unavailable. Copy before closing."
    };
    div()
        .id(id)
        .w_full()
        .flex_shrink_0()
        .child(feedback::error_banner_with_actions(
            tokens,
            "tsx-retained-source",
            "Retained edits",
            format!(
                "{}: {}. {guidance}",
                owner.name,
                source
                    .open
                    .as_ref()
                    .map_or_else(|| "source".into(), ToString::to_string),
            ),
            vec![copy],
        ))
        .into_any_element()
}

/// The files of the draft or package, the open one selected.
fn file_list(source: &Source, tokens: &Tokens, cx: &mut Context<TsxSpaces>) -> impl IntoElement {
    let rows: Vec<AnyElement> = source
        .files
        .iter()
        .enumerate()
        .map(|(index, path)| {
            let selected = source.open.as_ref() == Some(path);
            file_row(index, path, selected, tokens, cx)
        })
        .collect();
    v_flex()
        .id("tsx-files")
        .test_support()
        .w(px(FILE_LIST_WIDTH_PX))
        .flex_shrink_0()
        .h_full()
        .overflow_y_scroll()
        .py_1()
        .border_r_1()
        .border_color(tokens.line)
        .children(rows)
}

/// The open file in a code editor, under the last error, if any.
fn editor_column(source: &Source, tokens: &Tokens, cx: &mut Context<TsxSpaces>) -> Div {
    let label = source
        .open
        .as_ref()
        .map_or_else(|| "Source".to_owned(), |path| format!("Source of {path}"));
    v_flex()
        .flex_1()
        .min_w_0()
        .h_full()
        .children(source.error.clone().map(|error| {
            feedback::error_banner_with_actions(
                tokens,
                "tsx-source-error",
                "Not done",
                error,
                source_actions(source, cx),
            )
        }))
        .child(
            div()
                .id("tsx-editor")
                .test_support()
                .flex_1()
                .min_h_0()
                .child(fields::code_editor(&source.editor, label).h_full()),
        )
}

fn source_actions(source: &Source, cx: &mut Context<TsxSpaces>) -> Vec<IconButton> {
    let mut actions = if source.conflicted {
        vec![feedback::recovery_action(
            "tsx-source-reload",
            Intent::Neutral,
            IconName::RefreshCw,
            "Reload from disk",
            cx.listener(|this, _, window, cx| this.confirm_reload_source(window, cx)),
        )]
    } else if source.missing && source.dirty {
        vec![feedback::recovery_action(
            "tsx-source-recreate",
            Intent::Neutral,
            IconName::FilePlus,
            "Recreate file",
            cx.listener(|this, _, window, cx| this.confirm_recreate_source(window, cx)),
        )]
    } else {
        Vec::new()
    };
    if source.dirty {
        actions.push(copy_source("tsx-source-copy", "Copy edits", source, cx));
    }
    actions
}

fn copy_source(
    id: impl Into<ElementId>,
    label: &'static str,
    source: &Source,
    cx: &mut Context<TsxSpaces>,
) -> IconButton {
    let editor = source.editor.clone();
    feedback::recovery_action(
        id,
        Intent::Neutral,
        IconName::Copy,
        label,
        cx.listener(move |_, _, _, cx| {
            let text = editor.read(cx).value().to_string();
            cx.write_to_clipboard(ClipboardItem::new_string(text));
        }),
    )
}

fn file_row(
    index: usize,
    path: &RelPath,
    selected: bool,
    tokens: &Tokens,
    cx: &mut Context<TsxSpaces>,
) -> AnyElement {
    let open = path.clone();
    div()
        .id(("tsx-file", index))
        .px(workspace::text_edge(tokens))
        .py_1()
        .text_size(tokens.secondary_size())
        .text_color(if selected {
            tokens.fg_strong
        } else {
            tokens.fg
        })
        .when(selected, |row| row.bg(tokens.select))
        .cursor_pointer()
        .hover(|row| row.bg(tokens.button_hover))
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.open_file(open.clone(), window, cx);
        }))
        .child(path.to_string())
        .test_support()
        .into_any_element()
}
