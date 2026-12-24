//! Local read and delivery receipts. Only opaque fingerprints enter preferences.
use super::{Action, Feed, Scope};
use gpui_kit::App;
use sha2::{Digest as _, Sha256};
use subspace_framework::dashboard::prefs;

pub(super) type Alert = String;

pub(super) fn alert(fleet: &str, item: &Action) -> Alert {
    fingerprint(&[
        fleet,
        &item.id,
        if item.urgent { "urgent" } else { "normal" },
    ])
}

fn fingerprint(fields: &[&str]) -> String {
    let mut hash = Sha256::new();
    for field in fields {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    hex::encode(hash.finalize())
}

fn key(scope: &Scope) -> String {
    let reader = fingerprint(&[&format!("{:?}", scope.account), &scope.actor]);
    format!("irc.alerts.v1.{reader}")
}

impl Feed {
    pub(super) fn restore_receipts(&mut self, cx: &App) {
        let Some(scope) = &self.scope else { return };
        let Some(data) = prefs::get(cx, &key(scope)) else {
            return;
        };
        if let Ok((seen, announced)) = serde_json::from_str(&data) {
            self.seen = seen;
            self.announced = announced;
        }
    }

    pub(crate) fn save_receipts(&self, cx: &mut App) {
        if let Some(scope) = &self.scope
            && let Ok(data) = serde_json::to_string(&(&self.seen, &self.announced))
        {
            prefs::set(cx, &key(scope), data);
        }
    }
}
