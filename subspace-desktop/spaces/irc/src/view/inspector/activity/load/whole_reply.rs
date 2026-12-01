//! Reconcile a completed whole-item read with the current selection and budget.

use gpui_kit::Context;
use subspace_client_fleet::Error;
use subspace_client_fleet::activity::ItemRead;

use super::super::draw::Key;
use super::super::ledger::{arrival_room, swap_allowance};
use super::{
    Held, Origin, Parts, Reload, Selection, current, place, read_item, restamp, whole_read,
};
use crate::Irc;

/// Shows a read's answer, unless its item went or was read again
/// meanwhile, and keeps what is held within the budget.
pub(super) fn publish(
    board: &mut Irc,
    (key, read): (&(String, String), u64),
    result: Result<ItemRead, Error>,
    cx: &mut Context<Irc>,
) {
    if let Ok(ItemRead::Larger(first)) = &result
        && grew(board, (key, read), first.bytes)
    {
        read_item(board, key.clone(), (first.bytes, Origin::ReadAgain), cx);
        return;
    }
    if current(board, (key, read)).is_none() {
        return;
    }
    if matches!(result, Err(Error::TokenRefused | Error::Forbidden)) {
        super::super::close(board, cx);
        return;
    }
    if let Some(selection) = board.inspector_activity.as_mut() {
        let room = arrival_room(selection, key);
        receive(selection, key, (outcome(result), room));
        restamp(selection, key);
        place(selection, key);
    }
    cx.notify();
}

/// Puts the answer to the read under way of `key` in place: what it read,
/// or the error, beside what was shown when it replaces that. A read
/// replacing what is shown is swapped in only within the `room` it may
/// take letting go of nothing newer, beside whether it is the latest
/// request ([`swap_allowance`]); otherwise what is shown stays, and the
/// newer version waits to be asked for again, beside why
/// ([`Reload::Deferred`], SUB decision `a884e4c6`).
fn receive(
    selection: &mut Selection,
    key: &Key,
    (outcome, room): (Result<(Held, u64), Error>, (u64, bool)),
) {
    let Some(loaded) = selection.loaded.get_mut(key) else {
        return;
    };
    match (outcome, std::mem::replace(&mut loaded.reload, Reload::None)) {
        // What was shown stays, beside the error and a retry.
        (Err(error), Reload::Reading(_)) => loaded.reload = Reload::Failed(error),
        (Err(error), _) => (loaded.held, loaded.raw) = (Held::Failed(error), 0),
        (Ok(read), Reload::Reading(granted)) => match swap_allowance(granted, read.1, room) {
            Some(allowance) => {
                (loaded.held, loaded.raw) = read;
                loaded.allowance = allowance;
            }
            None => loaded.reload = Reload::Deferred,
        },
        (Ok(read), _) => (loaded.held, loaded.raw) = read,
    }
    loaded.incoming = 0;
}

/// What a read's answer holds, and the bytes of item JSON in it.
fn outcome(result: Result<ItemRead, Error>) -> Result<(Held, u64), Error> {
    match result? {
        ItemRead::Whole { entry, bytes } => Ok((Held::Whole(entry), bytes)),
        ItemRead::Larger(first) => {
            let bytes = first.data.len() as u64;
            let parts = Parts {
                page: first,
                newer: false,
                loading: None,
                failed: None,
            };
            Ok((Held::Parts(parts), bytes))
        }
        _ => Err(Error::InvalidResponse),
    }
}

/// The item read `read` of `key`, still wanted, came back larger than
/// the room made for it, was a person's request ([`Origin::Request`]),
/// and would be admitted whole at the size its page 0 claimed
/// ([`whole_read`]): with its drawn copy, and beside what it replaces
/// while it is read, within one ledger with every request made since. The
/// read again is no request, so it never lets go of a newer one, and
/// otherwise its page 0 is shown in parts (SUB decisions `084f5236` item
/// 4 and `a884e4c6`).
fn grew(board: &mut Irc, (key, read): (&(String, String), u64), bytes: u64) -> bool {
    let request =
        current(board, (key, read)).is_some_and(|loaded| loaded.origin == Origin::Request);
    request
        && board
            .inspector_activity
            .as_ref()
            .is_some_and(|selection| whole_read(selection, key, bytes).is_some())
}
