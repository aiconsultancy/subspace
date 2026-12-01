//! Developer mode's studio: a draft's or a signed package's source in a code
//! editor, the draft actions (New, Fork, Save, Test, Run, Delete) and the
//! Output panel with the last build, test and runtime output. A signed
//! package's source is read-only; only a draft's files are saved.

use std::time::Duration;

use gpui_kit::component::input::EditorState;
use gpui_kit::{Context, Entity, Window};

use crate::TsxSpaces;
use crate::drafts::{self, Draft, Name, RelPath, RevisionError};
use crate::toolchain::Log;

mod actions;
mod editor;

pub(crate) use editor::{DraftOwner, Owner, Source};
pub(super) use editor::{
    code_editor, package_files, preferred_file, reconcile_package_source, reconcile_source,
};
mod output;

/// How often a running draft is checked for a newer build.
const RELOAD_POLL: Duration = Duration::from_secs(1);

/// What the pane shows: the panel itself, or its source.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tab {
    Panel,
    Source,
}

/// The Output panel: which log shows, in a read-only editor.
pub(crate) struct Output {
    pub(crate) log: Log,
    pub(crate) view: Entity<EditorState>,
}

// qual:allow(coupling, oi) reason: "One file per concern of the TSX Space; this one owns the studio's source editor."
impl TsxSpaces {
    pub(crate) fn source_draft(&self) -> Option<&Draft> {
        let Owner::Draft(owner) = &self.source.as_ref()?.owner else {
            return None;
        };
        self.drafts.iter().find(|draft| owner.matches(draft))
    }

    pub(crate) fn selected_draft(&self) -> Option<&Draft> {
        let name = self.selected_draft.as_ref()?;
        self.drafts.iter().find(|draft| &draft.name == name)
    }

    pub(crate) fn select_draft(&mut self, name: Name, window: &mut Window, cx: &mut Context<Self>) {
        if self.working == Some(Log::Build) {
            return;
        }
        if self.selected_draft.as_ref() != Some(&name) {
            if !self.save(window, cx) {
                return;
            }
            self.selected = None;
            self.selected_draft = Some(name);
            self.source = None;
            reconcile_source(self);
            self.restart(window, cx);
            if self.tab == Tab::Source {
                self.open_source(window, cx);
            }
            self.show_log(self.output_log(), window, cx);
        }
    }

    pub(crate) fn set_tab(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        self.tab = tab;
        if tab == Tab::Source && self.source.is_none() {
            self.open_source(window, cx);
        }
        cx.notify();
    }

    /// Loads the selected draft's or package's file list and its first file.
    pub(crate) fn open_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        reconcile_source(self);
        if self.source.as_ref().is_some_and(|source| source.dirty) {
            return;
        }
        let editor = self
            .source
            .take()
            .map_or_else(|| code_editor(window, cx), |s| s.editor);
        let loaded = match (self.selected_draft(), self.selected_package()) {
            (Some(draft), _) => draft
                .require_current()
                .and_then(|()| draft.files())
                .map(|files| {
                    (
                        Owner::Draft(DraftOwner::of(draft)),
                        files.into_iter().map(|f| f.path).collect(),
                        Vec::new(),
                    )
                }),
            (None, Some(package)) => package_files(package).map(|(owner, files)| {
                (
                    Owner::Package(owner),
                    files.iter().map(|(path, _)| path.clone()).collect(),
                    files,
                )
            }),
            (None, None) => return,
        };
        let (owner, files, package_files, error) = match loaded {
            Ok((owner, files, package_files)) => (owner, files, package_files, None),
            Err(reason) => (Owner::Unavailable, Vec::new(), Vec::new(), Some(reason)),
        };
        let source = Source {
            owner,
            files,
            open: None,
            editor,
            revision: None,
            editor_revision: 0,
            package_files,
            dirty: false,
            error,
            conflicted: false,
            missing: false,
        };
        let first = preferred_file(&source.files);
        if first.is_none() {
            source.editor.update(cx, |editor, cx| {
                editor.set_value(String::new(), window, cx);
                editor.set_readonly(true, cx);
            });
        }
        self.source = Some(source);
        if let Some(first) = first {
            self.open_file(first, window, cx);
        }
        cx.notify();
    }

    /// Opens `path` in the editor. Unsaved changes to a draft file are
    /// saved first, so switching files never loses them.
    pub(crate) fn open_file(&mut self, path: RelPath, window: &mut Window, cx: &mut Context<Self>) {
        if self.source.as_ref().is_some_and(|source| source.dirty) && !self.save(window, cx) {
            return;
        }
        let text = self.file_text(&path);
        let Some(source) = &mut self.source else {
            return;
        };
        let read_only = source.read_only();
        match text {
            Ok(text) => {
                source.editor.update(cx, |editor, cx| {
                    editor.set_highlighter(path.language(), cx);
                    editor.set_value(text.clone(), window, cx);
                    editor.set_readonly(read_only, cx);
                });
                source.open = Some(path);
                source.revision = (!read_only).then_some(text);
                source.error = None;
                source.dirty = false;
                source.conflicted = false;
                source.missing = false;
            }
            Err(reason) => {
                source.error = Some(reason);
                source.missing = false;
            }
        }
        cx.notify();
    }

    fn file_text(&self, path: &RelPath) -> Result<String, String> {
        let source = self.source.as_ref().ok_or("Nothing is open.")?;
        match &source.owner {
            Owner::Draft(_) => self
                .source_draft()
                .ok_or("The original draft install is gone. Your edits are still here.")?
                .read_current(path),
            Owner::Package(owner)
                if self
                    .selected_package()
                    .is_some_and(|package| owner.matches(package)) =>
            {
                source
                    .package_files
                    .iter()
                    .find(|(file, _)| file == path)
                    .map(|(_, text)| text.clone())
                    .ok_or_else(|| format!("The package has no file {path}."))
            }
            Owner::Package(_) | Owner::Unavailable => {
                Err("The selected package's source has changed.".into())
            }
        }
    }

    /// Saves the open draft file.
    pub(crate) fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.source.as_ref().is_some_and(|source| source.dirty) {
            return true;
        }
        let Some(draft) = self.source_draft().cloned() else {
            if let Some(source) = &mut self.source {
                source.error = Some("The original draft install is gone. Copy your edits before leaving this editor.".into());
                source.conflicted = false;
                source.missing = false;
            }
            cx.notify();
            return false;
        };
        let Some(source) = &mut self.source else {
            return false;
        };
        let (Some(path), false, Some(revision)) = (
            source.open.clone(),
            source.read_only(),
            source.revision.clone(),
        ) else {
            return false;
        };
        let text = source.editor.read(cx).value().to_string();
        match draft.write_if_unchanged(&path, &revision, &text) {
            Ok(revision) => {
                if revision != text {
                    source.editor.update(cx, |editor, cx| {
                        editor.set_value(revision.clone(), window, cx);
                    });
                }
                source.dirty = false;
                source.revision = Some(revision);
                source.error = None;
                source.conflicted = false;
                source.missing = false;
                let manifest = path.is(drafts::MANIFEST);
                if manifest {
                    self.refresh_manifest(&draft);
                }
                cx.notify();
                true
            }
            Err(reason) => {
                let Some(source) = &mut self.source else {
                    return false;
                };
                mark_save_error(source, &path, reason);
                cx.notify();
                false
            }
        }
    }

    /// Refreshes the selected draft's declarations and the Settings inventory
    /// after its validated manifest has been saved.
    fn refresh_manifest(&mut self, draft: &Draft) {
        let Some(paths) = self.paths() else {
            return;
        };
        let Ok(updated) = drafts::Drafts::of(&paths).open(&draft.name) else {
            return;
        };
        if !DraftOwner::of(draft).matches(&updated) {
            return;
        }
        if let Some(current) = self
            .drafts
            .iter_mut()
            .find(|item| DraftOwner::of(draft).matches(item))
        {
            *current = updated;
        }
        if let Some(packages) = &self.packages {
            crate::store::locked(|| crate::fields::write_inventory(&paths, packages, &self.drafts));
        }
    }
}

fn mark_save_error(source: &mut Source, path: &RelPath, reason: RevisionError) {
    match reason {
        RevisionError::Conflict => {
            source.conflicted = true;
            source.missing = false;
            source.error = Some(format!(
                "{} changed on disk. Your edits are still here.",
                path
            ));
        }
        RevisionError::Missing => {
            source.missing = true;
            source.conflicted = false;
            source.error = Some(format!("{} was removed. Your edits are still here.", path));
        }
        RevisionError::Failed(reason) => {
            source.error = Some(reason);
            source.missing = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{DraftOwner, Owner, editor::is_recoverable};
    use crate::drafts::Name;

    #[test]
    fn disabling_developer_mode_can_retain_a_dirty_draft_editor() {
        let owner = Owner::Draft(DraftOwner {
            name: Name::parse("panel").unwrap(),
            install: "original-install".into(),
        });
        assert!(is_recoverable(&owner, true));
        assert!(!is_recoverable(&owner, false));
        assert!(!is_recoverable(&Owner::Unavailable, true));
    }

    #[test]
    fn runtime_stop_binding_requires_the_original_draft_install() {
        let owner = DraftOwner {
            name: Name::parse("panel").unwrap(),
            install: "original-install".into(),
        };
        assert!(owner.matches_runtime("draft.panel", "original-install"));
        assert!(!owner.matches_runtime("draft.other", "original-install"));
        assert!(!owner.matches_runtime("draft.panel", "replacement-install"));
        assert!(!owner.matches_runtime("signed.panel", "original-install"));
    }
}
