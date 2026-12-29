use super::{click, pick};
use crate::tests::{docks, has, listed, press, render};
use gpui_kit::{TestAppContext, VisualTestContext, test::TestWindowExt as _};
use subspace_framework::dashboard::ListDashboard as _;

#[gpui_kit::test]
fn compact_layout_keeps_folds_and_only_shows_the_inspector_for_an_issue(cx: &mut TestAppContext) {
    let (board, cx) = listed(cx);
    let mut groups = crate::tests::design_groups();
    groups[0].rows.clear();
    groups[0].total = Some(0);
    board.update(cx, |board, cx| crate::tests::show_groups(board, groups, cx));
    click(cx, "issues-filters-button");
    pick(cx, "Compact view");
    press(cx, "escape");
    assert!(!has(cx, "issues-assignee-button"));
    assert!(!has(cx, "issues-priority-button"));
    assert_eq!(docks(&board, cx).inspector, None);
    board.read_with(cx, |board, cx| {
        assert_eq!(
            subspace_framework::dashboard::prefs::get(cx, "issues.compact").as_deref(),
            Some("on")
        );
        assert!(!board.comfortable_rows());
        let keys = board.list.visible_keys();
        assert!(!keys.iter().any(|key| key.as_str() == "group:state-started"));
        assert!(keys.iter().any(|key| key.as_str() == "group:state-done"));
    });
    let key = "issue:id-SUB-1141";
    cx.update(|window, cx| crate::tests::click_id(window, crate::view::lanes::lead_id(key), cx));
    render(cx);
    assert_eq!(crate::tests::selected(&board, cx).as_deref(), Some(key));
    assert_eq!(docks(&board, cx).inspector, Some(true));
    press(cx, "k");
    assert_eq!(docks(&board, cx).inspector, None);
    click(cx, "issues-filters-button");
    pick(cx, "Compact view");
    press(cx, "escape");
    assert!(has(cx, "issues-priority-button"));
    assert_eq!(docks(&board, cx).inspector, Some(true));
}

#[gpui_kit::test]
fn compact_menu_keeps_frequent_choices_reachable(cx: &mut TestAppContext) {
    let (board, cx) = listed(cx);
    for text in [
        "Compact view",
        "Show sub-issues",
        "No assignee",
        "High",
        "Overdue",
    ] {
        click(cx, "issues-filters-button");
        pick(cx, text);
        press(cx, "escape");
    }
    board.read_with(cx, |board, _| {
        assert_eq!(board.sub_issues, crate::model::SubIssues::Nested);
        assert_eq!(board.filters.assignees, ["none"]);
        assert_eq!(board.filters.priorities, [2]);
        assert_eq!(board.filters.due.as_deref(), Some("overdue"));
    });
}

fn has_saved_filter(cx: &mut VisualTestContext) -> bool {
    cx.update(|window, _| window.try_find(("menu-option", 0_usize)).is_some())
}

#[gpui_kit::test]
fn named_filters_survive_restart_and_stay_in_their_view(cx: &mut TestAppContext) {
    use crate::tests::offline::{board_with_hub, offline, settle_board};
    use subspace_framework::dashboard::prefs;
    let fixture = offline();
    let (board, cx) = board_with_hub(&fixture, cx);
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("state.json");
    cx.update(|_, cx| prefs::init_file(Some(file.clone()), cx));
    settle_board(&board, cx, |board| board.listing.content().is_some());
    board.update(cx, |board, _| {
        board.query = "private search".into();
        for choice in [
            "priority:1",
            "priority:2",
            "assignee:me",
            "type:tracker",
            "due:overdue",
        ] {
            board.filters.pick(choice);
        }
    });
    render(cx);
    click(cx, "issues-saved-filters");
    pick(cx, "Urgent reviews");
    cx.update(|_, cx| {
        prefs::save(cx).unwrap();
        prefs::init_file(Some(file.clone()), cx);
    });
    let text = std::fs::read_to_string(file).unwrap();
    assert!(text.contains("Urgent reviews"));
    assert!(!text.contains("private search"));
    let saved = board.update(cx, |board, _| std::mem::take(&mut board.filters));
    click(cx, "issues-saved-filters");
    press(cx, "enter");
    board.read_with(cx, |board, _| assert_eq!(board.filters, saved));
    settle_board(&board, cx, |board| board.listing.content().is_some());
    click(cx, "issues-saved-filters");
    board.update(cx, |board, cx| board.set_tab(crate::model::Tab::All, cx));
    render(cx);
    assert!(!has(cx, "menu"));
    click(cx, "issues-saved-filters");
    assert!(!has_saved_filter(cx));
    press(cx, "escape");
    board.update(cx, |board, cx| board.set_tab(crate::model::Tab::Active, cx));
    render(cx);
    click(cx, "issues-saved-filters");
    cx.update(|window, cx| crate::tests::commit_text(window, "Urgent reviews", cx));
    render(cx);
    press(cx, "down");
    press(cx, "enter");
    cx.update(|_, cx| prefs::save(cx)).unwrap();
    assert!(
        !std::fs::read_to_string(folder.path().join("state.json"))
            .unwrap()
            .contains("Urgent reviews")
    );
}

#[gpui_kit::test]
fn saved_filter_menu_is_private_to_the_verified_api(cx: &mut TestAppContext) {
    use crate::tests::offline::{attach_hub, board_with_hub, offline, settle_board};

    let first = offline();
    let (board, cx) = board_with_hub(&first, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    render(cx);
    click(cx, "issues-saved-filters");
    pick(cx, "Local filter");
    click(cx, "issues-saved-filters");
    assert!(has_saved_filter(cx));

    let second = offline();
    attach_hub(&second, &board, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    render(cx);
    assert!(!has(cx, "menu"));
    click(cx, "issues-saved-filters");
    assert!(!has_saved_filter(cx));
}

#[gpui_kit::test]
fn saved_people_restore_by_id_and_agents_are_only_assignees(cx: &mut TestAppContext) {
    use crate::tests::offline::{board_with_hub, settle_board};
    let fixture = directory_fixture();
    let (board, cx) = board_with_hub(&fixture, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    render(cx);
    let fixed = |board: &crate::Issues| {
        crate::filter_menu::FilterMenu::Assignee
            .options(board)
            .into_iter()
            .map(|option| option.value)
            .collect::<Vec<_>>()
    };
    let original = board.read_with(cx, |board, _| fixed(board));
    click(cx, "issues-assignee-button");
    settle_board(&board, cx, |board| board.filter_menu_state.people.is_some());
    board.read_with(cx, |board, _| {
        assert!(fixed(board).starts_with(&original));
        let options = crate::filter_menu::all(board);
        let available = |id: &str| options.iter().any(|o| o.value.as_str() == id);
        assert!(available("owner:fixture-human"));
        assert!(!available("owner:fixture-agent"));
    });
    pick(cx, "Orbit");
    press(cx, "escape");
    click(cx, "issues-saved-filters");
    pick(cx, "Automation");
    board.update(cx, |board, _| {
        board.filters = Default::default();
        board.filter_menu_state.people = None;
    });
    click(cx, "issues-saved-filters");
    settle_board(&board, cx, |board| board.filter_menu_state.people.is_some());
    render(cx);
    press(cx, "enter");
    board.read_with(cx, |board, _| {
        assert_eq!(board.filters.assignees, ["fixture-agent"])
    });
}

#[gpui_kit::test]
fn an_account_change_closes_the_people_menu_and_forgets_its_names(cx: &mut TestAppContext) {
    use crate::tests::offline::{attach_hub, board_with_hub, offline, settle_board};
    let first = directory_fixture();
    let (board, cx) = board_with_hub(&first, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    render(cx);
    click(cx, "issues-assignee-button");
    settle_board(&board, cx, |board| board.filter_menu_state.people.is_some());
    render(cx);
    assert!(has(cx, "menu"));
    let second = offline();
    attach_hub(&second, &board, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    render(cx);
    assert!(!has(cx, "menu"));
    board.read_with(cx, |board, _| {
        assert!(board.filter_menu_state.people.is_none());
        assert!(board.filters.assignees.is_empty());
    });
}

#[gpui_kit::test]
fn full_role_still_allows_removing_a_person_or_clearing_it(cx: &mut TestAppContext) {
    use crate::filter_menu::people::exceeds_limit;
    let (board, cx) = listed(cx);
    board.update(cx, |board, cx| {
        board.filters.owners = (0..subspace_api_client::ListQuery::MAX_PEOPLE)
            .map(|n| format!("person-{n}"))
            .collect();
        assert!(exceeds_limit(&board.filters, "owner:next", cx));
        assert!(!exceeds_limit(&board.filters, "owner:person-1", cx));
        assert!(!exceeds_limit(&board.filters, "owner:", cx));
        assert!(!exceeds_limit(&board.filters, "assignee:next", cx));
    });
}

fn directory_fixture() -> crate::tests::offline::Offline {
    crate::tests::offline::offline_with(|request| {
        request.path.starts_with("/api/v1/users?").then(|| {
            (
                200,
                serde_json::json!({"items":[
                {"id":"fixture-agent","displayName":"Orbit","kind":"agent"},
                {"id":"fixture-human","displayName":"Juniper","kind":"human"}
            ],"nextCursor":null})
                .to_string(),
            )
        })
    })
}
