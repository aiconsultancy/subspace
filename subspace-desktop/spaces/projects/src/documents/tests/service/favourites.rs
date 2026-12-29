//! The person's favourite documents.

use serde_json::Value;

use super::{DOCUMENT, Reply, Stored, page};

impl Stored {
    pub(super) fn answer_favourites(
        &mut self,
        method: &str,
        document: &str,
        query: &str,
        body: &Value,
    ) -> Reply {
        if method == "GET" {
            let rows = self.favourites.iter().filter_map(|id| self.any_row(id));
            return page(&rows.collect::<Vec<_>>(), query);
        }
        if let Some(refusal) = self.refusal.take() {
            return refusal;
        }
        let id = document.trim_start_matches('/').to_owned();
        let at = self.favourites.iter().position(|row| *row == id);
        let beside = |key: &str| {
            let beside = body["position"][key].as_str()?;
            Some(beside.to_owned())
        };
        let (before, after) = (beside("before"), beside("after"));
        if (method == "DELETE" || before.is_some() || after.is_some())
            && let Some(at) = at
        {
            self.favourites.remove(at);
        }
        let place = |id: &str| self.favourites.iter().position(|row| row == id);
        let before = before.map(|id| place(&id).unwrap());
        let place = before.or(after.map(|id| place(&id).unwrap() + 1));
        if method == "PUT" && !self.favourites.contains(&id) {
            let end = self.favourites.len();
            self.favourites.insert(place.unwrap_or(end), id);
        }
        if std::mem::take(&mut self.loses_reply) {
            return (0, Value::Null);
        }
        (204, Value::Null)
    }

    /// `None` for one that the person can no longer read.
    fn any_row(&self, id: &str) -> Option<Value> {
        if id == DOCUMENT {
            return (!self.gone).then(|| self.row());
        }
        self.page(id).map(|page| page.row(self))
    }
}
