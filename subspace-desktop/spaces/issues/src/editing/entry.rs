//! The page and the full editor share one draft and write boundary.
use super::{Field, Issues};
use gpui_kit::{Context, Window};

#[derive(Clone, Copy)]
pub(crate) enum EditTarget {
    Property(Field),
    Description,
    Summary,
    ProjectMove,
    DueDate,
    Parent,
}

impl EditTarget {
    pub(super) fn saves_on_pick(self) -> bool {
        matches!(self, Self::Property(_))
            || matches!(self, Self::Parent) && super::view::searches_trackers()
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Property(field) => field.facts().1,
            Self::DueDate => "Due date",
            Self::Parent => "Parent",
            Self::ProjectMove => "Project",
            Self::Description => "Description",
            Self::Summary => "Summary",
        }
    }
    pub(crate) fn property(label: &str, tracker: bool) -> Option<Self> {
        Some(match label {
            "State" if !tracker || !crate::pickers::teams() => Self::Property(Field::State),
            "Project"
                if !crate::pickers::teams() && subspace_api_client::capabilities().issue_moves =>
            {
                Self::ProjectMove
            }
            "Team"
                if crate::pickers::teams() && subspace_api_client::capabilities().issue_moves =>
            {
                Self::ProjectMove
            }
            "Priority" => Self::Property(Field::Priority),
            "Owner" if subspace_api_client::capabilities().issue_owners => {
                Self::Property(Field::Owner)
            }
            "Assignee" => Self::Property(Field::Assignee),
            "Ready for agents" if !tracker => Self::Property(Field::ReadyForAgents),
            "Labels" => Self::Property(Field::Labels),
            "Due date" => Self::DueDate,
            "Milestone" => Self::Property(Field::Milestone),
            "Parent" if !tracker || super::view::searches_trackers() => Self::Parent,
            "Type" => Self::Property(Field::Type),
            "Estimate" if !tracker => Self::Property(Field::Estimate),
            "Cycle" if !tracker => Self::Property(Field::Cycle),
            _ => return None,
        })
    }
}

// qual:allow(coupling, oi) reason: "Field entry points coordinate the retained draft, input focus and native picker anchors in the owning GPUI entity."
impl Issues {
    pub(crate) fn edit_issue_field(
        &mut self,
        target: EditTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_edit_issue() {
            return;
        }
        if self.clean_inline_picker(cx) {
            self.close_issue_editor(window, cx);
        }
        if self.editor.is_some() {
            return;
        }
        if matches!(target, EditTarget::ProjectMove) {
            self.open_project_move(window, cx);
            return;
        }
        self.open_issue_editor(true, window, cx);
        let Some(editor) = &mut self.editor else {
            return;
        };
        editor.inline = (!matches!(target, EditTarget::Description)).then_some(target);
        target.focus(self, window, cx);
    }

    pub(super) fn move_from_issue_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = &self.editor else {
            return;
        };
        let Some(issue) = editor.basis.as_ref().map(|issue| issue.fields.id.clone()) else {
            return;
        };
        let scope = editor.scope.clone();
        let board = cx.weak_entity();
        let resume = Box::new(move |window: &mut Window, cx: &mut gpui_kit::App| {
            // The leave continuation is called from inside an Issues update.
            window.defer(cx, move |window, cx| {
                let _ = board.update(cx, |board, cx| {
                    board.resume_project_move(&issue, &scope, window, cx);
                });
            });
        });
        if self.prepare_to_leave_issue(resume, window, cx) {
            self.close_issue_editor(window, cx);
            self.open_project_move(window, cx);
        }
    }

    pub(crate) fn clean_inline_picker(&self, cx: &gpui_kit::App) -> bool {
        self.editor.as_ref().is_some_and(|editor| {
            editor.inline.is_some_and(EditTarget::saves_on_pick)
                && !editor.frozen()
                && !editor.dirty(cx)
        })
    }

    pub(super) fn dismiss_issue_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.menu = None;
        if self.clean_inline_picker(cx) {
            self.close_issue_editor(window, cx);
        }
        cx.notify();
    }

    pub(super) fn finish_inline_pick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.menu = None;
        self.menu_anchors.dismiss(window, cx);
        if self.clean_inline_picker(cx) {
            self.close_issue_editor(window, cx);
        } else {
            self.save_issue_editor(window, cx);
        }
    }
}

impl EditTarget {
    fn focus(self, board: &mut Issues, window: &mut Window, cx: &mut Context<Issues>) {
        let Some(editor) = &board.editor else { return };
        match self {
            EditTarget::ProjectMove => {}
            EditTarget::Summary => editor
                .summary
                .update(cx, |input, cx| input.focus(window, cx)),
            EditTarget::Description => editor
                .description
                .update(cx, |input, cx| input.focus(window, cx)),
            EditTarget::DueDate => editor.due.update(cx, |input, cx| input.focus(window, cx)),
            EditTarget::Parent if super::view::searches_trackers() => {
                super::view::open_parent(board, window, cx);
            }
            EditTarget::Parent => editor
                .parent
                .update(cx, |input, cx| input.focus(window, cx)),
            // The shared anchor defers popup layout until this frame's trigger
            // bounds are ready, so focus can transfer in the click itself.
            EditTarget::Property(field) => super::view::open_property(board, field, window, cx),
        }
    }
}
