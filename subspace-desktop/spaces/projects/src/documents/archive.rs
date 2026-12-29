//! Archiving a document, after a confirmation, and unarchiving it.

use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{
    AnyElement, Context, Div, FocusHandle, IntoElement as _, ParentElement as _, Styled as _,
    Window,
};
use subspace_api_client::documents::{ArchiveChildren, CoreDocument};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    icon_button::IconButton,
    segmented::{self, Segment},
};
use subspace_framework::lucide::IconName;

use super::write::Target;
use crate::{Projects, confirm::Confirm, editor::Editor};

const CHOICES: [(&str, ArchiveChildren); 2] = [
    ("Move them up a level", ArchiveChildren::MoveUp),
    ("Archive them too", ArchiveChildren::Archive),
];

/// The confirmation, with the choice a document that has pages below it needs.
pub(crate) struct Archive {
    target: Target,
    focus: FocusHandle,
    title: String,
    pages: Option<Pages>,
}

/// What happens to the pages below, which the person has to choose.
struct Pages {
    count: Option<u32>,
    choice: Option<ArchiveChildren>,
}

impl Archive {
    fn new(target: Target, title: &str, below: u32, focus: FocusHandle) -> Self {
        Self {
            target,
            focus,
            title: title.to_owned(),
            pages: (below > 0).then_some(Pages {
                count: Some(below),
                choice: None,
            }),
        }
    }
}

// qual:allow(coupling, oi) reason: "The Space's one dialog asks before it writes to a document."
impl Projects {
    /// `below` is how many pages the document has below it.
    pub(super) fn confirm_archive(
        &mut self,
        target: Target,
        title: &str,
        below: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.editing_held() {
            return;
        }
        let focus = cx.focus_handle();
        let archive = Archive::new(target, title, below, focus.clone());
        self.editor = Some(Editor::Archive(archive));
        self.error = None;
        focus.focus(window, cx);
        cx.notify();
    }

    /// The service found pages below the document that no read had shown.
    pub(super) fn ask_about_pages(&mut self) {
        if let Some(Editor::Archive(archive)) = &mut self.editor {
            archive.pages.get_or_insert(Pages {
                count: None,
                choice: None,
            });
        }
    }

    /// The dialog asks about the document as it now is, once the person has
    /// read that it changed.
    pub(super) fn archive_changed(&mut self, current: &CoreDocument) {
        if let Some(Editor::Archive(archive)) = &mut self.editor {
            let (title, below) = (&current.title, current.child_count);
            *archive = Archive::new(current.into(), title, below, archive.focus.clone());
        }
    }

    fn archive_document(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Editor::Archive(archive)) = &self.editor else {
            return;
        };
        let children = archive.pages.as_ref().and_then(|pages| pages.choice);
        self.write_document(
            archive.target.clone(),
            move |client, target| client.archive_document(&target.id, target.version, children),
            |_| "Document archived.".to_owned(),
            window,
            cx,
        );
    }

    pub(super) fn unarchive_document(
        &mut self,
        target: Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.editing_held() {
            return;
        }
        self.write_document(
            target,
            |client, target| client.unarchive_document(&target.id, target.version),
            |_| "Document unarchived.".to_owned(),
            window,
            cx,
        );
    }
}

/// Archive or Unarchive, for a person who may.
pub(super) fn button(
    this: &Projects,
    document: &CoreDocument,
    cx: &Context<Projects>,
) -> Option<IconButton> {
    if !this.may_archive_document(document, cx) {
        return None;
    }
    let target = Target::from(document);
    let mut checking = false;
    let button = if document.archived_at.is_some() {
        action_button(
            "document-unarchive",
            Intent::Neutral,
            Some(IconName::ArchiveRestore),
            "Unarchive",
        )
        .on_click(cx.listener(move |this, _, window, cx| {
            this.unarchive_document(target.clone(), window, cx);
        }))
    } else {
        checking = document.child_count > 0
            && this
                .documents
                .open
                .active()
                .is_some_and(|tab| tab.details.checking_nesting());
        let nested = this
            .documents
            .open
            .active()
            .is_some_and(|tab| tab.details.nested());
        let below = if nested { document.child_count } else { 0 };
        let title = document.title.clone();
        action_button(
            "document-archive",
            Intent::Neutral,
            Some(IconName::Archive),
            "Archive…",
        )
        .on_click(cx.listener(move |this, _, window, cx| {
            this.confirm_archive(target.clone(), &title, below, window, cx);
        }))
    };
    Some(button.disabled(checking || this.editing_held()))
}

pub(crate) fn render(
    this: &Projects,
    archive: &Archive,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let asked = archive.pages.as_ref();
    let confirm = Confirm {
        title: format!("Archive “{}”?", archive.title),
        body: v_flex()
            .gap_3()
            .child("It can still be read, but not changed. You can unarchive it later.")
            .children(asked.map(|pages| choice(pages, tokens, cx)))
            .into_any_element(),
        action: ("Archive document", IconName::Archive, Intent::Primary),
        ready: asked.is_none_or(|pages| pages.choice.is_some()),
        running: "Archiving…",
        focus: &archive.focus,
    };
    confirm.render(
        this,
        tokens,
        cx.listener(|this, _, window, cx| this.archive_document(window, cx)),
        cx,
    )
}

fn choice(pages: &Pages, tokens: &Tokens, cx: &Context<Projects>) -> Div {
    let below = match pages.count {
        Some(1) => "1 page".to_owned(),
        Some(count) => format!("{count} pages"),
        None => "pages".to_owned(),
    };
    let chosen = CHOICES
        .iter()
        .position(|(_, choice)| pages.choice == Some(*choice));
    let owner = cx.weak_entity();
    v_flex()
        .items_start()
        .gap_2()
        .child(format!(
            "It had {below} below it at the last check. Your choice applies to all pages below it when you archive it."
        ))
        .child(segmented::control(
            "document-archive-pages",
            CHOICES.map(|(label, _)| Segment::new(label)),
            chosen,
            tokens,
            move |index, _, _, cx| {
                _ = owner.update(cx, |this, cx| {
                    if let Some(Editor::Archive(archive)) = &mut this.editor
                        && let Some(pages) = &mut archive.pages
                    {
                        pages.choice = Some(CHOICES[index].1);
                        cx.notify();
                    }
                });
            },
        ))
}
