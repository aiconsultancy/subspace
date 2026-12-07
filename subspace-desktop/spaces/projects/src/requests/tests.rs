use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, Task, TestAppContext};
use subspace_api_client::Error;
use subspace_api_client::projects::PlanningProject;
use subspace_framework::dashboard::Dashboard;

use crate::{Projects, Record};

fn record(initiative: &str) -> Record {
    let project = PlanningProject {
        id: "project-1".into(),
        key: Some("EX".into()),
        name: "Example project".into(),
        lead_name: None,
        status: "started".into(),
        health: None,
        priority: 2,
        start_date: None,
        target_date: None,
        description: None,
        archived: false,
        initiative_id: Some(initiative.into()),
        initiative: None,
        version: Some(1),
        ..Default::default()
    };
    Record {
        project,
        milestones: Ok(Vec::new()),
        update: Ok(None),
    }
}

#[gpui_kit::test]
fn directory_reload_and_an_initiative_move_disable_milestone_writes(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let opening = cx.update(|cx| {
        gpui_kit::open_window(Default::default(), cx, |window, cx| {
            cx.new(|cx| Projects::new(window, cx))
        })
    });
    let (_, board) = cx.foreground_executor().block_test(opening).unwrap();
    board.update(cx, |this, cx| {
        this.initiative_id = Some("initiative-1".into());
        this.initiative_hidden = false;
        let current = record("initiative-1");
        this.selected = Some(current.project.id.clone());
        this.projects = Some(Ok(vec![current.project.clone()]));
        this.record = Some(Ok(current));
        assert!(this.may_write());
        this.directory_task = Some(Task::ready(()));
        assert!(
            !this.may_write(),
            "wait until the directory refresh has finished"
        );
        this.directory_task = None;
        this.apply_record(Ok(record("initiative-2")), cx);
        assert!(!this.may_write());
        assert!(this.selected.is_none());
        assert_eq!(this.visible_projects().count(), 0);
    });
}

#[gpui_kit::test]
fn populated_projects_stay_visible_while_a_refresh_finishes(cx: &mut TestAppContext) {
    let (board, view) = crate::test_workspace::mount(cx);
    let current = record("initiative-1");
    let id = current.project.id.clone();
    board.update(view, |this, cx| {
        this.initiative_id = Some("initiative-1".into());
        this.initiative_hidden = false;
        this.selected = Some(id.clone());
        this.projects = Some(Ok(vec![current.project.clone()]));
        this.record = Some(Ok(current.clone()));
        this.directory_task = Some(Task::ready(()));
        this.record_task = Some(Task::ready(()));
        cx.notify();
    });

    view.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("projects-loading").is_none());
        assert!(window.try_find("inspector-fact:Health").is_some());
        assert!(window.try_find("projects-edit").is_some());
    });

    board.update(view, |this, cx| {
        let directory_row = this.visible_projects().next().unwrap() as *const PlanningProject;
        this.apply_directory(Ok(vec![current.project.clone()]), Some(&id), cx);
        assert_eq!(
            this.visible_projects().next().unwrap() as *const PlanningProject,
            directory_row,
        );
        this.apply_record(Ok(current.clone()), cx);
        assert!(this.may_write());
        this.apply_directory(Err(Error::Network), Some(&id), cx);
        assert!(this.visible_record().is_some());

        verify_partial_refresh(this, current, cx);
    });
}

fn verify_partial_refresh(
    this: &mut Projects,
    mut changed: Record,
    cx: &mut gpui_kit::Context<Projects>,
) {
    changed.project.description = Some("Refreshed overview".into());
    changed.milestones = Err(Error::Network);
    this.apply_record(Ok(changed), cx);
    let visible = this.visible_record().unwrap();
    assert_eq!(
        visible.project.description.as_deref(),
        Some("Refreshed overview")
    );
    assert!(visible.milestones.is_ok());
    assert!(!this.may_write());

    this.projects = Some(Err(Error::Forbidden));
    assert!(this.visible_record().is_none());
    assert!(this.editable_project().is_none());
}

#[gpui_kit::test]
fn older_details_keep_the_archived_state_from_the_directory(cx: &mut TestAppContext) {
    let (board, cx) = crate::test_workspace::mount(cx);
    board.update(cx, |this, cx| {
        this.initiative_id = Some("initiative-1".into());
        this.initiative_hidden = false;
        let older = record("initiative-1");
        this.selected = Some(older.project.id.clone());
        let mut archived = older.project.clone();
        archived.version = Some(2);
        archived.archived = true;

        this.projects = Some(Ok(vec![archived.clone()]));
        this.apply_record(Ok(older.clone()), cx);
        assert!(this.visible_record().unwrap().project.archived);
        assert!(this.editable_project().is_none());

        this.projects = Some(Ok(vec![older.project.clone()]));
        this.apply_record(Ok(older), cx);
        assert!(this.editable_project().is_some());
        // The user switched projects after the directory request started.
        this.apply_directory(Ok(vec![archived]), Some("previous-project"), cx);
        assert!(this.visible_record().unwrap().project.archived);
        assert!(this.editable_project().is_none());
    });
}

#[gpui_kit::test]
fn older_details_do_not_bring_a_moved_project_back_while_editing(cx: &mut TestAppContext) {
    let (board, cx) = crate::test_workspace::mount(cx);
    board.update(cx, |this, cx| {
        this.initiative_id = Some("initiative-1".into());
        this.initiative_hidden = false;
        let older = record("initiative-1");
        this.selected = Some(older.project.id.clone());
        this.write_task = Some(Task::ready(()));
        let mut moved = record("initiative-2").project;
        moved.version = Some(2);
        this.apply_directory(Ok(vec![moved]), None, cx);
        this.apply_record(Ok(older), cx);
        assert!(this.selected.is_some(), "editing holds the selection");
        assert!(this.visible_projects().next().is_none());
        assert!(this.visible_record().is_none());
        assert_eq!(this.directory_projects().next().unwrap().version, Some(2));
    });
}

#[gpui_kit::test]
fn an_access_refusal_restarts_a_pending_directory_read(cx: &mut TestAppContext) {
    let (board, cx) = crate::test_workspace::mount(cx);
    board.update(cx, |this, cx| {
        this.initiative_id = Some("initiative-1".into());
        this.initiative_hidden = false;
        this.selected = Some("project-1".into());
        this.directory_task = Some(Task::ready(()));
        this.apply_record(Err(Error::Forbidden), cx);
        assert!(this.directory_task.is_some());
        assert_eq!(this.visible_projects().count(), 0);
        assert!(this.visible_record().is_none());
    });
}
