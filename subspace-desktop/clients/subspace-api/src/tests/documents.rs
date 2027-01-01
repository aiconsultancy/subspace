use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicUsize, Ordering},
};

use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use crate::{Client, documents::NewProjectDocument};

mod comments;
pub(super) mod core;
mod drafts;
mod favourites;
mod issues;
mod older;
mod pages;
mod reads;
mod refusals;
mod reviews;
mod templates;
mod writes;

const ORG: &str = "00000000-0000-4000-8000-000000000001";
const PROJECT: &str = "00000000-0000-4000-8000-000000000002";
pub(super) const DOCUMENT: &str = "00000000-0000-4000-8000-000000000003";
const TYPE: &str = "00000000-0000-4000-8000-000000000004";
const ISSUE: &str = "00000000-0000-4000-8000-000000000005";
const TITLE: &str = "Release & review";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Service {
    Subspace,
    Nett,
    /// A Subspace API that shares the routes for project documents alone.
    ProjectsOnly,
    Older,
}

const SHARED: [Service; 2] = [Service::Subspace, Service::Nett];

impl Service {
    fn prefix(self) -> String {
        if self == Self::Nett {
            format!("/api/v1/orgs/{ORG}")
        } else {
            "/api/v1".into()
        }
    }

    fn client(self, mock: &Mock) -> Client {
        if self == Self::Nett {
            Client::nett_loopback(&format!("{}/api", mock.base_url()), Some(ORG), None).unwrap()
        } else {
            super::client(mock)
        }
    }

    fn identity_path(self) -> &'static str {
        match self {
            Self::Nett => "/api/v1/auth/context",
            _ => "/api/v1/me",
        }
    }

    fn me(self) -> String {
        let mut me = json!({"userId":"fixture", "kind":"human", "displayName":"Example Person"});
        match self {
            Self::Subspace => {
                me["features"] = json!([
                    "search",
                    "documents",
                    "issueDocuments",
                    "documentNesting",
                    "documentComments",
                    "documentReviews",
                    "documentTemplates",
                    "documentFavourites"
                ])
            }
            Self::ProjectsOnly => me["features"] = json!(["search", "documents"]),
            Self::Nett | Self::Older => {}
        }
        me.to_string()
    }
}

struct Exchange {
    method: &'static str,
    path: String,
    query: BTreeMap<&'static str, &'static str>,
    body: Value,
    reply: (u16, Value),
}

impl Exchange {
    fn get(path: impl Into<String>, query: &[(&'static str, &'static str)], reply: Value) -> Self {
        Self {
            method: "GET",
            path: path.into(),
            query: query.iter().copied().collect(),
            body: Value::Null,
            reply: (200, reply),
        }
    }

    fn write(
        method: &'static str,
        path: impl Into<String>,
        body: Value,
        reply: (u16, Value),
    ) -> Self {
        Self {
            method,
            path: path.into(),
            query: BTreeMap::new(),
            body,
            reply,
        }
    }
}

fn run(service: Service, exchanges: Vec<Exchange>, exercise: impl FnOnce(Client)) {
    let replies: Vec<_> = exchanges
        .iter()
        .map(|exchange| exchange.reply.clone())
        .collect();
    let next = AtomicUsize::new(0);
    let mock = Mock::with_headers(move |request| {
        if request.path == service.identity_path() {
            return (200, vec![], service.me());
        }
        let Some((status, body)) = replies.get(next.fetch_add(1, Ordering::SeqCst)) else {
            return (404, vec![], "{}".into());
        };
        let problem = body.get("detail").is_some();
        let headers = problem.then(|| ("Content-Type".into(), "application/problem+json".into()));
        let body = if *status == 204 {
            String::new()
        } else {
            body.to_string()
        };
        (*status, headers.into_iter().collect(), body)
    });
    exercise(service.client(&mock));
    let requests = mock.requests();
    let (identity, documents): (Vec<_>, Vec<_>) = requests
        .iter()
        .partition(|r| r.path == service.identity_path());
    assert!(service == Service::Nett || !identity.is_empty());
    assert!(
        identity
            .iter()
            .all(|r| r.method == "GET" && r.body.is_empty())
    );
    assert_eq!(documents.len(), exchanges.len(), "{service:?}");
    let prefix = service.prefix();
    for (request, exchange) in documents.iter().zip(exchanges) {
        let url = url::Url::parse(&format!("http://example.test{}", request.path)).unwrap();
        let query: BTreeMap<_, _> = url.query_pairs().collect();
        assert_eq!(request.method, exchange.method, "{}", request.path);
        assert_eq!(url.path(), format!("{prefix}{}", exchange.path));
        assert_eq!(query.len(), url.query_pairs().count(), "{}", request.path);
        assert_eq!(
            query,
            exchange
                .query
                .into_iter()
                .map(|(key, value)| (key.into(), value.into()))
                .collect()
        );
        if exchange.body.is_null() {
            assert!(request.body.is_empty(), "{}", request.path);
        } else {
            assert_eq!(
                serde_json::from_str::<Value>(&request.body).unwrap(),
                exchange.body
            );
        }
    }
}

fn capability(service: Service, features: &[&str]) -> Vec<Exchange> {
    if service == Service::Nett {
        vec![Exchange::get(
            "/desktop/capabilities",
            &[],
            json!({"features": features}),
        )]
    } else {
        vec![]
    }
}

fn row() -> Value {
    json!({"id":DOCUMENT, "title":TITLE, "revisionNumber":4, "archivedAt":null,
        "documentType":{"id":TYPE, "name":"Runbook", "isActive":true}})
}

fn type_row(version: u32, active: bool) -> Value {
    json!({"id":TYPE, "name":"Runbook", "isActive":active, "version":version})
}

fn input() -> NewProjectDocument {
    NewProjectDocument {
        title: TITLE.into(),
        content: "## Review".into(),
        version: 7,
        type_id: Some(TYPE.into()),
    }
}
