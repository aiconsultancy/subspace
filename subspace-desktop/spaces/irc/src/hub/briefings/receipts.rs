//! Local read and delivery receipts. Only opaque fingerprints enter preferences.
use super::{Action, Feed, Scope};
use gpui_kit::App;
use sha2::{Digest as _, Sha256};
use subspace_framework::dashboard::prefs;

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct Receipt {
    urgent: bool,
    read: bool,
}

fn alert(fleet: &str, action: &Action) -> String {
    fingerprint(&[fleet, &action.id])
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
        if let Ok(receipts) = serde_json::from_str(&data) {
            self.receipts = receipts;
        }
    }

    pub(crate) fn unread(&self, fleet: &str, a: &Action) -> bool {
        self.receipts
            .get(&alert(fleet, a))
            .is_none_or(|r| !r.read || (a.urgent && !r.urgent))
    }

    pub(crate) fn read(&mut self, fleet: &str, a: &Action) {
        self.receipts.insert(
            alert(fleet, a),
            Receipt {
                urgent: a.urgent,
                read: true,
            },
        );
    }

    fn active_alerts(&self) -> Vec<(String, bool)> {
        self.actions()
            .into_iter()
            .map(|(f, a)| (alert(f, a), a.urgent))
            .collect()
    }

    pub(crate) fn read_all(&mut self) {
        for (id, urgent) in self.active_alerts() {
            self.receipts.insert(id, Receipt { urgent, read: true });
        }
    }

    // Only a new request or a transition into urgency starts a generation.
    // A missing projection or reconnect carries no evidence of a transition.
    pub(super) fn record_delivery(&mut self) -> bool {
        let mut notify = false;
        for (id, urgent) in self.active_alerts() {
            let previous = self.receipts.get_mut(&id);
            if let Some(r) = previous
                && (r.urgent || !urgent)
            {
                r.urgent = urgent;
                continue;
            }
            self.receipts.insert(
                id,
                Receipt {
                    urgent,
                    read: false,
                },
            );
            notify = true;
        }
        notify
    }

    pub(crate) fn save_receipts(&self, cx: &mut App) {
        if let Some(scope) = &self.scope
            && let Ok(data) = serde_json::to_string(&self.receipts)
        {
            prefs::set(cx, &key(scope), data);
        }
    }
}
