//! Direct access to the selected initiative or project, using the API roster version.

mod request;
mod target;
use request::load;
mod view;
use target::{Target, selected_target};
pub(super) use view::{commands, render, units};

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{AppContext as _, Context, Entity, FocusHandle, Subscription, Task, Window};
use subspace_api_client::memberships::{Candidate, Role, Roster, Scope};
use subspace_api_client::{Client, signed_in_generation};

use crate::Projects;

#[derive(Clone, PartialEq, Eq)]
enum Selection {
    Choose(Scope),
    Target(Target),
}

pub(super) struct Dialog {
    selection: Selection,
    data: Option<Data>,
    error: Option<String>,
    filter: Entity<InputState>,
    former_focus: Option<FocusHandle>,
    pending: Option<Task<()>>,
    saving: bool,
    _filter_changes: Subscription,
}

enum Data {
    Targets(Vec<Target>),
    Roster(RosterData),
}

struct RosterData {
    roster: Roster,
    people: Vec<Candidate>,
}

fn allowed(board: &Projects, scope: Scope) -> bool {
    board.account == signed_in_generation()
        && board
            .membership_admin
            .as_ref()
            .is_some_and(|me| scope.allows(me))
}

pub(super) fn read_admin(board: &Projects, cx: &mut Context<Projects>) {
    let account = board.account;
    let request = cx.background_spawn(async { Client::new()?.membership_admin() });
    cx.spawn(async move |board, cx| {
        let response = request.await;
        _ = board.update(cx, |board, cx| {
            if board.account == account && signed_in_generation() == account {
                board.membership_admin = response.ok().flatten();
                cx.notify();
            }
        });
    })
    .detach();
}

fn open(board: &mut Projects, scope: Scope, window: &mut Window, cx: &mut Context<Projects>) {
    if board.editing_held() || !allowed(board, scope) {
        return;
    }
    let selection =
        selected_target(board, scope, cx).map_or(Selection::Choose(scope), Selection::Target);
    let previous = window.focused(cx);
    let filter = cx.new(|cx| InputState::new(window, cx).placeholder("Search"));
    let changes = cx.subscribe(&filter, |_, _, event: &InputEvent, cx| {
        if matches!(event, InputEvent::Change) {
            cx.notify();
        }
    });
    filter.update(cx, |field, cx| field.focus(window, cx));
    board.member_editor = Some(Dialog {
        selection,
        data: None,
        error: None,
        filter,
        former_focus: previous,
        pending: None,
        saving: false,
        _filter_changes: changes,
    });
    request(board, None, cx);
}

fn select(
    board: &mut Projects,
    selection: Selection,
    window: &mut Window,
    cx: &mut Context<Projects>,
) {
    let Some(dialog) = board
        .member_editor
        .as_mut()
        .filter(|dialog| dialog.pending.is_none())
    else {
        return;
    };
    dialog.selection = selection;
    dialog.data = None;
    dialog.filter.update(cx, |input, cx| {
        input.set_value("", window, cx);
        input.focus(window, cx);
    });
    request(board, None, cx);
}

pub(super) fn close(board: &mut Projects, window: &mut Window, cx: &mut Context<Projects>) {
    if board
        .member_editor
        .as_ref()
        .is_some_and(|dialog| dialog.saving)
    {
        return;
    }
    if let Some(dialog) = board.member_editor.take() {
        if let Some(focus) = dialog.former_focus {
            focus.focus(window, cx);
        }
        board.reconcile_selection(cx);
        cx.notify();
    }
}

struct Change {
    user: String,
    role: Option<Role>,
    version: u64,
}

fn request(board: &mut Projects, change: Option<Change>, cx: &mut Context<Projects>) {
    let account = board.account;
    let Some(dialog) = board
        .member_editor
        .as_mut()
        .filter(|dialog| dialog.pending.is_none())
    else {
        return;
    };
    if signed_in_generation() != account {
        return;
    }
    let Some(admin) = board.membership_admin.as_ref() else {
        return;
    };
    let actor = admin.user_id.clone();
    let client = Client::new();
    if signed_in_generation() != account {
        return;
    }
    let selection = dialog.selection.clone();
    let active_selection = selection.clone();
    dialog.error = None;
    dialog.saving = change.is_some();
    let read = cx.background_spawn(async move {
        let client = client.map_err(|error| error.to_string())?;
        load(&client, &actor, &selection, change)
    });
    dialog.pending = Some(cx.spawn(async move |board, cx| {
        let result = read.await;
        _ = board.update(cx, |board, cx| {
            if board.account == account && signed_in_generation() == account {
                finish(board, &active_selection, result, cx);
            }
        });
    }));
    cx.notify();
}

fn finish(
    board: &mut Projects,
    selection: &Selection,
    result: Result<Data, String>,
    cx: &mut Context<Projects>,
) {
    let Some(dialog) = board
        .member_editor
        .as_mut()
        .filter(|dialog| &dialog.selection == selection)
    else {
        return;
    };
    dialog.pending = None;
    dialog.saving = false;
    match result {
        Ok(data) => dialog.data = Some(data),
        Err(error) => {
            dialog.error = Some(error);
            dialog.data = None;
        }
    }
    cx.notify();
}
