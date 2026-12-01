//! The Output panel's logs, and the watch that reloads a running draft
//! when it is built again.

use gpui_kit::component::input::EditorState;
use gpui_kit::{AppContext as _, Context, Window};

use super::{Output, RELOAD_POLL};
use crate::drafts::Draft;
use crate::toolchain::{self, Log};
use crate::{ManifestRefresh, ManifestRefreshState, RefreshResult, TsxSpaces};

const MANIFEST_REVISION_HEX_LENGTH: usize = 64;

// qual:allow(coupling, oi) reason: "One file per concern of the TSX Space's studio; this one owns the Output panel and the build watch."
impl TsxSpaces {
    pub(crate) fn finish_refresh(
        &mut self,
        generation: u64,
        result: RefreshResult,
        force: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.generation != generation {
            return;
        }
        if let Some(refresh) = &mut self.draft_watch.manifest_refresh
            && refresh.state == ManifestRefreshState::Pending(generation)
        {
            refresh.state = ManifestRefreshState::Accepted;
        }
        self.drafts = result.drafts;
        self.show(result.saved, result.packages, force, window, cx);
        if self.draft_watch.pending_restart.is_none() {
            self.draft_watch.manifest_refresh = None;
        }
    }

    pub(crate) fn reconcile_draft_watch(&mut self) {
        let selected = self
            .selected_draft()
            .map(super::DraftOwner::of)
            .filter(|owner| self.saved.developer_mode && !self.deleting_drafts.contains(owner));
        if self.draft_watch.pending_restart.as_ref() != selected.as_ref() {
            self.draft_watch.pending_restart = None;
        }
        if self
            .draft_watch
            .manifest_refresh
            .as_ref()
            .is_some_and(|refresh| Some(&refresh.owner) != selected.as_ref())
        {
            self.draft_watch.manifest_refresh = None;
        }
        if self
            .draft_watch
            .unavailable
            .as_ref()
            .is_some_and(|(app, install, _)| {
                !selected
                    .as_ref()
                    .is_some_and(|owner| owner.matches_runtime(app, install))
            })
        {
            self.draft_watch.unavailable = None;
        }
    }

    pub(crate) fn finish_draft_restart(&mut self) {
        self.draft_watch.pending_restart = None;
        if self
            .draft_watch
            .manifest_refresh
            .as_ref()
            .is_some_and(|refresh| refresh.state == ManifestRefreshState::Accepted)
        {
            self.draft_watch.manifest_refresh = None;
        }
    }

    /// Shows `log` of the selected draft in the Output panel.
    pub(crate) fn show_log(&mut self, log: Log, window: &mut Window, cx: &mut Context<Self>) {
        let text = self
            .selected_draft()
            .map(|draft| toolchain::read_log(draft, log))
            .unwrap_or_default();
        let output = self.output.get_or_insert_with(|| Output {
            log,
            view: cx.new(|cx| {
                let mut view = EditorState::new(window, cx)
                    .language("text")
                    .line_number(false);
                view.set_readonly(true, cx);
                view
            }),
        });
        output.log = log;
        let shown = if text.is_empty() {
            format!("No {} output yet.", log.title().to_lowercase())
        } else {
            text
        };
        output
            .view
            .update(cx, |view, cx| view.set_value(shown, window, cx));
        cx.notify();
    }

    pub(crate) fn output_log(&self) -> Log {
        self.output.as_ref().map_or(Log::Build, |output| output.log)
    }

    /// Checks the running draft for a newer build every second, while the
    /// Space shows, and reloads it; the runtime log follows too.
    pub(crate) fn watch_builds(window: &mut Window, cx: &mut Context<Self>) {
        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(RELOAD_POLL).await;
                let draft = this.update_in(cx, |this, _, _| {
                    (this.visible && this.working.is_none())
                        .then(|| this.selected_draft().cloned())
                        .flatten()
                });
                let draft = match draft {
                    Ok(Some(draft)) => draft,
                    Ok(None) => continue,
                    Err(_) => break,
                };
                let watched = draft.clone();
                let stamp = cx
                    .background_executor()
                    .spawn(async move { toolchain::watch_stamp(&watched) })
                    .await;
                let alive = this.update_in(cx, |this, window, cx| {
                    this.check_build(draft, stamp, window, cx)
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn check_build(
        &mut self,
        draft: Draft,
        stamp: toolchain::WatchStamp,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.reconcile_draft_watch();
        let selected = self.selected_draft().is_some_and(|selected| {
            selected.name == draft.name && selected.identity.install == draft.identity.install
        });
        if !selected || !self.visible || self.working.is_some() {
            return;
        }
        match stamp {
            toolchain::WatchStamp::Busy => {}
            toolchain::WatchStamp::Unavailable(reason) => {
                self.unavailable_draft(&draft, reason, window, cx);
            }
            toolchain::WatchStamp::Current(stamp) => {
                self.check_current_stamp(stamp, window, cx);
            }
        }
    }

    fn check_current_stamp(&mut self, stamp: String, window: &mut Window, cx: &mut Context<Self>) {
        self.reconcile_draft_watch();
        self.draft_watch.unavailable = None;
        if !self.inventory_manifest_current(&stamp) {
            self.refresh_manifest_stamp(&stamp, window, cx);
        } else if Some(stamp.as_str()) == self.draft_stamp.as_deref()
            && self.draft_watch.pending_restart.is_none()
        {
            self.refresh_runtime_log(window, cx);
        } else {
            self.restart_for_build(window, cx);
        }
    }

    fn inventory_manifest_current(&self, stamp: &str) -> bool {
        self.selected_draft().is_none_or(|draft| {
            manifest_revision(stamp)
                .is_some_and(|revision| draft.manifest_revision.as_deref() == Some(revision))
        })
    }

    fn refresh_runtime_log(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.output_shown && self.output_log() == Log::Runtime {
            self.show_log(Log::Runtime, window, cx);
        }
    }

    fn refresh_manifest_stamp(&mut self, stamp: &str, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(draft), Some(revision), Some(_)) = (
            self.selected_draft(),
            manifest_revision(stamp),
            &self.config_file,
        ) else {
            return;
        };
        let owner = super::DraftOwner::of(draft);
        if let Some(refresh) = &self.draft_watch.manifest_refresh
            && refresh.owner == owner
            && refresh.revision == revision
        {
            if refresh.state == ManifestRefreshState::Accepted {
                self.restart_for_build(window, cx);
            }
            return;
        }
        self.draft_watch.manifest_refresh = Some(ManifestRefresh {
            owner,
            revision: revision.to_owned(),
            state: ManifestRefreshState::Pending(self.generation),
        });
        if self.draft_stamp.as_deref() != Some(stamp) {
            self.launch_error = None;
            self.stop_runtime(cx);
        }
        self.refresh(false, window, cx);
    }

    fn restart_for_build(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.restart(window, cx);
        self.show_log(self.output_log(), window, cx);
    }

    fn unavailable_draft(
        &mut self,
        draft: &Draft,
        reason: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = (
            draft.identity.app_id.clone(),
            draft.identity.install.clone(),
            reason,
        );
        let first = self.draft_watch.unavailable.as_ref() != Some(&key);
        self.draft_watch.unavailable = Some(key);
        let running = self.running.as_ref().is_some_and(|running| {
            running.app_id == draft.identity.app_id && running.install == draft.identity.install
        });
        if running {
            if let Some(running) = self.running.take() {
                running.stop(cx);
            }
            cx.notify();
        }
        if first {
            self.refresh(false, window, cx);
        }
    }
}

/// The manifest hash is the first field of a watch stamp.
fn manifest_revision(stamp: &str) -> Option<&str> {
    let revision = stamp.split(':').next()?;
    (revision.len() == MANIFEST_REVISION_HEX_LENGTH).then_some(revision)
}

#[cfg(test)]
mod tests {
    use super::manifest_revision;
    use crate::drafts::{Draft, Drafts, Name, Origin, Template};
    use crate::store::Paths;
    use crate::toolchain::{self, WatchStamp};
    use crate::{ManifestRefreshState, RefreshResult, TsxSpaces};
    use gpui_kit::{Entity, TestAppContext, VisualTestContext};

    #[test]
    fn watch_stamps_expose_and_compare_the_manifest_revision() {
        let previous = "a".repeat(64);
        let current = "b".repeat(64);
        let previous_stamp = format!("{previous}:bundle:log:status");
        let current_stamp = format!("{current}:bundle:log:status");

        assert_eq!(manifest_revision(&previous_stamp), Some(previous.as_str()));
        assert_eq!(manifest_revision(&current_stamp), Some(current.as_str()));
        assert_ne!(
            manifest_revision(&previous_stamp),
            manifest_revision(&current_stamp)
        );
        assert_eq!(manifest_revision("unavailable"), None);
    }

    #[gpui_kit::test]
    fn an_unchanged_build_stamp_keeps_the_launch_error(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (board, cx) = cx.add_window_view(|_, cx| TsxSpaces::empty(cx));
        board.update_in(cx, |board, window, cx| {
            let stamp = "unchanged build".to_owned();
            board.draft_stamp = Some(stamp.clone());
            board.launch_error = Some("Could not open draft.".into());
            board.output_shown = false;

            board.check_current_stamp(stamp, window, cx);

            assert_eq!(board.launch_error.as_deref(), Some("Could not open draft."));
        });
    }

    fn watcher(
        cx: &mut TestAppContext,
    ) -> (
        tempfile::TempDir,
        Draft,
        Entity<TsxSpaces>,
        &mut VisualTestContext,
    ) {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("config.json");
        std::fs::write(
            &config,
            r#"{"tsxSpaces":{"settings":{"developerMode":true}}}"#,
        )
        .unwrap();
        let draft = Drafts::of(&Paths::beside(&config))
            .create(
                &Name::parse("watcher-fixture").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let selected = draft.clone();
        let (board, cx) = cx.add_window_view(move |_, cx| {
            let mut board = TsxSpaces::empty(cx);
            board.config_file = Some(config);
            board.saved.developer_mode = true;
            board.visible = true;
            board.output_shown = false;
            board.packages = Some(Vec::new());
            board.drafts = vec![selected.clone()];
            board.selected_draft = Some(selected.name);
            board
        });
        (root, draft, board, cx)
    }

    fn observed_stamp(draft: &Draft) -> String {
        match toolchain::watch_stamp(draft) {
            WatchStamp::Current(stamp) => stamp,
            WatchStamp::Busy => panic!("fixture is not busy"),
            WatchStamp::Unavailable(reason) => panic!("{reason}"),
        }
    }

    #[gpui_kit::test]
    fn queued_watcher_rereads_developer_mode_before_restarting(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (root, draft, board, cx) = watcher(cx);
        let stamp = observed_stamp(&draft);
        std::fs::write(
            root.path().join("config.json"),
            r#"{"tsxSpaces":{"settings":{"developerMode":false}}}"#,
        )
        .unwrap();
        board.update_in(cx, |board, window, cx| {
            let checkpoint = format!("{}:previous", stamp.split(':').next().unwrap());
            board.draft_stamp = Some(checkpoint.clone());
            board.check_build(draft, WatchStamp::Current(stamp), window, cx);
            assert!(!board.saved.developer_mode);
            assert!(board.selected_draft.is_none());
            assert!(board.running.is_none());
            assert_eq!(board.draft_stamp, Some(checkpoint));
        });
    }

    #[gpui_kit::test]
    fn settings_reread_updates_mode_and_grants_in_one_snapshot(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, draft, board, cx) = watcher(cx);
        board.update_in(cx, |board, _, cx| {
            let mut identity = draft.identity;
            identity.declared = vec![subspace_tsx_system::Tier::Metrics];
            board.saved.permissions.insert(
                identity.grant_key(subspace_tsx_system::Tier::Metrics),
                serde_json::Value::Bool(true),
            );
            assert_eq!(
                identity.granted(&board.saved),
                [subspace_tsx_system::Tier::Metrics]
            );
            let saved = board.fresh_draft_settings(cx);
            assert!(saved.developer_mode);
            assert!(identity.granted(&saved).is_empty());
            assert_eq!(board.saved, saved);
        });
    }

    #[gpui_kit::test]
    fn a_lock_race_preserves_the_checkpoint_and_retries_both_watch_paths(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, draft, board, cx) = watcher(cx);
        let stamp = observed_stamp(&draft);
        for manifest in [stamp.split(':').next().unwrap().to_owned(), "a".repeat(64)] {
            let stale_inventory = manifest != stamp.split(':').next().unwrap();
            let checkpoint = format!("{manifest}:previous");
            let lock = draft.lock_name().unwrap();
            board.update_in(cx, |board, window, cx| {
                board.draft_stamp = Some(checkpoint.clone());
                if stale_inventory {
                    board.drafts[0].manifest_revision = None;
                }
                board.check_build(
                    draft.clone(),
                    WatchStamp::Current(stamp.clone()),
                    window,
                    cx,
                );
                assert_eq!(board.draft_stamp.as_deref(), Some(checkpoint.as_str()));
            });
            cx.run_until_parked();
            board.read_with(cx, |board, _| {
                assert_eq!(board.draft_stamp.as_deref(), Some(checkpoint.as_str()));
            });
            drop(lock);
            board.update_in(cx, |board, window, cx| {
                board.check_build(
                    draft.clone(),
                    WatchStamp::Current(stamp.clone()),
                    window,
                    cx,
                );
            });
            cx.run_until_parked();
            board.read_with(cx, |board, _| {
                assert_eq!(board.draft_stamp.as_deref(), Some(stamp.as_str()));
            });
        }
    }

    #[gpui_kit::test]
    fn an_unchanged_stamp_retries_a_restart_deferred_by_the_name_lock(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, draft, board, cx) = watcher(cx);
        let stamp = observed_stamp(&draft);
        let lock = draft.lock_name().unwrap();
        board.update_in(cx, |board, window, cx| {
            board.draft_stamp = Some(stamp.clone());
            board.launch_error = Some("previous launch error".into());
            board.restart(window, cx);
            assert!(
                board
                    .draft_watch
                    .pending_restart
                    .as_ref()
                    .unwrap()
                    .matches(&draft)
            );
            board.check_build(
                draft.clone(),
                WatchStamp::Current(stamp.clone()),
                window,
                cx,
            );
            assert_eq!(board.launch_error.as_deref(), Some("previous launch error"));
            assert_eq!(board.draft_stamp.as_deref(), Some(stamp.as_str()));
        });
        drop(lock);
        board.update_in(cx, |board, window, cx| {
            board.check_build(draft, WatchStamp::Current(stamp.clone()), window, cx);
            assert!(board.draft_watch.pending_restart.is_none());
            // The retry reached build validation, rather than merely following runtime logs.
            assert!(board.launch_error.is_none());
            assert_eq!(board.draft_stamp.as_deref(), Some(stamp.as_str()));
        });
    }

    #[gpui_kit::test]
    fn manifest_polls_coalesce_until_acceptance_and_then_retry_a_busy_restart(
        cx: &mut TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        let (_root, draft, board, cx) = watcher(cx);
        let stamp = observed_stamp(&draft);
        let lock = draft.lock_name().unwrap();
        let generation = board.update_in(cx, |board, window, cx| {
            board.drafts[0].manifest_revision = None;
            board.check_current_stamp(stamp.clone(), window, cx);
            let generation = board.generation;
            // Deliberately withhold async completion while subsequent poll results arrive.
            for _ in 0..10 {
                board.check_current_stamp(stamp.clone(), window, cx);
                assert_eq!(board.generation, generation);
            }
            // An explicit settings refresh may supersede it; polling must follow that request.
            board.refresh(false, window, cx);
            let accepted_generation = board.generation;
            board.check_current_stamp(stamp.clone(), window, cx);
            assert_eq!(board.generation, accepted_generation);
            board.finish_refresh(
                generation,
                RefreshResult {
                    saved: Default::default(),
                    packages: Vec::new(),
                    drafts: Vec::new(),
                },
                false,
                window,
                cx,
            );
            assert!(board.saved.developer_mode);
            assert!(
                matches!(board.draft_watch.manifest_refresh.as_ref().unwrap().state,
                ManifestRefreshState::Pending(value) if value == accepted_generation)
            );
            accepted_generation
        });
        cx.run_until_parked();
        board.update_in(cx, |board, window, cx| {
            assert!(board.draft_watch.pending_restart.is_some());
            assert!(
                board.draft_watch.manifest_refresh.as_ref().unwrap().state
                    == ManifestRefreshState::Accepted
            );
            board.check_current_stamp(stamp.clone(), window, cx);
            assert_eq!(board.generation, generation);
        });
        drop(lock);
        board.update_in(cx, |board, window, cx| {
            board.check_current_stamp(stamp.clone(), window, cx);
            assert!(board.draft_watch.pending_restart.is_none());
            assert!(board.draft_watch.manifest_refresh.is_none());
            assert_eq!(board.draft_stamp.as_deref(), Some(stamp.as_str()));
            assert_eq!(board.generation, generation);
        });
    }

    #[gpui_kit::test]
    fn a_replaced_install_or_disabled_mode_cancels_deferred_watch_work(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_root, draft, board, cx) = watcher(cx);
        let stamp = observed_stamp(&draft);
        let lock = draft.lock_name().unwrap();
        board.update_in(cx, |board, window, cx| {
            board.drafts[0].manifest_revision = None;
            board.check_current_stamp(stamp.clone(), window, cx);
            board.restart(window, cx);
            assert!(board.draft_watch.pending_restart.is_some());
            assert!(board.draft_watch.manifest_refresh.is_some());
            board.drafts[0].identity.install = "replacement-install".into();
            board.reconcile_draft_watch();
            assert!(board.draft_watch.pending_restart.is_none());
            assert!(board.draft_watch.manifest_refresh.is_none());
            board.drafts[0] = draft.clone();
            board.check_current_stamp(stamp, window, cx);
            board.restart(window, cx);
            std::fs::write(
                board.config_file.as_ref().unwrap(),
                r#"{"tsxSpaces":{"settings":{"developerMode":false}}}"#,
            )
            .unwrap();
            board.apply_draft_settings(Default::default(), cx);
            assert!(board.draft_watch.pending_restart.is_none());
            assert!(board.draft_watch.manifest_refresh.is_none());
            assert!(board.selected_draft.is_none());
        });
        drop(lock);
        cx.run_until_parked();
        board.read_with(cx, |board, _| {
            assert!(!board.saved.developer_mode);
            assert!(board.draft_watch.pending_restart.is_none());
            assert!(board.draft_watch.manifest_refresh.is_none());
        });
    }

    #[gpui_kit::test]
    fn stale_inventory_refreshes_even_when_the_live_build_stamp_is_unchanged(
        cx: &mut TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        let (root, draft, board, cx) = watcher(cx);
        let stale = board.read_with(cx, |board, _| RefreshResult {
            saved: board.saved.clone(),
            packages: board.packages.clone().unwrap(),
            drafts: board.drafts.clone(),
        });
        draft
            .write(
                &crate::drafts::RelPath::parse(crate::drafts::MANIFEST).unwrap(),
                r#"{"name":"Updated fixture","capabilities":{"host":["subspace.system.metrics"]}}"#,
            )
            .unwrap();
        let stamp = observed_stamp(&draft);
        let paths = Paths::beside(&root.path().join("config.json"));
        crate::fields::write_inventory(&paths, &stale.packages, &stale.drafts);
        board.update_in(cx, |board, window, cx| {
            // The scan finished before the edit; accepting it restarts against the live build.
            board.finish_refresh(board.generation, stale, false, window, cx);
            assert_eq!(board.draft_stamp.as_deref(), Some(stamp.as_str()));
            assert_ne!(board.selected_draft().unwrap().title, "Updated fixture");
            board.launch_error = Some("Current build could not be opened".into());
            board.check_build(
                draft.clone(),
                WatchStamp::Current(stamp.clone()),
                window,
                cx,
            );
            assert_eq!(
                board.launch_error.as_deref(),
                Some("Current build could not be opened")
            );
            let generation = board.generation;
            for _ in 0..5 {
                board.check_build(
                    draft.clone(),
                    WatchStamp::Current(stamp.clone()),
                    window,
                    cx,
                );
                assert_eq!(board.generation, generation);
            }
        });
        cx.run_until_parked();
        board.read_with(cx, |board, _| {
            let draft = board.selected_draft().unwrap();
            assert_eq!(draft.title, "Updated fixture");
            assert_eq!(
                draft.identity.declared,
                [subspace_tsx_system::Tier::Metrics]
            );
            assert!(board.inventory_manifest_current(&stamp));
            assert_eq!(board.draft_stamp.as_deref(), Some(stamp.as_str()));
        });
        assert_updated_inventory(&paths);
    }

    fn assert_updated_inventory(paths: &Paths) {
        let inventory: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(paths.inventory()).unwrap()).unwrap();
        assert_eq!(inventory[0]["name"], "Updated fixture");
        assert_eq!(
            inventory[0]["declared"],
            serde_json::json!(["subspace.system.metrics"])
        );
    }
}
