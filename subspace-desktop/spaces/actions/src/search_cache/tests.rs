use super::{access, document};
use crate::test_support::search_visibility;
use gpui_kit::TestAppContext;
use subspace_framework::core::credentials::GITHUB_ACCOUNT_KEY;
use subspace_framework::dashboard::full_text::{Policy, Query, Ranking, Scope, Service};
use subspace_framework::dashboard::prefs;

fn cached_run(root: &std::path::Path) -> (Service, Scope, crate::model::Record) {
    let service = Service::open(root.into(), "test".into(), vec!["actions".into()]).unwrap();
    service
        .offer_default(
            "actions",
            Policy {
                enabled: true,
                ..Policy::default()
            },
        )
        .unwrap();
    let scope = Scope {
        app: "test".into(),
        board: "actions".into(),
        endpoint: "https://example.com".into(),
        tenant: String::new(),
        account: "fixture-account".into(),
    };
    service
        .set_hidden_scoped("actions", |scope, record| !access::visible(scope, record))
        .unwrap();
    service.activate(&scope).unwrap();
    let mut run = crate::test_support::run("example/repository");
    run.key = "example/repository#run#1".into();
    run.sections = vec![("Commit".into(), "Add the simulator".into())];
    let stored = document(&run, "workflow-run", 0).unwrap();
    let stored = super::Document {
        refreshed_at: chrono::Utc::now().timestamp(),
        ..stored
    };
    service.upsert(&scope, &[stored]).unwrap();
    (service, scope, run)
}

#[gpui_kit::test]
fn search_shows_only_records_for_the_bound_account_and_repository(cx: &mut TestAppContext) {
    let _visibility = search_visibility();
    let dir = tempfile::tempdir().unwrap();
    let (service, scope, run) = cached_run(dir.path());
    let query = Query {
        text: "simulator".into(),
        boards: Vec::new(),
        limit: 10,
        ranking: Ranking::Bm25,
    };
    cx.update(|cx| {
        prefs::init_file(None, cx);
        prefs::set(cx, GITHUB_ACCOUNT_KEY, "fixture");
        access::start(cx);
    });
    let turn = access::reset(std::slice::from_ref(&run.repo));
    let (tool_turn, selected) = access::tool_account().unwrap();
    assert_eq!((tool_turn, selected.as_deref()), (turn, Some("fixture")));
    assert!(service.search(&query).unwrap().hits.is_empty());
    access::confirm(turn, "fixture", &scope).unwrap();
    let hits = service.search(&query).unwrap().hits;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].document.navigation, run.key);
    assert!(service.shows(&hits[0]));

    // Selection takes effect for app tools before any preferences are written.
    cx.update(|cx| prefs::set(cx, GITHUB_ACCOUNT_KEY, "other"));
    let (next_turn, selected) = access::tool_account().unwrap();
    assert_eq!(selected.as_deref(), Some("other"));
    assert!(access::check_tool_account(turn, "fixture").is_err());
    assert!(access::check_tool_account(next_turn, "fixture").is_err());
    assert!(access::check_tool_account(next_turn, "other").is_ok());
    assert!(!service.shows(&hits[0]));
    assert!(service.search(&query).unwrap().hits.is_empty());

    cx.update(|cx| {
        prefs::set(cx, "actions.account", "fixture");
        prefs::set(cx, GITHUB_ACCOUNT_KEY, "unrelated");
    });
    let (_, selected) = access::tool_account().unwrap();
    assert_eq!(selected.as_deref(), Some("fixture"));
    cx.update(access::stop);
}
