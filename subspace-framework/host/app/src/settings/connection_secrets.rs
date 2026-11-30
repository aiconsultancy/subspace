//! Space-named secret drafts. Only presence, never saved values, enters the UI.

use std::collections::BTreeMap;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{App, AppContext as _, Context, Entity, Subscription, Window};
use serde_json::{Map, Value};
use subspace_core::settings::{SettingsFile, TokenEdit};
use subspace_dashboard::settings::{ConnectionField, SecretField};

use super::{Settings, form::token_edit};
use crate::BoardRegistration;

pub(super) struct Draft {
    pub id: &'static str,
    pub spec: SecretField,
    pub input: Entity<InputState>,
    pub clear: bool,
    pub saved: bool,
    _subscription: Subscription,
}

pub(super) fn load(
    boards: &[BoardRegistration],
    file: &mut SettingsFile,
    window: &mut Window,
    cx: &mut Context<Settings>,
) -> (Vec<Draft>, Vec<String>) {
    let mut drafts = Vec::new();
    let mut errors = Vec::new();
    for board in boards {
        let connection = board.connection_settings();
        let keys = connection.secret_keys();
        if keys.is_empty() {
            continue;
        }
        if let Err(error) = file.open_board_settings(board.id, &keys) {
            errors.push(error.to_string());
            continue;
        }
        for field in connection.fields() {
            if let ConnectionField::Secret(spec) = field {
                drafts.push(draft(board.id, *spec, file, window, cx));
            }
        }
    }
    (drafts, errors)
}

fn draft(
    id: &'static str,
    spec: SecretField,
    file: &SettingsFile,
    window: &mut Window,
    cx: &mut Context<Settings>,
) -> Draft {
    let input = cx.new(|cx| InputState::new(window, cx).masked(true));
    let subscription = cx.subscribe(&input, |_, _, _: &InputEvent, cx| cx.notify());
    Draft {
        id,
        spec,
        input,
        clear: false,
        saved: file.board_settings_secret_present(id, spec.key),
        _subscription: subscription,
    }
}

/// Add only newly entered or explicitly cleared secrets to the Save changes.
/// The Space editor cannot write a key reserved for a shell-owned secret.
pub(super) fn edits(
    drafts: &[Draft],
    changes: &mut BTreeMap<String, Map<String, Value>>,
    cx: &App,
) {
    for draft in drafts {
        if let Some(values) = changes.get_mut(draft.id) {
            values.remove(draft.spec.key);
        }
        let change = match token_edit(&draft.input.read(cx).value(), draft.clear) {
            TokenEdit::Keep => continue,
            TokenEdit::Clear => Value::Null,
            TokenEdit::Replace(secret) => Value::String(secret.expose().to_owned()),
        };
        changes
            .entry(draft.id.to_owned())
            .or_default()
            .insert(draft.spec.key.into(), change);
    }
}

pub(super) fn snapshots(
    drafts: &[Draft],
    cx: &App,
) -> BTreeMap<(&'static str, &'static str), (String, bool)> {
    drafts
        .iter()
        .map(|draft| {
            (
                (draft.id, draft.spec.key),
                (draft.input.read(cx).value().to_string(), draft.clear),
            )
        })
        .collect()
}

pub(super) fn changed(drafts: &[Draft], cx: &App) -> bool {
    drafts.iter().any(|draft| {
        !matches!(
            token_edit(&draft.input.read(cx).value(), draft.clear),
            TokenEdit::Keep
        )
    })
}

pub(super) fn reconcile(
    drafts: &mut Vec<Draft>,
    boards: &[BoardRegistration],
    file: &mut SettingsFile,
    window: &mut Window,
    cx: &mut Context<Settings>,
) -> Vec<String> {
    drafts.retain(|draft| boards.iter().any(|board| board.id == draft.id));
    let missing: Vec<_> = boards
        .iter()
        .filter(|board| !drafts.iter().any(|draft| draft.id == board.id))
        .cloned()
        .collect();
    let (new, errors) = load(&missing, file, window, cx);
    drafts.extend(new);
    errors
}

pub(super) fn accept(
    drafts: &mut [Draft],
    file: &SettingsFile,
    window: &mut Window,
    cx: &mut Context<Settings>,
) {
    for draft in drafts {
        draft.clear = false;
        draft.saved = file.board_settings_secret_present(draft.id, draft.spec.key);
        draft
            .input
            .update(cx, |input, cx| input.set_value("", window, cx));
    }
}

impl Settings {
    pub(super) fn toggle_connection_secret(
        &mut self,
        id: &str,
        key: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(draft) = self
            .connection_secrets
            .iter_mut()
            .find(|draft| draft.id == id && draft.spec.key == key)
        {
            draft.clear = !draft.clear;
            draft
                .input
                .update(cx, |input, cx| input.set_value("", window, cx));
        }
        self.secret_hint = None;
        cx.notify();
    }
}
