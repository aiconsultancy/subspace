use std::sync::Arc;

use crate::{
    Document, Hit, Policy, Query, Ranking, RecordQuery, Reranker, RerankerStatus, Scope, Service,
    Target,
};

struct UpsertingReranker {
    service: Service,
    scope: Scope,
    replacement: Document,
}

impl Reranker for UpsertingReranker {
    fn rerank(&self, _query: &str, hits: &[Hit]) -> Result<Vec<Hit>, String> {
        self.service
            .upsert(&self.scope, std::slice::from_ref(&self.replacement))?;
        Ok(hits.to_vec())
    }

    fn status(&self) -> RerankerStatus {
        RerankerStatus {
            installed: true,
            name: "test".into(),
            download_bytes: 0,
            message: String::new(),
        }
    }

    fn install(&self) -> Result<(), String> {
        Ok(())
    }
}

fn scope(board: &str) -> Scope {
    Scope {
        app: "app".into(),
        board: board.into(),
        account: "acct".into(),
        endpoint: "https://example.com".into(),
        tenant: "tenant".into(),
    }
}

fn doc(id: &str, title: &str) -> Document {
    Document {
        id: id.into(),
        kind: "item".into(),
        title: title.into(),
        body: format!("body for {title}"),
        metadata: String::new(),
        url: None,
        navigation: String::new(),
        payload: None,
        refreshed_at: crate::now(),
        parent_id: None,
    }
}

fn query(text: &str, boards: Vec<String>, ranking: Ranking) -> Query {
    Query {
        text: text.into(),
        boards,
        limit: 10,
        ranking,
    }
}

#[test]
fn revision_fast_path_and_batched_revalidation_keep_exact_parity() {
    let dir = tempfile::tempdir().unwrap();
    let service = Service::open(
        dir.path().join("search"),
        "app".into(),
        vec!["alpha".into(), "beta".into()],
    )
    .unwrap();
    let alpha = scope("alpha");
    let enabled = Policy {
        enabled: true,
        ..Policy::default()
    };
    service.set_policy("alpha", enabled).unwrap();
    service.activate(&alpha).unwrap();
    service
        .upsert(
            &alpha,
            &[
                doc("doc-1", "harbour manifest"),
                doc("doc-2", "harbour schedule"),
            ],
        )
        .unwrap();

    // Unchanged revision fast-path returns both matching documents.
    let response = service
        .search(&query("harbour", Vec::new(), Ranking::Bm25))
        .unwrap();
    let ids: Vec<&str> = response
        .hits
        .iter()
        .map(|hit| hit.target.id.as_str())
        .collect();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&"doc-1"));
    assert!(ids.contains(&"doc-2"));

    // Mid-search upsert bumps revision without changing generation; batched
    // revalidation drops the stale doc-1 and keeps unmodified doc-2.
    service.set_reranker(Arc::new(UpsertingReranker {
        service: service.clone(),
        scope: alpha,
        replacement: doc("doc-1", "harbour manifest revised"),
    }));
    let after = service
        .search(&query("harbour", Vec::new(), Ranking::Reranked))
        .unwrap();
    let remaining: Vec<&str> = after
        .hits
        .iter()
        .map(|hit| hit.target.id.as_str())
        .collect();
    assert_eq!(remaining, ["doc-2"]);
}

#[test]
fn locking_one_board_store_does_not_block_operations_on_another_board() {
    let dir = tempfile::tempdir().unwrap();
    let service = Service::open(
        dir.path().join("search"),
        "app".into(),
        vec!["alpha".into(), "beta".into()],
    )
    .unwrap();
    let beta = scope("beta");
    let enabled = Policy {
        enabled: true,
        ..Policy::default()
    };
    service.set_policy("beta", enabled).unwrap();
    service.activate(&beta).unwrap();
    service
        .upsert(&beta, &[doc("b-1", "independent query")])
        .unwrap();

    // Hold alpha's store lock across reads and record queries targeting beta.
    let _held_alpha = service.lock_store("alpha").unwrap();
    let target = Target {
        scope: beta.clone(),
        id: "b-1".into(),
    };
    let read = service.read(&target).unwrap().unwrap();
    assert_eq!(read.title, "independent query");
    let page = service
        .records(
            &beta,
            &RecordQuery {
                limit: 10,
                ..RecordQuery::default()
            },
        )
        .unwrap();
    assert_eq!(page.documents.len(), 1);
}
