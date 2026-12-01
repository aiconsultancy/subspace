//! Source editor construction, identity and recovery.

use std::path::PathBuf;

use gpui_kit::component::input::{EditorState, InputEvent};
use gpui_kit::{AppContext as _, Context, Entity, Window};

use crate::TsxSpaces;
use crate::drafts::{self, Draft, Name, RelPath};

/// Whose source the editor holds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Owner {
    Draft(DraftOwner),
    /// A signed package, read-only.
    Package(PackageOwner),
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PackageOwner {
    file: PathBuf,
    identity: crate::grant::Identity,
    sha256: String,
}

impl PackageOwner {
    pub(super) fn of(package: &crate::store::Installed) -> Result<Self, String> {
        let verified = package.state.as_ref().map_err(Clone::clone)?;
        Ok(Self {
            file: package.file.clone(),
            identity: verified.identity.clone(),
            sha256: verified.sha256.clone(),
        })
    }

    pub(super) fn matches(&self, package: &crate::store::Installed) -> bool {
        let Ok(verified) = &package.state else {
            return false;
        };
        self.file == package.file
            && self.identity == verified.identity
            && self.sha256 == verified.sha256
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DraftOwner {
    pub(crate) name: Name,
    pub(crate) install: String,
}

impl DraftOwner {
    pub(crate) fn of(draft: &Draft) -> Self {
        Self {
            name: draft.name.clone(),
            install: draft.identity.install.clone(),
        }
    }

    pub(crate) fn matches(&self, draft: &Draft) -> bool {
        self.name == draft.name && self.install == draft.identity.install
    }

    pub(crate) fn matches_runtime(&self, app_id: &str, install: &str) -> bool {
        app_id.strip_prefix(drafts::APP_ID_PREFIX) == Some(self.name.as_str())
            && install == self.install
    }
}

/// The source pane: the files, the open one and its editor.
pub(crate) struct Source {
    pub(crate) owner: Owner,
    pub(crate) files: Vec<RelPath>,
    pub(crate) open: Option<RelPath>,
    pub(crate) editor: Entity<EditorState>,
    /// The on-disk text this editor was opened from.
    pub(super) revision: Option<String>,
    /// Changes to the editor buffer since it was opened.
    pub(crate) editor_revision: u64,
    /// A signed package's files, held from its verified source map.
    pub(super) package_files: Vec<(RelPath, String)>,
    pub(crate) dirty: bool,
    pub(crate) error: Option<String>,
    pub(crate) conflicted: bool,
    pub(crate) missing: bool,
}

impl Source {
    pub(crate) fn read_only(&self) -> bool {
        !matches!(self.owner, Owner::Draft(_))
    }
}

pub(super) fn is_recoverable(owner: &Owner, dirty: bool) -> bool {
    dirty && matches!(owner, Owner::Draft(_))
}

/// Detach buffers whose original install is unavailable; never attach them
/// to a replacement with the same name or overwrite an active editor.
pub(crate) fn reconcile_source(board: &mut TsxSpaces) {
    let detached = match board.source.as_ref().map(|source| &source.owner) {
        Some(Owner::Draft(owner)) => {
            !board.saved.developer_mode || !board.drafts.iter().any(|draft| owner.matches(draft))
        }
        Some(Owner::Package(_) | Owner::Unavailable) | None => false,
    };
    if detached && let Some(source) = board.source.take() {
        if let Owner::Draft(owner) = &source.owner
            && board.selected_draft.as_ref() == Some(&owner.name)
        {
            board.selected_draft = None;
        }
        if is_recoverable(&source.owner, source.dirty) {
            board.recovery_source.push(source);
        }
    }
    if !board.saved.developer_mode {
        board.selected_draft = None;
        return;
    }
    board.selected_draft = board
        .selected_draft
        .take()
        .filter(|name| board.drafts.iter().any(|draft| &draft.name == name));
    if board.source.is_some() {
        return;
    }
    let index = board.recovery_source.iter().position(|source| {
        let Owner::Draft(owner) = &source.owner else {
            return false;
        };
        board
            .selected_draft()
            .is_some_and(|draft| owner.matches(draft))
    });
    if let Some(index) = index {
        board.source = Some(board.recovery_source.remove(index));
    }
}

/// Invalidates read-only source before a refreshed selection is displayed.
pub(crate) fn reconcile_package_source(board: &mut TsxSpaces) {
    let changed = match board.source.as_ref().map(|source| &source.owner) {
        Some(Owner::Package(owner)) => !board
            .selected_package()
            .is_some_and(|package| owner.matches(package)),
        Some(Owner::Unavailable) => true,
        Some(Owner::Draft(_)) | None => false,
    };
    if changed {
        board.source = None;
    }
}

/// A code editor for TSX source, with line numbers.
pub(crate) fn code_editor(window: &mut Window, cx: &mut Context<TsxSpaces>) -> Entity<EditorState> {
    let editor = cx.new(|cx| {
        EditorState::new(window, cx)
            .language("tsx")
            .line_number(true)
            .searchable(true)
    });
    cx.subscribe_in(
        &editor,
        window,
        |this: &mut TsxSpaces, editor, event: &InputEvent, _, cx| {
            if matches!(event, InputEvent::Change)
                && let Some(source) = &mut this.source
                && &source.editor == editor
                && !source.read_only()
                && source.open.is_some()
            {
                source.editor_revision = source.editor_revision.wrapping_add(1);
                source.dirty = true;
                cx.notify();
            }
        },
    )
    .detach();
    editor
}

/// A package's exact verified owner and the files from its source map.
pub(crate) fn package_files(
    package: &crate::store::Installed,
) -> Result<(PackageOwner, Vec<(RelPath, String)>), String> {
    let verified = package.state.as_ref().map_err(Clone::clone)?;
    let map = verified
        .bundle
        .source_map
        .as_deref()
        .ok_or("This package carries no source to show.")?;
    Ok((PackageOwner::of(package)?, drafts::package_sources(map)?))
}

/// The file to open first: the entry, else the first file.
pub(crate) fn preferred_file(files: &[RelPath]) -> Option<RelPath> {
    files
        .iter()
        .find(|path| path.to_string() == "App.tsx")
        .or_else(|| files.first())
        .cloned()
}

#[cfg(test)]
mod tests;
