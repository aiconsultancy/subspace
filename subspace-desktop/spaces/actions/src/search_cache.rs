//! Cached Actions records follow the verified GitHub account and repositories
//! selected by the running Space. Job logs stay in the live detail view.

use gpui_kit::Context;

use subspace_framework::client_github::Client;
use subspace_framework::dashboard::full_text::{
    Document, Filters, Hit, Lease, ReadPermit, RecordQuery, Scope, Service,
};
use subspace_framework::dashboard::search_adapter::{bounded_text, scope};

use crate::Actions;
use crate::load::RepoResult;
use crate::model::{Record, View};

mod access;
pub(crate) use access::{register, reset, start, stop, turn};

const BOARD: &str = "actions";
const PAGE_SIZE: usize = 100;
const BATCH_SIZE: usize = 8;
const TITLE_SIZE: usize = 1024;
const BODY_SIZE: usize = 8192;
const PAYLOAD_SIZE: usize = 32_000;

pub(crate) struct Store {
    service: Service,
    scope: Scope,
    lease: Lease,
    key: String,
    turn: u64,
}

impl Store {
    pub(crate) fn bind(
        service: Option<Service>,
        client: &Client,
        login: &str,
        turn: u64,
    ) -> Option<Self> {
        let service = service?;
        if !service.policy(BOARD).ok()?.enabled {
            return None;
        }
        let ticket = service.begin_activation(BOARD).ok()?;
        let verified = client.bind_read(login).ok()?;
        let scope = scope(
            service.app_id(),
            BOARD,
            verified.endpoint(),
            verified.account_id(),
        )
        .ok()?;
        let key = serde_json::to_string(&(&scope.endpoint, &scope.account)).ok()?;
        let activation = service.prepare_activation_ticket(&ticket, &scope).ok()?;
        service.activate_prepared(&activation).ok()?;
        let lease = service.lease(&scope).ok()?;
        access::confirm(turn, login, &key)?;
        Some(Self {
            service,
            scope,
            lease,
            key,
            turn,
        })
    }

    // Read all cached pages for the repository before the network refresh.
    pub(crate) fn read(&self, repo: &str) -> Option<RepoResult> {
        if !self.active() {
            return None;
        }
        let mut held = Rows::default();
        let mut query = RecordQuery {
            filters: Filters {
                parent_id: Some(repo.into()),
                ..Filters::default()
            },
            limit: PAGE_SIZE,
            ..RecordQuery::default()
        };
        loop {
            let page = self.service.records(&self.scope, &query).ok()?;
            for doc in &page.documents {
                held.restore(doc, &self.key);
            }
            let Some(next) = page.next else {
                return held.into_result(repo);
            };
            query.before = Some(next);
        }
    }

    pub(crate) fn publish(&self, result: &RepoResult) {
        let items = [
            ("workflow-run", result.runs.as_deref()),
            ("deployment", result.deployments.as_deref()),
            ("release", result.releases.as_deref()),
        ];
        for (kind, records) in items {
            if let Ok(records) = records {
                self.publish_rows(kind, records);
            }
        }
    }

    pub(crate) fn publish_rows(&self, kind: &str, rows: &[Record]) {
        if !self.active() {
            return;
        }
        let fresh = chrono::Utc::now().timestamp();
        for batch in rows.chunks(BATCH_SIZE) {
            let documents = batch
                .iter()
                .filter_map(|row| document(row, kind, &self.key, fresh))
                .collect::<Vec<_>>();
            if !documents.is_empty() {
                let _ = self.service.upsert_leased(&self.lease, &documents);
            }
        }
    }

    fn active(&self) -> bool {
        access::holds(self.turn, &self.key)
    }
}

#[derive(Default)]
struct Rows {
    runs: Vec<Record>,
    deployments: Vec<Record>,
    releases: Vec<Record>,
}

impl Rows {
    fn restore(&mut self, document: &Document, expected_key: &str) {
        let Some((key, payload)) = document
            .payload
            .as_deref()
            .and_then(|text| text.split_once('\n'))
        else {
            return;
        };
        if key != expected_key {
            return;
        }
        let Ok(record) = serde_json::from_str(payload) else {
            return;
        };
        match document.kind.as_str() {
            "workflow-run" => self.runs.push(record),
            "deployment" => self.deployments.push(record),
            "release" => self.releases.push(record),
            _ => {}
        }
    }

    fn into_result(self, repo: &str) -> Option<RepoResult> {
        (!self.runs.is_empty() || !self.deployments.is_empty() || !self.releases.is_empty()).then(
            || RepoResult {
                repo: repo.into(),
                runs: Ok(self.runs),
                deployments: Ok(self.deployments),
                releases: Ok(self.releases),
            },
        )
    }
}

fn document(record: &Record, kind: &str, key: &str, refreshed_at: i64) -> Option<Document> {
    // Client truncation markers are UI notices. Only actual service
    // records belong in the index.
    if record.key.contains("#notice#") {
        return None;
    }
    let payload = serde_json::to_string(record).ok()?;
    let payload = if payload.len() <= PAYLOAD_SIZE {
        payload.as_str()
    } else {
        "null"
    };
    let body = record
        .sections
        .iter()
        .map(|(_, text)| text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    Some(Document {
        id: record.key.clone(),
        title: bounded_text(record.title.clone(), TITLE_SIZE, "…"),
        body: bounded_text(body, BODY_SIZE, "…"),
        metadata: format!("{} {}", record.repo, record.status),
        parent_id: Some(record.repo.clone()),
        kind: kind.into(),
        url: None,
        navigation: record.key.clone(),
        refreshed_at,
        payload: Some(format!("{key}\n{payload}")),
    })
}

pub(crate) fn open(board: &mut Actions, hit: &Hit, permit: ReadPermit, cx: &mut Context<Actions>) {
    if !permit.valid() || !access::visible(&hit.document) {
        return;
    }
    let view = match hit.document.kind.as_str() {
        "workflow-run" => View::Runs,
        "deployment" => View::Deployments,
        "release" => View::Releases,
        _ => return,
    };
    board.set_view(view, cx);
    board.search_pending = Some(hit.document.navigation.clone());
    reveal(board, cx);
}

pub(crate) fn reveal(board: &mut Actions, cx: &mut Context<Actions>) {
    let Some(key) = board.search_pending.take() else {
        return;
    };
    if board.records().iter().any(|record| record.key == key) {
        board.open_tab(&key, cx);
    } else if board.fetch.loads_records() {
        board.search_pending = Some(key);
    }
}

#[cfg(test)]
mod tests;
