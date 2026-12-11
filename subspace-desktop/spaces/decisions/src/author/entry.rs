//! Availability and entry points for the Decisions dialogs.

use gpui_kit::{Context, FocusHandle, Focusable as _, Window};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::{DecisionDetail, DecisionListItem, DecisionStatus, Project};

use super::{Draft, Editor, Mode, Phase, Target, available};
use crate::Decisions;
use crate::page::PageState;

/// Whether `detail`'s project is active: an archived project takes no
/// writes.
pub(crate) fn active(detail: &DecisionListItem) -> bool {
    detail
        .project
        .as_ref()
        .is_some_and(|project| !project.archived)
}

// qual:allow(coupling, oi) reason: "Opening a decision dialog checks the current decision, account, focus and Space state."
impl Decisions {
    pub(crate) fn can_author(&self) -> bool {
        self.can_open_author()
            && self.session.projects.iter().any(|project| {
                project.can_edit_work()
                    && self
                        .choice
                        .project
                        .project_key()
                        .is_none_or(|key| key == project.key)
            })
    }

    fn can_open_author(&self) -> bool {
        available() && self.session.account.is_some() && self.lease.is_some()
    }

    pub(crate) fn can_change(&self, detail: &DecisionListItem) -> bool {
        available()
            && detail.status == DecisionStatus::Proposed
            && active(detail)
            && detail.version.is_some()
            && self.can_edit_project(&detail.project_id)
            && self.session.account.as_ref().is_some_and(|me| {
                me.kind == "human"
                    || (me.kind == "agent" && me.user_id == detail.recorded_by_user_id)
            })
    }

    fn can_edit_project(&self, id: &str) -> bool {
        self.session
            .projects
            .iter()
            .find(|project| project.id == id)
            .map_or_else(
                || {
                    self.session
                        .account
                        .as_ref()
                        .is_some_and(|me| me.scoped_access().is_none())
                },
                Project::can_edit_work,
            )
    }

    /// The visible selection supplies the same versioned review as the detail page.
    pub(crate) fn review_item(&self) -> Option<&DecisionListItem> {
        let item = self.visible_review_item()?;
        let human = self
            .session
            .account
            .as_ref()
            .is_some_and(|me| me.kind == "human");
        let ready = !item.has_choices || (self.shown_page().is_some() && human);
        (ready
            && (self.can_answer(item) && self.can_change(item)
                || self.can_review_nett(item, human)))
        .then_some(item)
    }

    fn visible_review_item(&self) -> Option<&DecisionListItem> {
        match (self.shown_page(), self.history.snapshot()) {
            (None, _) => self.selected_item(),
            (Some(_), None) => self.current_detail().map(|detail| &detail.item),
            (Some(_), Some(_)) => None,
        }
    }

    fn can_review_nett(&self, item: &DecisionListItem, human: bool) -> bool {
        subspace_api_client::backend() == subspace_api_client::Backend::Nett
            && item.status == DecisionStatus::Proposed
            && (self.can_answer(item) || self.can_reject(item))
            && self.lease.is_some()
            && human
    }

    pub(crate) fn can_reject(&self, item: &DecisionListItem) -> bool {
        if subspace_api_client::backend() == subspace_api_client::Backend::Nett {
            return self.session.supports_lifecycle() && item.can_reject == Some(true);
        }
        item.can_answer != Some(false)
    }

    pub(crate) fn can_answer(&self, item: &DecisionListItem) -> bool {
        if subspace_api_client::backend() == subspace_api_client::Backend::Nett {
            return item.can_answer == Some(true)
                && (item.has_choices
                    || item.is_document_approval != Some(true)
                        && self.session.supports_lifecycle());
        }
        item.can_answer != Some(false)
    }

    pub(crate) fn can_replace(&self, detail: &DecisionDetail) -> bool {
        self.can_open_author()
            && detail.status == DecisionStatus::Accepted
            && active(detail)
            && self.can_edit_project(&detail.project_id)
            && detail.superseded_by_id.is_none()
    }

    pub(crate) fn current_detail(&self) -> Option<&DecisionDetail> {
        match &self.shown_page()?.state {
            PageState::Loaded(detail) => Some(detail),
            _ => None,
        }
    }

    fn current_target(&self) -> Option<(&DecisionDetail, Target)> {
        if self.history.snapshot().is_some() {
            return None;
        }
        let detail = self
            .current_detail()
            .filter(|detail| self.can_change(detail))?;
        let target = Target {
            id: detail.id.clone(),
            version: detail.version?,
            document_approval: false,
            rule_version: None,
        };
        Some((detail, target))
    }

    pub(crate) fn new_decision(
        &mut self,
        replace: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) || self.author.is_some() || (!replace && !self.can_author()) {
            return;
        }
        let replacing = self
            .current_detail()
            .filter(|detail| replace && self.can_replace(detail));
        if replace && replacing.is_none() {
            return;
        }
        let previous = window.focused(cx);
        if let Some(draft) = Draft::new(self, None, replacing, window, cx) {
            draft.watch_project(window, cx);
            self.open_author(
                Mode::Draft {
                    draft: Box::new(draft),
                    target: None,
                },
                previous,
                window,
                cx,
            );
        }
    }

    pub(crate) fn edit_decision(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.follow_account(cx) || self.author.is_some() {
            return;
        }
        let Some((detail, target)) = self.current_target() else {
            return;
        };
        let previous = window.focused(cx);
        if let Some(draft) = Draft::new(self, Some(detail), None, window, cx) {
            self.open_author(
                Mode::Draft {
                    draft: Box::new(draft),
                    target: Some(target),
                },
                previous,
                window,
                cx,
            );
        }
    }

    pub(crate) fn review_displayed(
        &mut self,
        id: &str,
        version: u32,
        review: DecisionReview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .review_item()
            .is_some_and(|item| item.id == id && item.version == Some(version))
        {
            self.review_decision(review, window, cx);
        }
    }

    pub(crate) fn review_decision(
        &mut self,
        review: DecisionReview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) || self.author.is_some() {
            return;
        }
        let Some(item) = self.review_item() else {
            return;
        };
        let can_review = match &review {
            DecisionReview::Reject | DecisionReview::RejectWithComment(_) => self.can_reject(item),
            _ => self.can_answer(item),
        };
        if !can_review {
            return;
        }
        if item.has_choices && matches!(review, DecisionReview::Accept) {
            return;
        }
        let Some(version) = item.version else {
            return;
        };
        let target = Target {
            id: item.id.clone(),
            version,
            document_approval: self
                .current_detail()
                .and_then(|detail| detail.choices.as_ref()?.approval())
                .is_some(),
            rule_version: item
                .approval_progress
                .as_ref()
                .map(|progress| progress.rule_version.clone()),
        };
        let title = item.title.clone();
        self.open_author(
            Mode::Review {
                target,
                title,
                review,
            },
            window.focused(cx),
            window,
            cx,
        );
    }

    pub(super) fn open_author(
        &mut self,
        mode: Mode,
        previous_focus: Option<FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(lease) = self.lease.clone() else {
            return;
        };
        let focus = cx.focus_handle();
        let response = self.review_field(&mode, &focus, window, cx);
        self.author = Some(Editor {
            mode,
            response,
            assignee: None,
            phase: Phase::Ready,
            lease,
            focus,
            previous_focus,
            task: None,
        });
        cx.notify();
    }

    pub(crate) fn close_author(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .author
            .as_ref()
            .is_some_and(|editor| matches!(editor.phase, Phase::Sending))
        {
            return;
        }
        if let Some(editor) = self.author.take() {
            if matches!(
                editor.phase,
                Phase::ReadingCurrent | Phase::Current(_) | Phase::ReadFailed
            ) {
                if self.shown_page().is_some() {
                    self.read_page(cx);
                } else {
                    self.read(false, cx);
                }
            }
            editor
                .previous_focus
                .unwrap_or_else(|| self.focus_handle(cx))
                .focus(window, cx);
            cx.notify();
        }
    }
}
