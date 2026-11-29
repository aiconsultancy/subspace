//! Cached Actions records follow the verified GitHub account and repositories
//! selected by the running Space. Job logs stay in the live detail view.

use gpui_kit::{AppContext as _, Context};

use subspace_framework::client_github::Client;
use subspace_framework::dashboard::full_text::{
    Document, Hit, Lease, ReadPermit, Scope, Service, Target,
};
use subspace_framework::dashboard::search_adapter::{bounded_text, scope};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use crate::Actions;
use crate::load::RepoResult;
use crate::model::{Record, View};

mod access;
pub(crate) use access::{
    check_tool_account, register, reset, select_account, start, stop, tool_account, turn,
};

const BOARD: &str = "actions";
const BATCH_SIZE: usize = 8;
const TITLE_SIZE: usize = 1024;
const BODY_SIZE: usize = 8192;

pub(crate) struct Store {
    service: Service,
    scope: Scope,
    lease: Lease,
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
        let activation = service.prepare_activation_ticket(&ticket, &scope).ok()?;
        service.activate_prepared(&activation).ok()?;
        let lease = service.lease(&scope).ok()?;
        if access::confirm(turn, login, &scope)? {
            service.visibility_changed(BOARD);
        }
        Some(Self {
            service,
            scope,
            lease,
            turn,
        })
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
                .filter_map(|row| document(row, kind, fresh))
                .collect::<Vec<_>>();
            if !documents.is_empty() {
                let _ = self.service.upsert_leased(&self.lease, &documents);
            }
        }
    }

    fn active(&self) -> bool {
        access::holds(self.turn, &self.scope)
    }
}

fn document(record: &Record, kind: &str, refreshed_at: i64) -> Option<Document> {
    // Client truncation markers are UI notices. Only actual service
    // records belong in the index.
    if record.key.contains("#notice#") {
        return None;
    }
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
        url: (!record.link.is_empty()).then(|| record.link.clone()),
        navigation: record.key.clone(),
        refreshed_at,
        payload: None,
    })
}

pub(crate) fn open(board: &mut Actions, hit: &Hit, permit: ReadPermit, cx: &mut Context<Actions>) {
    if !permit.valid() || !access::visible(&hit.target.scope, &hit.document) {
        return;
    }
    let view = match hit.document.kind.as_str() {
        "workflow-run" => View::Runs,
        "deployment" => View::Deployments,
        "release" => View::Releases,
        _ => return,
    };
    board.set_view(view, cx);
    board.search_pending = Some(PendingHit {
        key: hit.document.navigation.clone(),
        target: hit.target.clone(),
        repo: hit.document.parent_id.clone(),
    });
    if board.loaded_at.is_none() && board.fetch.is_idle() {
        board.refresh_all(cx);
    }
    reveal(board, cx);
}

pub(crate) struct PendingHit {
    key: String,
    target: Target,
    repo: Option<String>,
}

pub(crate) fn reveal(board: &mut Actions, cx: &mut Context<Actions>) {
    let Some(hit) = board.search_pending.take() else {
        return;
    };
    if !access::includes(&hit.target.scope, hit.repo.as_deref()) {
        return;
    }
    if board.records().iter().any(|record| record.key == hit.key) {
        board.open_tab(&hit.key, cx);
    } else if board.fetch.loads_records() {
        board.search_pending = Some(hit);
    } else {
        show_outside_list(hit.target, cx);
    }
}

fn show_outside_list(target: Target, cx: &mut Context<Actions>) {
    let Some(service) = subspace_framework::dashboard::full_text_service(cx) else {
        return;
    };
    cx.spawn(async move |this, cx| {
        let (scope, read) = cx
            .background_spawn(async move {
                let read = service.read_fenced(&target);
                (target.scope, read)
            })
            .await;
        _ = this.update(cx, |_, cx| {
            let toast = Toast::info("This cached item is outside the current Actions list");
            let url = read.ok().flatten().and_then(|read| {
                if read.permit.valid() && access::visible(&scope, &read.document) {
                    read.document.url
                } else {
                    None
                }
            });
            let toast = match url {
                Some(url) => toast.link(url, "Open on GitHub"),
                None => toast,
            };
            cx.emit(DashboardEvent::Toast(toast));
        });
    })
    .detach();
}

#[cfg(test)]
mod tests;
