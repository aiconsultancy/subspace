//! The draft actions: Test and Run, New draft, Fork to draft and Delete.

use gpui_kit::{AppContext as _, Context, PromptLevel, Window};

mod recovery;

#[cfg(all(test, unix))]
use recovery::ReloadTarget;

use super::Tab;
use crate::TsxSpaces;
use crate::drafts::{Draft, Drafts, Origin, Template};
use crate::studio::DraftOwner;
use crate::toolchain::{self, Log, Outcome};

// qual:allow(coupling, oi) reason: "One file per concern of the TSX Space's studio; this one owns the draft actions."
impl TsxSpaces {
    pub(crate) fn confirm_reload_source(&self, window: &mut Window, cx: &mut Context<Self>) {
        recovery::confirm_reload_source(self, window, cx);
    }

    pub(crate) fn confirm_recreate_source(&self, window: &mut Window, cx: &mut Context<Self>) {
        recovery::confirm_recreate_source(self, window, cx);
    }

    /// Saves, then runs the draft's tests headless and shows the result.
    pub(crate) fn test_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.save(window, cx) {
            return;
        }
        self.run_tool(Log::Test, desktop_test, window, cx);
    }

    /// Saves, builds and, if the build passes, reloads the draft.
    pub(crate) fn run_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.save(window, cx) {
            return;
        }
        self.run_tool(Log::Build, desktop_build, window, cx);
    }

    fn run_tool(
        &mut self,
        log: Log,
        tool: fn(&Draft, &std::path::Path) -> Outcome,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (Some(draft), Some(config)) =
            (self.selected_draft().cloned(), self.config_file.clone())
        else {
            return;
        };
        if self.working.is_some() {
            return;
        }
        let owner = DraftOwner::of(&draft);
        self.working = Some(log);
        cx.notify();
        let task = cx.background_spawn(async move { tool(&draft, &config) });
        cx.spawn_in(window, async move |this, cx| {
            let outcome = task.await;
            this.update_in(cx, |this, window, cx| {
                this.working = None;
                let selected = this
                    .selected_draft()
                    .is_some_and(|selected| owner.matches(selected));
                if selected {
                    this.output_shown = true;
                    this.show_log(log, window, cx);
                    if log == Log::Build {
                        if outcome.passed {
                            this.refresh(true, window, cx);
                        } else {
                            this.stop_running_draft(&owner, cx);
                            this.build_failure = Some(outcome.output.clone());
                            this.draft_stamp = this.selected_draft().and_then(toolchain::stamp);
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Asks which template, then creates a draft from it.
    pub(crate) fn new_draft(window: &mut Window, cx: &mut Context<Self>) {
        let answer = window.prompt(
            PromptLevel::Info,
            "New draft",
            Some("Start an unsigned draft from a template. It stays in this app's drafts folder until you delete it."),
            &["Minimal panel", "System monitor", "Shader", "Cancel"],
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            let template = match answer.await {
                Ok(0) => Template::Minimal,
                Ok(1) => Template::SystemMonitor,
                Ok(2) => Template::Shader,
                _ => return,
            };
            let base = match template {
                Template::Minimal => "panel",
                Template::SystemMonitor => "system-monitor",
                Template::Shader => "shader",
            };
            this.update_in(cx, |this, window, cx| {
                this.create_draft(base, Origin::Template(template), window, cx);
            })
            .ok();
        })
        .detach();
    }

    /// Copies the selected package's verified source into a new draft.
    pub(crate) fn fork(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Ok(verified)) = self.selected_package().map(|p| p.state.clone()) else {
            return;
        };
        let Some(map) = verified.bundle.source_map.as_deref().map(str::to_owned) else {
            self.notice = Some("This package carries no source to fork.".into());
            cx.notify();
            return;
        };
        let host = verified
            .identity
            .declared
            .iter()
            .map(|tier| tier.host_name().to_owned())
            .collect();
        let base = verified
            .identity
            .app_id
            .rsplit('.')
            .next()
            .unwrap_or("panel")
            .to_owned();
        let origin = Origin::Package {
            name: verified.name.clone(),
            source_map: map,
            host,
        };
        self.create_draft(&format!("{base}-fork"), origin, window, cx);
    }

    fn create_draft(
        &mut self,
        base: &str,
        origin: Origin,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(paths) = self.paths() else {
            return;
        };
        let drafts = Drafts::of(&paths);
        let created = drafts
            .free_name(base)
            .and_then(|name| drafts.create(&name, origin));
        match created {
            Ok(draft) => {
                self.drafts.push(draft.clone());
                self.tab = Tab::Source;
                self.select_draft(draft.name, window, cx);
                self.refresh(false, window, cx);
            }
            Err(reason) => {
                self.notice = Some(reason);
                cx.notify();
            }
        }
    }

    /// Asks, then deletes the selected draft with its files and saved data.
    pub(crate) fn delete_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.save(window, cx) {
            return;
        }
        let (Some(paths), Some(draft)) = (self.paths(), self.selected_draft().cloned()) else {
            return;
        };
        let answer = window.prompt(
            PromptLevel::Warning,
            &format!("Delete the draft {}?", draft.title),
            Some("Its files, build output and saved data are deleted. A new draft with its name asks for its capabilities again."),
            &["Delete", "Cancel"],
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            if answer.await != Ok(0) {
                return;
            }
            let owner = DraftOwner::of(&draft);
            if this
                .update_in(cx, |this, _, cx| {
                    this.stop_running_draft(&owner, cx);
                    this.deleting_drafts.push(owner.clone());
                    this.notice = Some("Deleting the draft…".into());
                    cx.notify();
                })
                .is_err()
            {
                return;
            }
            let delete = cx
                .background_executor()
                .spawn(async move { Drafts::of(&paths).delete(&paths, &draft) });
            let result = delete.await;
            this.update_in(cx, |this, window, cx| {
                this.finish_delete(&owner, result, window, cx);
            })
            .ok();
        })
        .detach();
    }

    fn finish_delete(
        &mut self,
        owner: &DraftOwner,
        result: Result<(), String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.deleting_drafts.retain(|pending| pending != owner);
        match result {
            Ok(()) => {
                if self.notice.as_deref() == Some("Deleting the draft…") {
                    self.notice = None;
                }
                self.refresh(false, window, cx);
            }
            Err(reason) => self.notice = Some(reason),
        }
        cx.notify();
    }

    fn stop_running_draft(&mut self, owner: &DraftOwner, cx: &mut Context<Self>) {
        if self
            .running
            .as_ref()
            .is_some_and(|running| owner.matches_runtime(&running.app_id, &running.install))
            && let Some(running) = self.running.take()
        {
            running.stop(cx);
        }
    }
}

fn check_developer_mode(config: &std::path::Path) -> Result<(), String> {
    if crate::saved::load(config).developer_mode {
        Ok(())
    } else {
        Err("Developer Mode is off.".into())
    }
}

fn desktop_test(draft: &Draft, config: &std::path::Path) -> Outcome {
    toolchain::test_guarded(draft, || check_developer_mode(config))
}

fn desktop_build(draft: &Draft, config: &std::path::Path) -> Outcome {
    toolchain::build_guarded(draft, || check_developer_mode(config))
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::path::PathBuf;

    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{Entity, ScrollDelta, TestAppContext, VisualTestContext, point, px, size};

    use crate::TsxSpaces;
    use crate::drafts::{Draft, Drafts, MANIFEST, Name, Origin, RelPath, Template};
    use crate::store::Paths;
    use crate::studio::{DraftOwner, Owner, Source, Tab};

    struct EditorFixture {
        draft: Draft,
        config_file: Option<PathBuf>,
        path: RelPath,
        text: String,
        revision: String,
        dirty: bool,
        conflicted: bool,
    }

    fn mount_editor(
        cx: &mut TestAppContext,
        fixture: EditorFixture,
    ) -> (Entity<TsxSpaces>, &mut VisualTestContext) {
        let name = fixture.draft.name.clone();
        let owner = DraftOwner::of(&fixture.draft);
        cx.add_window_view(move |window, cx| {
            let mut board = TsxSpaces::empty(cx);
            board.config_file = fixture.config_file;
            board.packages = Some(Vec::new());
            board.saved.developer_mode = true;
            board.drafts = vec![fixture.draft];
            board.selected_draft = Some(name.clone());
            board.tab = Tab::Source;
            let editor = super::super::code_editor(window, cx);
            editor.update(cx, |editor, cx| {
                editor.set_value(fixture.text, window, cx);
            });
            board.source = Some(Source {
                owner: Owner::Draft(owner),
                files: vec![fixture.path.clone()],
                open: Some(fixture.path),
                editor,
                revision: Some(fixture.revision),
                editor_revision: 0,
                package_files: Vec::new(),
                dirty: fixture.dirty,
                error: fixture
                    .conflicted
                    .then(|| "App.tsx changed on disk. Your edits are still here.".into()),
                conflicted: fixture.conflicted,
                missing: false,
            });
            board
        })
    }

    fn assert_source(
        board: &Entity<TsxSpaces>,
        cx: &mut VisualTestContext,
        expected_text: &str,
        expected_dirty: bool,
        expected_conflicted: bool,
    ) {
        board.read_with(cx, |board, cx| {
            let source = board.source.as_ref().expect("source editor is open");
            assert_eq!(source.editor.read(cx).value().as_ref(), expected_text);
            assert_eq!(source.dirty, expected_dirty);
            assert_eq!(source.conflicted, expected_conflicted);
        });
    }

    fn editor_revision(board: &Entity<TsxSpaces>, cx: &mut VisualTestContext) -> u64 {
        board.read_with(cx, |board, _| {
            board
                .source
                .as_ref()
                .expect("source editor is open")
                .editor_revision
        })
    }

    fn dirty_editor(
        cx: &mut TestAppContext,
    ) -> (tempfile::TempDir, Entity<TsxSpaces>, &mut VisualTestContext) {
        let root = tempfile::tempdir().unwrap();
        let draft = Drafts::of(&Paths::beside(&root.path().join("config.json")))
            .create(
                &Name::parse("retained-editor").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let path = RelPath::parse("App.tsx").unwrap();
        let revision = draft.read(&path).unwrap();
        let (board, cx) = mount_editor(
            cx,
            EditorFixture {
                draft,
                config_file: None,
                path,
                text: "retained local edits".into(),
                revision,
                dirty: true,
                conflicted: true,
            },
        );
        (root, board, cx)
    }

    #[test]
    fn queued_desktop_tools_recheck_live_developer_mode_before_work() {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("config.json");
        let paths = Paths::beside(&config);
        let draft = Drafts::of(&paths)
            .create(
                &Name::parse("queued-tool").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let tools: [fn(&Draft, &std::path::Path) -> crate::toolchain::Outcome; 2] =
            [super::desktop_test, super::desktop_build];
        for tool in tools {
            std::fs::write(
                &config,
                r#"{"tsxSpaces":{"settings":{"developerMode":true}}}"#,
            )
            .unwrap();
            assert!(super::check_developer_mode(&config).is_ok());
            let lock = draft.lock_name().unwrap();
            std::thread::scope(|scope| {
                let task = scope.spawn(|| tool(&draft, &config));
                std::fs::write(
                    &config,
                    r#"{"tsxSpaces":{"settings":{"developerMode":false}}}"#,
                )
                .unwrap();
                drop(lock);
                let outcome = task.join().unwrap();
                assert!(!outcome.passed);
                assert!(outcome.output.contains("Developer Mode is off"));
            });
        }
    }

    #[gpui_kit::test]
    fn discarding_a_missing_file_does_not_resurrect_an_unsavable_buffer(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, board, cx) = dirty_editor(cx);
        board.update_in(cx, |board, window, cx| {
            let draft = board.selected_draft().unwrap();
            std::fs::remove_file(draft.dir.join("App.tsx")).unwrap();
            assert!(!board.save(window, cx));
            board.confirm_recreate_source(window, cx);
        });
        cx.simulate_prompt_answer("Discard edits");
        cx.run_until_parked();
        board.update_in(cx, |board, window, cx| {
            let editor = board.source.as_ref().unwrap().editor.clone();
            editor.update(cx, |editor, cx| {
                editor.replace_all("late input", window, cx);
            });
            let source = board.source.as_ref().unwrap();
            assert!(source.open.is_none());
            assert!(!source.dirty);
            assert!(board.save(window, cx));
            board.open_file(RelPath::parse(MANIFEST).unwrap(), window, cx);
            let source = board.source.as_ref().unwrap();
            assert_eq!(source.open, Some(RelPath::parse(MANIFEST).unwrap()));
            assert!(!source.dirty);
        });
    }

    #[gpui_kit::test]
    fn pending_deletion_blocks_watcher_restart_without_dropping_the_editor(
        cx: &mut TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        let (_root, board, cx) = dirty_editor(cx);
        board.update_in(cx, |board, window, cx| {
            let owner = DraftOwner::of(board.selected_draft().unwrap());
            board.deleting_drafts.push(owner.clone());
            board.launch_error = Some("fixture marker".into());
            board.restart(window, cx);
            assert_eq!(board.launch_error.as_deref(), Some("fixture marker"));
            board.finish_delete(&owner, Err("fixture delete refused".into()), window, cx);
            assert!(board.deleting_drafts.is_empty());
            board.restart(window, cx);
            assert!(board.launch_error.is_none());
        });
        assert_source(&board, cx, "retained local edits", true, true);
    }

    #[gpui_kit::test]
    fn source_operations_reject_a_different_install_with_the_same_name(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, board, cx) = dirty_editor(cx);
        board.update_in(cx, |board, window, cx| {
            let original = board.drafts[0].clone();
            board.drafts[0].identity.install = "different-install".into();
            let path = RelPath::parse("App.tsx").unwrap();
            let disk = original.read(&path).unwrap();
            assert!(board.file_text(&path).is_err());
            assert!(!board.save(window, cx));
            assert_eq!(original.read(&path).unwrap(), disk);
            let source = board.source.as_mut().unwrap();
            source.conflicted = true;
            super::recovery::reload_conflicted_source(
                board,
                super::ReloadTarget {
                    name: original.name,
                    install: "different-install".into(),
                    path,
                    editor_revision: 0,
                },
                "replacement text",
                window,
                cx,
            );
        });
        assert_source(&board, cx, "retained local edits", true, true);
    }

    #[gpui_kit::test]
    fn retained_source_restores_only_to_its_original_install(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, board, cx) = dirty_editor(cx);
        board.update_in(cx, |board, _, _| {
            let original = board.drafts[0].clone();
            board.drafts[0].identity.install = "different-install".into();
            crate::studio::reconcile_source(board);
            assert!(board.source.is_none());
            assert!(board.selected_draft.is_none());
            assert_eq!(board.recovery_source.len(), 1);
            board.selected_draft = Some(original.name.clone());
            crate::studio::reconcile_source(board);
            assert!(board.source.is_none());
            board.drafts[0] = original;
            crate::studio::reconcile_source(board);
            assert!(board.recovery_source.is_empty());
        });
        assert_source(&board, cx, "retained local edits", true, true);
    }

    #[gpui_kit::test]
    fn retained_edits_can_be_copied_without_any_installed_draft(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, board, cx) = dirty_editor(cx);
        let id = board.update_in(cx, |board, _, _| {
            let id = format!("tsx-retained-{}-copy", board.drafts[0].identity.install);
            board.drafts.clear();
            crate::studio::reconcile_source(board);
            assert!(board.source.is_none());
            assert!(board.selected_draft.is_none());
            id
        });
        cx.update(|window, cx| {
            window.render_frame(cx);
            window.click(id, cx);
            assert_eq!(
                cx.read_from_clipboard().and_then(|item| item.text()),
                Some("retained local edits".into())
            );
        });
        board.read_with(cx, |board, _| {
            assert_eq!(board.recovery_source.len(), 1);
            assert!(board.recovery_source[0].dirty);
        });
    }

    #[gpui_kit::test]
    fn retained_source_never_replaces_an_active_editor_and_remains_copyable(
        cx: &mut TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        let (_root, board, cx) = dirty_editor(cx);
        board.update_in(cx, |board, window, cx| {
            let original = board.drafts[0].clone();
            board.drafts.clear();
            crate::studio::reconcile_source(board);
            assert_eq!(board.recovery_source.len(), 1);
            board.drafts.push(original.clone());
            board.selected_draft = Some(original.name);
            board.open_source(window, cx);
            assert!(board.recovery_source.is_empty());
            let mut retained = board.source.take().unwrap();
            let Owner::Draft(owner) = &mut retained.owner else {
                panic!("draft source");
            };
            owner.install = "unavailable-install".into();
            board.recovery_source.push(retained);
            board.open_source(window, cx);
            let editor = board.source.as_ref().unwrap().editor.clone();
            editor.update(cx, |editor, cx| {
                editor.replace_all("active editor edits", window, cx);
            });
            crate::studio::reconcile_source(board);
            assert_eq!(board.recovery_source.len(), 1);
        });
        assert_source(&board, cx, "active editor edits", true, false);
        cx.update(|window, cx| {
            window.render_frame(cx);
            window.click("tsx-retained-unavailable-install-copy", cx);
            assert_eq!(
                cx.read_from_clipboard().and_then(|item| item.text()),
                Some("retained local edits".into())
            );
        });
        assert_source(&board, cx, "active editor edits", true, false);
    }

    #[gpui_kit::test]
    fn several_retained_buffers_remain_copyable_in_a_narrow_pane(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, board, cx) = dirty_editor(cx);
        board.update_in(cx, |board, window, cx| {
            board.navigator = false;
            for index in 0..6 {
                let mut source = board.source.take().unwrap();
                let Owner::Draft(owner) = &mut source.owner else {
                    panic!("draft source");
                };
                owner.install = format!("retained-{index}");
                source.editor.update(cx, |editor, cx| {
                    editor.set_value(format!("edits {index}"), window, cx);
                });
                source.dirty = true;
                board.recovery_source.push(source);
                board.open_source(window, cx);
            }
            board.drafts.clear();
            crate::studio::reconcile_source(board);
            assert_eq!(board.recovery_source.len(), 6);
        });
        let handle = cx.update(|window, _| window.window_handle());
        cx.simulate_window_resize(handle, size(px(360.), px(600.)));
        cx.update(|window, cx| {
            window.render_frame(cx);
            let viewport = window.find("tsx-retained-sources").bounds();
            assert!(viewport.size.height > px(0.));
            assert!(viewport.size.height < px(300.));
            let first = window.find("tsx-retained-retained-0-copy");
            assert!(first.visible());
            assert!(first.bounds().left() >= viewport.left());
            assert!(first.bounds().right() <= viewport.right());
            assert!(first.bounds().top() >= viewport.top());
            assert!(first.bounds().bottom() <= viewport.bottom());
            window.click("tsx-retained-retained-0-copy", cx);
            assert_eq!(
                cx.read_from_clipboard().and_then(|item| item.text()),
                Some("edits 0".into())
            );
            window.scroll(
                "tsx-retained-sources",
                ScrollDelta::Pixels(point(px(0.), px(-10000.))),
                cx,
            );
            let copy = window.find("tsx-retained-retained-5-copy");
            assert!(copy.visible());
            assert!(copy.bounds().left() >= viewport.left());
            assert!(copy.bounds().right() <= viewport.right());
            assert!(copy.bounds().top() >= viewport.top());
            assert!(copy.bounds().bottom() <= viewport.bottom());
            window.click("tsx-retained-retained-5-copy", cx);
            assert_eq!(
                cx.read_from_clipboard().and_then(|item| item.text()),
                Some("edits 5".into())
            );
        });
    }

    #[gpui_kit::test]
    fn confirmed_reload_rejects_a_changed_editor_revision_and_accepts_the_current_one(
        cx: &mut TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        let root = tempfile::tempdir().unwrap();
        let paths = Paths::beside(&root.path().join("config.json"));
        let draft = Drafts::of(&paths)
            .create(
                &Name::parse("reload-test").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let path = RelPath::parse("App.tsx").unwrap();
        draft.write(&path, "disk revision").unwrap();
        let (board, cx) = mount_editor(
            cx,
            EditorFixture {
                draft,
                config_file: None,
                path,
                text: "opened revision".into(),
                revision: "opened revision".into(),
                dirty: true,
                conflicted: true,
            },
        );

        board.update_in(cx, |board, window, cx| {
            board.confirm_reload_source(window, cx)
        });
        board.update_in(cx, |board, window, cx| {
            let editor = board
                .source
                .as_ref()
                .expect("source editor is open")
                .editor
                .clone();
            editor.update(cx, |editor, cx| {
                editor.replace_all("newer local edits", window, cx);
            });
        });
        assert!(editor_revision(&board, cx) > 0);
        cx.simulate_prompt_answer("Reload from disk");
        cx.run_until_parked();
        assert_source(&board, cx, "newer local edits", true, true);

        board.update_in(cx, |board, window, cx| {
            board.confirm_reload_source(window, cx)
        });
        cx.simulate_prompt_answer("Reload from disk");
        cx.run_until_parked();
        assert_source(&board, cx, "disk revision", false, false);
    }

    #[gpui_kit::test]
    fn a_deleted_file_keeps_dirty_edits_until_recreation_is_confirmed(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let root = tempfile::tempdir().unwrap();
        let paths = Paths::beside(&root.path().join("config.json"));
        let draft = Drafts::of(&paths)
            .create(
                &Name::parse("deleted-file").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let path = RelPath::parse("App.tsx").unwrap();
        let revision = draft.read(&path).unwrap();
        std::fs::remove_file(draft.dir.join("App.tsx")).unwrap();
        let (board, cx) = mount_editor(
            cx,
            EditorFixture {
                draft: draft.clone(),
                config_file: None,
                path: path.clone(),
                text: "local recovery".into(),
                revision,
                dirty: true,
                conflicted: false,
            },
        );

        board.update_in(cx, |board, window, cx| {
            assert!(!board.save(window, cx));
        });
        assert_source(&board, cx, "local recovery", true, false);
        board.read_with(cx, |board, _| {
            assert!(board.source.as_ref().unwrap().missing);
        });

        board.update_in(cx, |board, window, cx| {
            board.confirm_recreate_source(window, cx);
        });
        cx.simulate_prompt_answer("Recreate file");
        cx.run_until_parked();

        assert_eq!(draft.read(&path).unwrap(), "local recovery");
        assert_source(&board, cx, "local recovery", false, false);
        board.read_with(cx, |board, _| {
            assert!(!board.source.as_ref().unwrap().missing);
        });
    }

    #[gpui_kit::test]
    fn completing_a_draft_delete_preserves_the_other_drafts_dirty_editor(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let root = tempfile::tempdir().unwrap();
        let config_file = root.path().join("config.json");
        std::fs::write(
            &config_file,
            r#"{"tsxSpaces":{"settings":{"developerMode":true}}}"#,
        )
        .unwrap();
        let drafts = Drafts::of(&Paths::beside(&config_file));
        let create = |name| {
            drafts
                .create(
                    &Name::parse(name).unwrap(),
                    Origin::Template(Template::Minimal),
                )
                .unwrap()
        };
        let deleted = create("delete-me");
        let kept = create("keep-me");
        let path = RelPath::parse("App.tsx").unwrap();
        let revision = deleted.read(&path).unwrap();
        let (board, cx) = mount_editor(
            cx,
            EditorFixture {
                draft: deleted.clone(),
                config_file: Some(config_file),
                path,
                text: revision.clone(),
                revision,
                dirty: false,
                conflicted: false,
            },
        );
        board.update_in(cx, |board, window, cx| {
            board.drafts.push(kept.clone());
            board.delete_draft(window, cx);
            board.select_draft(kept.name.clone(), window, cx);
            let editor = board.source.as_ref().unwrap().editor.clone();
            editor.update(cx, |editor, cx| {
                editor.replace_all("keep these edits", window, cx);
            });
        });
        cx.simulate_prompt_answer("Delete");
        cx.run_until_parked();

        assert!(drafts.open(&deleted.name).is_err());
        assert_source(&board, cx, "keep these edits", true, false);
        board.read_with(cx, |board, _| {
            assert_eq!(board.selected_draft().unwrap().name, kept.name);
            assert!(!board.drafts.iter().any(|draft| draft.name == deleted.name));
        });
    }

    #[gpui_kit::test]
    fn save_reconciles_a_normalised_manifest(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let root = tempfile::tempdir().unwrap();
        let config_file = root.path().join("config.json");
        let paths = Paths::beside(&config_file);
        let draft = Drafts::of(&paths)
            .create(
                &Name::parse("save-test").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let manifest = RelPath::parse(MANIFEST).unwrap();
        let original = draft.read(&manifest).unwrap();
        let (board, cx) = mount_editor(
            cx,
            EditorFixture {
                draft,
                config_file: Some(config_file),
                path: manifest,
                text: r#"{"id":"wrong","name":"save-test"}"#.into(),
                revision: original,
                dirty: true,
                conflicted: false,
            },
        );

        board.update_in(cx, |board, window, cx| {
            assert!(board.save(window, cx));
        });
        let saved_manifest = board.read_with(cx, |board, cx| {
            board
                .source
                .as_ref()
                .expect("source editor is open")
                .editor
                .read(cx)
                .value()
                .to_string()
        });
        let disk_manifest = board.read_with(cx, |board, _| {
            board
                .selected_draft()
                .expect("draft is selected")
                .read(&RelPath::parse(MANIFEST).unwrap())
                .unwrap()
        });
        assert_eq!(saved_manifest, disk_manifest);
        assert!(!saved_manifest.contains(r#""id": "wrong""#));
        assert_source(&board, cx, &disk_manifest, false, false);
    }

    #[gpui_kit::test]
    fn save_does_not_reset_an_unchanged_plain_text_buffer(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let root = tempfile::tempdir().unwrap();
        let paths = Paths::beside(&root.path().join("config.json"));
        let draft = Drafts::of(&paths)
            .create(
                &Name::parse("plain-save-test").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let path = RelPath::parse("App.tsx").unwrap();
        let revision = draft.read(&path).unwrap();
        let (board, cx) = mount_editor(
            cx,
            EditorFixture {
                draft,
                config_file: None,
                path,
                text: "plain text update".into(),
                revision,
                dirty: true,
                conflicted: false,
            },
        );
        let revision_before_save = editor_revision(&board, cx);
        board.update_in(cx, |board, window, cx| {
            assert!(board.save(window, cx));
        });
        assert_eq!(editor_revision(&board, cx), revision_before_save);
        assert_source(&board, cx, "plain text update", false, false);
    }
}
