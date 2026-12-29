//! The trailing side of the pane's toolbar: Refresh, then the page's own
//! action at the right edge, where every Space keeps its primary action. In
//! a narrow pane the toolbar's leading side keeps room for its overflow
//! button, so these yield the rest of the line and move into their own
//! overflow menu, the page action first. A draft on show has two of its own.

use gpui_kit::component::Disableable as _;
use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{
    AnyElement, App, Context, IntoElement as _, ParentElement as _, Styled as _, WeakEntity,
    Window, div,
};
use subspace_framework::dashboard::{
    Dashboard as _,
    action::{Intent, action_button, main_action},
    overflow_toolbar::{OverflowToolbar, OverflowUnit, PopupEntry},
};
use subspace_framework::lucide::IconName;

use crate::{ProjectSection, Projects, documents::OpenDocument, navigation::Shown};

const NEW_MILESTONE: &str = "New milestone";
const EDIT_PROJECT: &str = "Edit project";
const EDIT_DOCUMENT: &str = "Edit document";
const DISCARD_DRAFT: &str = "Discard draft…";
const PUBLISH_DRAFT: &str = "Publish revision";

/// Refresh and the page's action, as one overflowing row.
pub(super) fn render(this: &mut Projects, cx: &mut Context<Projects>) -> AnyElement {
    let owner = cx.entity().downgrade();
    let page: Vec<_> = PageAction::of(this, cx)
        .into_iter()
        .map(|(action, enabled)| action.unit(!enabled, owner.clone()))
        .collect();
    let members = match this.shown() {
        Shown::Document(_) => Vec::new(),
        Shown::Section(_) | Shown::Milestone(_) => crate::members::units(this, cx),
    };
    let units = crate::favourites::view::toolbar_unit(this, cx)
        .into_iter()
        .chain(std::iter::once(refresh_unit(owner)))
        .chain(members)
        .chain(page)
        .collect();
    let trailing = OverflowToolbar::sync(&mut this.trailing, units, cx);
    div()
        .min_w_0()
        .max_w_full()
        .child(trailing)
        .into_any_element()
}

/// What a page's action does when chosen.
#[derive(Clone, Copy)]
enum PageAction {
    NewMilestone,
    EditProject,
    EditDocument,
    DiscardDraft,
    PublishDraft,
    ShareDraft,
}

impl PageAction {
    /// New milestone on the milestones page, or Edit project on the overview;
    /// nothing on a milestone's page. A document can be edited, and its draft
    /// discarded or published. Each comes with whether it can be chosen now.
    fn of(this: &Projects, cx: &App) -> Vec<(Self, bool)> {
        match this.shown() {
            Shown::Document(document) => Self::of_document(this, document, cx),
            Shown::Section(section) => Self::of_section(this, section)
                .map(|(action, ready)| (action, ready && this.editor.is_none()))
                .into_iter()
                .collect(),
            Shown::Milestone(_) => Vec::new(),
        }
    }

    fn of_section(this: &Projects, section: ProjectSection) -> Option<(Self, bool)> {
        let record = this
            .visible_record()
            .filter(|record| !record.project.archived)?;
        match section {
            ProjectSection::Milestones
                if record.project.can_edit_work() && record.milestones.is_ok() =>
            {
                Some((Self::NewMilestone, this.may_write()))
            }
            ProjectSection::Overview
                if record.project.can_manage_settings() && record.project.version.is_some() =>
            {
                Some((Self::EditProject, this.editable_project().is_some()))
            }
            ProjectSection::Evidence
            | ProjectSection::Documents
            | ProjectSection::Overview
            | ProjectSection::Milestones => None,
        }
    }

    fn of_document(this: &Projects, document: &OpenDocument, cx: &App) -> Vec<(Self, bool)> {
        let may_edit = this.may_edit(document);
        let Some(draft) = document.draft_bar(cx) else {
            let edit = (Self::EditDocument, !this.editing_held());
            return Vec::from_iter((may_edit && document.can_start_draft()).then_some(edit));
        };
        let discard = (Self::DiscardDraft, !draft.locked);
        let publish = if document.requires_review() {
            (
                Self::ShareDraft,
                document.can_share_draft(cx) && !this.editing_held(),
            )
        } else {
            (
                Self::PublishDraft,
                draft.can_publish && document.review_ready(),
            )
        };
        std::iter::once(discard)
            .chain((may_edit && !draft.asks).then_some(publish))
            .collect()
    }

    fn run(self, owner: &WeakEntity<Projects>, window: &mut Window, cx: &mut App) {
        _ = owner.update(cx, |this, cx| match self {
            Self::NewMilestone => this.open_editor(None, window, cx),
            Self::EditProject => this.open_project_editor(window, cx),
            Self::EditDocument => this.edit_document(window, cx),
            Self::DiscardDraft => this.confirm_discard(window, cx),
            Self::ShareDraft => this.share_draft(cx),
            Self::PublishDraft => this.publish_draft(window, cx),
        });
    }

    fn face(self) -> (&'static str, IconName, &'static str) {
        match self {
            Self::NewMilestone => ("projects-new-milestone", IconName::Plus, NEW_MILESTONE),
            Self::EditProject => ("projects-edit", IconName::Pencil, EDIT_PROJECT),
            Self::EditDocument => ("document-edit", IconName::Pencil, EDIT_DOCUMENT),
            Self::DiscardDraft => ("document-draft-discard", IconName::Trash, DISCARD_DRAFT),
            Self::ShareDraft => ("document-draft-share", IconName::Check, "Share draft"),
            Self::PublishDraft => ("document-draft-publish", IconName::Check, PUBLISH_DRAFT),
        }
    }

    /// The action in the toolbar, as the main one of its page if it is.
    fn unit(self, blocked: bool, owner: WeakEntity<Projects>) -> OverflowUnit {
        let (id, icon, label) = self.face();
        let menu_owner = owner.clone();
        let entry = PopupEntry::new(move || {
            let owner = menu_owner.clone();
            PopupMenuItem::new(label)
                .icon(icon)
                .disabled(blocked)
                .on_click(move |_, window, cx| self.run(&owner, window, cx))
        });
        OverflowUnit::inline(
            id,
            OverflowUnit::UNMEASURED_WIDTH,
            move |_, _| {
                let owner = owner.clone();
                let button = match self {
                    Self::NewMilestone | Self::PublishDraft | Self::ShareDraft => {
                        main_action(id, icon, label)
                    }
                    Self::EditProject | Self::EditDocument => {
                        action_button(id, Intent::Neutral, Some(icon), label)
                    }
                    Self::DiscardDraft => action_button(id, Intent::Quiet, Some(icon), label),
                };
                button
                    .disabled(blocked)
                    .on_click(move |_, window, cx| self.run(&owner, window, cx))
            },
            vec![entry],
        )
    }
}

/// Refresh, before the page's action: it reads the projects again.
fn refresh_unit(owner: WeakEntity<Projects>) -> OverflowUnit {
    OverflowUnit::icon_button(
        "projects-refresh",
        IconName::RefreshCw,
        "Refresh",
        move |window, cx| {
            _ = owner.update(cx, |this, cx| this.reload(window, cx));
        },
    )
}
