//! What a document's page, inspector and bars show of a draft around its
//! editor.

use gpui_kit::component::Disableable as _;
use gpui_kit::{
    AnyElement, App, Context, FocusHandle, IntoElement as _, ParentElement as _, Window, div,
};
use subspace_api_client::documents::DocumentEdit;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button, menu_button},
    feedback::{self, NoticeKind},
    menu::{MenuContents, MenuOption},
};
use subspace_framework::lucide::IconName;

use super::{Draft, Editing};
use crate::{
    Projects,
    confirm::Confirm,
    documents::{OpenDocument, page::words, row::type_label},
    menus,
};

const TYPE: &str = "document-type";
const NO_TYPE: &str = "No type";

/// What the draft on show lets the person do from the toolbar.
pub(crate) struct DraftBar {
    /// What the toolbar says in place of where the document is.
    pub(crate) says: String,
    pub(crate) locked: bool,
    /// Whether there is a choice to make before the draft can be published.
    pub(crate) asks: bool,
    pub(crate) can_publish: bool,
}

impl OpenDocument {
    /// Whether to offer the editor in the toolbar. A draft that was left is
    /// offered in the page instead.
    pub(crate) fn can_start_draft(&self) -> bool {
        let without = matches!(self.draft, Draft::None | Draft::Opening { .. });
        self.record().is_some() && self.older.is_none() && without
    }

    pub(crate) fn draft_bar(&self, cx: &App) -> Option<DraftBar> {
        let editor = self.shown_draft()?.editor.read(cx);
        Some(DraftBar {
            says: format!(
                "Private draft, based on revision {}",
                editor.draft.base_revision
            ),
            locked: editor.locked(),
            asks: editor.clash.is_some(),
            can_publish: editor.can_publish(),
        })
    }

    /// Where the draft on show is kept, for the status bar.
    pub(crate) fn draft_status(&self, cx: &App) -> Option<String> {
        self.shown_draft()?.editor.read(cx).status()
    }

    /// The editor of the draft on show.
    pub(in crate::documents) fn draft_view(&self) -> Option<AnyElement> {
        Some(self.shown_draft()?.editor.clone().into_any_element())
    }
}

/// Offers the draft that the person left of the document on show.
pub(in crate::documents) fn offer(
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<AnyElement> {
    let Draft::Left(_) = document.draft else {
        return None;
    };
    let resume = action_button(
        "document-draft-resume",
        Intent::Primary,
        Some(IconName::Pencil),
        "Resume draft",
    )
    .on_click(cx.listener(|this, _, window, cx| this.edit_document(window, cx)));
    let words = words(
        "You have a private draft of this document.",
        "Nobody else sees it until you publish it.",
    );
    Some(feedback::notice(
        tokens,
        "document-draft-offer",
        NoticeKind::Info,
        words,
        [resume],
    ))
}

/// A policy may change when a manager moves a page while its author is typing.
pub(in crate::documents) fn home_notice(
    this: &Projects,
    tab: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<AnyElement> {
    if !tab.draft_moved() {
        return None;
    }
    let label = this.home_label(tab.record()?)?;
    let destination = tab.destination();
    let id = tab.row.id.clone();
    let confirm = action_button(
        "document-draft-accept-home",
        Intent::Neutral,
        None,
        "Continue in new home",
    )
    .on_click(cx.listener(move |this, _, _, cx| {
        if let Some(tab) = this.documents.open.active_mut()
            && tab.row.id == id
            && tab.destination() == destination
            && let Draft::Open(editing) = &mut tab.draft
        {
            editing.home.clone_from(&destination);
            cx.notify();
        }
    }));
    Some(feedback::notice(
        tokens,
        "document-draft-moved",
        NoticeKind::Info,
        words(
            format!("This document moved to {label}."),
            "Your draft stays private. Confirm the new home before sharing or publishing.",
        ),
        [confirm],
    ))
}

/// The document's type, to change while its draft is on show. The change
/// goes to the published document at once, as a draft holds only text.
pub(in crate::documents) fn type_picker(
    this: &Projects,
    document: &OpenDocument,
    cx: &mut Context<Projects>,
) -> Option<AnyElement> {
    let Editing { types, .. } = document.shown_draft()?;
    let record = document.record()?;
    if types.is_empty() || !this.may_edit_document(record) {
        return None;
    }
    let kind = record.document_type.as_ref();
    let current = kind.map(|kind| kind.id.clone()).unwrap_or_default();
    let options = std::iter::once((String::new(), NO_TYPE.to_owned()))
        .chain(
            types
                .iter()
                .filter(|kind| kind.is_active)
                .map(|kind| (kind.id.clone(), kind.name.clone())),
        )
        .map(|(id, name)| {
            let checked = id == current;
            MenuOption::new(id, name).checked(checked)
        })
        .collect::<Vec<_>>();
    let label = type_label(kind).unwrap_or_else(|| NO_TYPE.into());
    let button = menu_button("document-type-button", IconName::Tag, label.clone(), false)
        .accessibility_label(format!("Type: {label}"))
        .disabled(this.editing_held())
        .on_click(cx.listener(move |this, _, window, cx| {
            let contents = MenuContents::new("Type", "Find a type", options.clone());
            let menu = menus::open(this, TYPE, contents, window, cx);
            menus::follow(this, menu, window, cx, Projects::change_document_type);
        }));
    Some(this.menu_anchors.trigger(TYPE, button, cx))
}

pub(crate) fn render_discard(
    this: &Projects,
    focus: &FocusHandle,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let confirm = Confirm {
        title: "Discard this draft?".into(),
        body: div()
            .child(
                "This deletes your private draft and the text kept with it. \
                 Published revisions stay as they are.",
            )
            .into_any_element(),
        action: ("Discard draft", IconName::Trash, Intent::Reject),
        ready: true,
        running: "Discarding…",
        focus,
    };
    confirm.render(
        this,
        tokens,
        cx.listener(|this, _, window, cx| this.discard_draft(window, cx)),
        cx,
    )
}

// qual:allow(coupling, oi) reason: "The type picker writes to the document of the Space's open tab."
impl Projects {
    /// `kind` is the ID of a type, or empty for none.
    fn change_document_type(&mut self, kind: &str, window: &mut Window, cx: &mut Context<Self>) {
        let document = self.documents.open.active();
        let Some(record) = document.and_then(OpenDocument::record) else {
            return;
        };
        let before = record.document_type.as_ref().map(|kind| kind.id.as_str());
        if before.unwrap_or_default() == kind {
            return;
        }
        let (record, kind) = (record.clone(), kind.to_owned());
        self.write_document(
            (&record).into(),
            move |client, target| {
                let edit = DocumentEdit::new(
                    target.version,
                    record.revision_number,
                    &record.title,
                    &record.content,
                )
                .with_document_type(Some(kind.as_str()).filter(|kind| !kind.is_empty()));
                client.save_document(&target.id, &edit)
            },
            |document| match type_label(document.document_type.as_ref()) {
                Some(kind) => format!("Type changed to {kind}."),
                None => "Type removed.".into(),
            },
            window,
            cx,
        );
    }
}
