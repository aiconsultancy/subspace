mod roster;

use gpui_kit::component::{Disableable as _, input::Input, menu::PopupMenuItem, v_flex};
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, div, px,
};
use subspace_api_client::memberships::Scope;
use subspace_framework::{
    dashboard::{
        PaletteCommand, Tokens,
        action::{Intent, action_button, dialog_button},
        dialog::{self, DialogWidth},
        feedback,
        overflow_toolbar::{OverflowUnit, PopupEntry},
    },
    lucide::IconName,
};

use super::{
    Change, Data, Dialog, RosterData, Selection, Target, allowed, close, open, request, select,
};
use crate::Projects;

const MAX_ROWS: usize = 100;
const LIST_HEIGHT: f32 = 400.;

fn actions(board: &Projects) -> impl Iterator<Item = (Scope, &'static str, &'static str)> {
    [
        (
            Scope::Initiative,
            "projects-initiative-members",
            "Initiative members",
        ),
        (
            Scope::Project,
            "projects-project-members",
            "Project members",
        ),
    ]
    .into_iter()
    .filter(move |(scope, _, _)| allowed(board, *scope))
}

pub(crate) fn units(board: &Projects, cx: &Context<Projects>) -> Vec<OverflowUnit> {
    let owner = cx.entity().downgrade();
    let disabled = board.editing_held();
    actions(board)
        .map(|(scope, id, label)| {
            let inline = owner.clone();
            let menu = owner.clone();
            let entry = PopupEntry::new(move || {
                let menu = menu.clone();
                PopupMenuItem::new(label)
                    .icon(IconName::Users)
                    .disabled(disabled)
                    .on_click(move |_, window, cx| {
                        _ = menu.update(cx, |board, cx| open(board, scope, window, cx));
                    })
            });
            OverflowUnit::inline(
                id,
                OverflowUnit::UNMEASURED_WIDTH,
                move |_, _| {
                    let inline = inline.clone();
                    action_button(id, Intent::Neutral, Some(IconName::Users), label)
                        .disabled(disabled)
                        .on_click(move |_, window, cx| {
                            _ = inline.update(cx, |board, cx| open(board, scope, window, cx));
                        })
                },
                vec![entry],
            )
        })
        .collect()
}

pub(crate) fn commands(board: &Projects, cx: &Context<Projects>) -> Vec<PaletteCommand> {
    let owner = cx.entity().downgrade();
    actions(board)
        .map(|(scope, _, label)| {
            let owner = owner.clone();
            PaletteCommand::callback(label, move |window, cx| {
                _ = owner.update(cx, |board, cx| open(board, scope, window, cx));
            })
        })
        .collect()
}

pub(crate) fn render(
    board: &Projects,
    tokens: &Tokens,
    cx: &mut Context<Projects>,
) -> Option<AnyElement> {
    let editor = board.member_editor.as_ref()?;
    let frame = dialog::frame(tokens, DialogWidth::D780, title(&editor.selection))
        .child(Input::new(&editor.filter))
        .child(content(editor, tokens, cx))
        .child(
            dialog::footer().children(change_target(editor, cx)).child(
                dialog_button("members-close", Intent::Neutral, Some(IconName::X), "Close")
                    .disabled(editor.pending.is_some())
                    .on_click(cx.listener(|board, _, window, cx| close(board, window, cx))),
            ),
        );
    Some(dialog::backdrop(tokens, frame))
}

fn noun(scope: Scope) -> &'static str {
    match scope {
        Scope::Initiative => "initiative",
        Scope::Project => "project",
    }
}

fn title(selection: &Selection) -> String {
    match selection {
        Selection::Choose(scope) => format!("Choose a {}", noun(*scope)),
        Selection::Target(target) => {
            let label = match target.scope {
                Scope::Initiative => "Initiative members",
                Scope::Project => "Project members",
            };
            format!("{label} · {}", target.name)
        }
    }
}

fn change_target(editor: &Dialog, cx: &Context<Projects>) -> Option<impl IntoElement> {
    let Selection::Target(target) = &editor.selection else {
        return None;
    };
    let scope = target.scope;
    Some(
        dialog_button(
            "members-change-target",
            Intent::Neutral,
            Some(IconName::List),
            format!("Change {}", noun(scope)),
        )
        .disabled(editor.pending.is_some())
        .on_click(cx.listener(move |board, _, window, cx| {
            select(board, Selection::Choose(scope), window, cx)
        })),
    )
}

fn content(editor: &Dialog, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    if editor.pending.is_some() {
        return feedback::loading_line(tokens, "members-loading", "Loading…").into_any_element();
    }
    if let Some(error) = &editor.error {
        return v_flex()
            .gap_2()
            .child(div().text_color(tokens.muted).child(error.clone()))
            .child(
                action_button(
                    "members-reload",
                    Intent::Neutral,
                    Some(IconName::RotateCw),
                    "Reload",
                )
                .on_click(cx.listener(|board, _, _, cx| request(board, None, cx))),
            )
            .into_any_element();
    }
    let Some(data) = editor.data.as_ref() else {
        return div().into_any_element();
    };
    let query = editor.filter.read(cx).value().trim().to_lowercase();
    match (data, &editor.selection) {
        (Data::Targets(targets), _) => target_list(targets, &query, cx),
        (Data::Roster(data), Selection::Target(target)) => {
            roster::render(data, target, &query, tokens, cx)
        }
        _ => div().into_any_element(),
    }
}

fn target_list(targets: &[Target], query: &str, cx: &Context<Projects>) -> AnyElement {
    let mut list = scroll_list("members-targets");
    let mut visible = 0;
    for item in targets
        .iter()
        .filter(|item| item.name.to_lowercase().contains(query))
        .take(MAX_ROWS)
    {
        visible += 1;
        let target = item.clone();
        list = list.child(
            action_button(
                format!("members-target-{}", item.id),
                Intent::Neutral,
                Some(IconName::ArrowRight),
                item.name.clone(),
            )
            .on_click(cx.listener(move |board, _, window, cx| {
                select(board, Selection::Target(target.clone()), window, cx);
            })),
        );
    }
    if visible == 0 {
        list = list.child("No matches.");
    }
    list.into_any_element()
}

fn scroll_list(id: &'static str) -> gpui_kit::Stateful<gpui_kit::Div> {
    v_flex().id(id).max_h(px(LIST_HEIGHT)).overflow_y_scroll()
}
