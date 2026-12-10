use super::{TestAppContext, answer, searches, settle, setup};
use crate::SectionRefresh;
use subspace_framework::client_test_support::Mock;

#[gpui_kit::test]
fn initiative_repositories_expand_all_open_without_narrowing_personal_searches(
    cx: &mut TestAppContext,
) {
    let root = tempfile::tempdir().unwrap();
    let mock = Mock::new(answer);
    let (board, cx) = setup(root.path(), &["acme/web", "acme/tools"], &mock, cx);
    board.update(cx, |board, cx| {
        board.initiative_repos = ["acme/api", "ACME/WEB"].map(str::to_owned).to_vec();
        board.load_all(SectionRefresh::Automatic, cx);
    });
    settle(cx);
    let queries = searches(&mock);
    let personal: Vec<_> = queries
        .iter()
        .filter(|query| query.contains("@me"))
        .collect();
    assert_eq!(personal.len(), 3);
    assert!(personal.iter().all(|query| !query.contains("repo:")));
    assert!(queries.iter().any(|query| {
        query.contains("repo:acme/api")
            && query.contains("repo:acme/web")
            && query.contains("repo:acme/tools")
    }));
    board.read_with(cx, |board, _| {
        let [initiative, personal, _] = board.initiative_repository_entries();
        assert_eq!(
            initiative
                .iter()
                .map(|repo| repo.name.as_str())
                .collect::<Vec<_>>(),
            ["acme/api", "acme/web"]
        );
        assert_eq!(
            personal
                .iter()
                .map(|repo| repo.name.as_str())
                .collect::<Vec<_>>(),
            ["acme/tools"]
        );
    });
}
