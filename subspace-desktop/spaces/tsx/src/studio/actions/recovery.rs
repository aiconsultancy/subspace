//! Confirmed reload and recovery for source files changed or removed during editing.

use gpui_kit::{Context, PromptLevel, Window};

use crate::TsxSpaces;
use crate::drafts::{Draft, Name, RelPath, RevisionError};
use crate::studio::Owner;

/// Offers a confirmed reload after a concurrent edit blocked an editor save.
pub(super) fn confirm_reload_source(
    board: &TsxSpaces,
    window: &mut Window,
    cx: &mut Context<TsxSpaces>,
) {
    let Some(source) = board.source.as_ref().filter(|source| source.conflicted) else {
        return;
    };
    let editor_revision = source.editor_revision;
    let (Some(path), Some(draft)) = (source.open.clone(), board.source_draft().cloned()) else {
        return;
    };
    let answer = window.prompt(
        PromptLevel::Warning,
        "Discard your edits and reload?",
        Some("Reloading replaces this editor buffer with the draft's current file on disk."),
        &["Reload from disk", "Keep editing"],
        cx,
    );
    cx.spawn_in(window, async move |this, cx| {
        if answer.await != Ok(0) {
            return;
        }
        let read = cx.background_executor().spawn(async move {
            let text = draft.read_current(&path)?;
            let target = ReloadTarget {
                name: draft.name,
                install: draft.identity.install,
                path,
                editor_revision,
            };
            Ok::<_, String>((target, text))
        });
        let Ok((target, text)) = read.await else {
            return;
        };
        this.update_in(cx, |this, window, cx| {
            reload_conflicted_source(this, target, &text, window, cx);
        })
        .ok();
    })
    .detach();
}

pub(super) fn reload_conflicted_source(
    board: &mut TsxSpaces,
    target: ReloadTarget,
    text: &str,
    window: &mut Window,
    cx: &mut Context<TsxSpaces>,
) {
    if !board
        .selected_draft()
        .is_some_and(|draft| draft.name == target.name && draft.identity.install == target.install)
    {
        return;
    }
    let Some(source) = board.source.as_mut().filter(|source| {
        source.conflicted
            && source.open.as_ref() == Some(&target.path)
            && target.editor_revision == source.editor_revision
            && matches!(&source.owner, Owner::Draft(owner)
                    if owner.name == target.name && owner.install == target.install)
    }) else {
        return;
    };
    source.editor.update(cx, |editor, cx| {
        editor.set_value(text.to_owned(), window, cx);
    });
    source.revision = Some(text.to_owned());
    source.editor_revision = source.editor_revision.wrapping_add(1);
    source.dirty = false;
    source.conflicted = false;
    source.error = None;
    cx.notify();
}

pub(super) struct ReloadTarget {
    pub(super) name: Name,
    pub(super) install: String,
    pub(super) path: RelPath,
    pub(super) editor_revision: u64,
}

/// Asks before recreating a file removed while its editor buffer was dirty.
pub(super) fn confirm_recreate_source(
    board: &TsxSpaces,
    window: &mut Window,
    cx: &mut Context<TsxSpaces>,
) {
    let Some(source) = board
        .source
        .as_ref()
        .filter(|source| source.missing && source.dirty)
    else {
        return;
    };
    let (Some(path), Some(draft)) = (source.open.clone(), board.source_draft().cloned()) else {
        return;
    };
    let target = RecreateTarget {
        draft,
        path,
        text: source.editor.read(cx).value().to_string(),
        editor_revision: source.editor_revision,
    };
    let answer = window.prompt(
            PromptLevel::Warning,
            &format!("Recreate {}?", target.path),
            Some("The file was removed after you opened it. Recreating it writes your current editor buffer as a new file."),
            &["Recreate file", "Discard edits", "Keep editing"],
            cx,
        );
    cx.spawn_in(window, async move |this, cx| {
        match answer.await {
            Ok(0) => {}
            Ok(1) => {
                this.update_in(cx, |this, window, cx| {
                    discard_missing_source(this, target, window, cx);
                })
                .ok();
                return;
            }
            Ok(2..) | Err(_) => return,
        }
        let write_draft = target.draft.clone();
        let write_path = target.path.clone();
        let write_text = target.text.clone();
        let write = cx
            .background_executor()
            .spawn(async move { write_draft.write_if_missing(&write_path, &write_text) });
        let result = write.await;
        this.update_in(cx, |this, window, cx| {
            finish_recreate_source(this, target, result, window, cx);
        })
        .ok();
    })
    .detach();
}

fn finish_recreate_source(
    board: &mut TsxSpaces,
    target: RecreateTarget,
    result: Result<String, RevisionError>,
    window: &mut Window,
    cx: &mut Context<TsxSpaces>,
) {
    if !board.selected_draft().is_some_and(|selected| {
        selected.name == target.draft.name
            && selected.identity.install == target.draft.identity.install
    }) {
        return;
    }
    let Some(source) = board.source.as_mut().filter(|source| {
        source.missing
            && matches!(&source.owner, Owner::Draft(owner) if owner.matches(&target.draft))
            && source.open.as_ref() == Some(&target.path)
            && source.editor_revision == target.editor_revision
    }) else {
        return;
    };
    match result {
        Ok(revision) => {
            if revision != target.text {
                source.editor.update(cx, |editor, cx| {
                    editor.set_value(revision.clone(), window, cx);
                });
            }
            source.revision = Some(revision);
            source.dirty = false;
            source.missing = false;
            source.error = None;
        }
        Err(RevisionError::Conflict) => {
            source.missing = false;
            source.conflicted = true;
            source.error = Some(format!(
                "{} now exists. Your edits are still here.",
                target.path
            ));
        }
        Err(RevisionError::Missing) => {
            source.error = Some(format!(
                "{} is still missing. Your edits are still here.",
                target.path
            ));
        }
        Err(RevisionError::Failed(reason)) => source.error = Some(reason),
    }
    cx.notify();
}

fn discard_missing_source(
    board: &mut TsxSpaces,
    target: RecreateTarget,
    window: &mut Window,
    cx: &mut Context<TsxSpaces>,
) {
    if !board.selected_draft().is_some_and(|selected| {
        selected.name == target.draft.name
            && selected.identity.install == target.draft.identity.install
    }) {
        return;
    }
    let Some(source) = board.source.as_mut().filter(|source| {
        source.missing
            && matches!(&source.owner, Owner::Draft(owner) if owner.matches(&target.draft))
            && source.open.as_ref() == Some(&target.path)
            && source.editor_revision == target.editor_revision
    }) else {
        return;
    };
    source.editor.update(cx, |editor, cx| {
        editor.set_value(String::new(), window, cx);
        editor.set_readonly(true, cx);
    });
    source.open = None;
    source.revision = None;
    source.dirty = false;
    source.missing = false;
    source.error = Some("The missing file's edits were discarded.".into());
    cx.notify();
}

struct RecreateTarget {
    draft: Draft,
    path: RelPath,
    text: String,
    editor_revision: u64,
}
