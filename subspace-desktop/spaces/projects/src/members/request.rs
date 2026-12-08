use gpui_kit::{AppContext as _, Context};
use subspace_api_client::{Client, Error, memberships::MembershipError, signed_in_generation};

use crate::Projects;

use super::{Change, Data, RosterData, Selection, Target, target::targets};

fn load(
    client: &Client,
    actor: &str,
    selection: &Selection,
    change: Option<Change>,
) -> Result<Data, String> {
    let me = client
        .membership_admin()
        .map_err(|error| error.to_string())?;
    if !me.is_some_and(|me| me.user_id == actor && selection.scope().allows(&me)) {
        return Err(Error::Forbidden.to_string());
    }
    match selection {
        Selection::Choose(scope) => targets(client, *scope)
            .map(Data::Targets)
            .map_err(|error| error.to_string()),
        Selection::Target(target) => update_roster(client, target, change).map(Data::Roster),
    }
}

fn update_roster(
    client: &Client,
    target: &Target,
    change: Option<Change>,
) -> Result<RosterData, String> {
    let changed = change.is_some();
    if let Some(change) = change {
        if target.remove_only && change.role.is_some() {
            return Err(Error::Forbidden.to_string());
        }
        client
            .change_membership(
                target.scope,
                (&target.id, &change.user),
                change.role,
                change.version,
            )
            .map_err(|error| error.to_string())?;
    }
    read_roster(client, target).map_err(|error| {
        if changed {
            format!("The membership change was saved. Reload the roster to continue. {error}")
        } else {
            error.to_string()
        }
    })
}

fn read_roster(client: &Client, target: &Target) -> Result<RosterData, MembershipError> {
    let roster = client.membership_roster(target.scope, &target.id)?;
    let mut people = client.membership_candidates()?;
    people.sort_by_cached_key(|person| (person.display_name.to_lowercase(), person.id.clone()));
    Ok(RosterData { roster, people })
}

pub(super) fn request(board: &mut Projects, change: Option<Change>, cx: &mut Context<Projects>) {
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
