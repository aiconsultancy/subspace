//! A versioned editor for the project shown in Overview.

mod approvals;
mod controls;
mod dialog_view;
mod ownership;
mod payload;
mod workflow;

pub(super) use dialog_view::render;

use gpui_kit::component::input::{InputState, TextareaState};
use gpui_kit::component::select::{SearchableVec, SelectItem, SelectState};
use gpui_kit::{
    App, AppContext as _, Context, Entity, Focusable as _, IntoElement, ParentElement as _,
    SharedString, Window,
};
use subspace_api_client::{Backend, backend, projects::PlanningProject};
use subspace_framework::dashboard::{Tokens, feedback, segmented};

use crate::{Projects, editor};

pub(super) const STAGES: [(&str, &str); 6] = [
    ("backlog", "Backlog"),
    ("planned", "Planned"),
    ("started", "Started"),
    ("paused", "Paused"),
    ("completed", "Completed"),
    ("canceled", "Cancelled"),
];

const PRIORITIES: [(&str, &str); 5] = [
    ("0", "None"),
    ("1", "Urgent"),
    ("2", "High"),
    ("3", "Normal"),
    ("4", "Low"),
];
const DESCRIPTION_MIN_ROWS: usize = 6;
const DESCRIPTION_MAX_ROWS: usize = 12;

#[derive(Clone)]
struct Choice {
    key: String,
    label: SharedString,
}

impl SelectItem for Choice {
    type Value = String;

    fn value(&self) -> &Self::Value {
        &self.key
    }

    fn title(&self) -> SharedString {
        self.label.clone()
    }
}

type Choices = Entity<SelectState<SearchableVec<Choice>>>;

pub(super) struct Form {
    before: PlanningProject,
    version: u32,
    name: Entity<InputState>,
    description: Entity<TextareaState>,
    status: Choices,
    priority: Choices,
    start: Entity<InputState>,
    target: Entity<InputState>,
    key: Option<Entity<InputState>>,
    approvals: Option<Entity<approvals::Approvals>>,
    ownership: Option<Entity<ownership::Ownership>>,
    workflow: Option<Entity<workflow::Workflow>>,
    page: Page,
    approval_only: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Page {
    Details,
    Approvals,
    Workflow,
}

pub(super) trait FormOwner: Sized + 'static {
    fn project_form_mut(&mut self) -> Option<&mut Form>;
}

impl Form {
    pub(super) fn new<T: 'static>(
        project: &PlanningProject,
        version: u32,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Self {
        let name = editor::input(&project.name, "", window, cx);
        let description = cx.new(|cx| {
            let mut input = TextareaState::new(window, cx);
            input.set_auto_grow(DESCRIPTION_MIN_ROWS, DESCRIPTION_MAX_ROWS, cx);
            input.set_value(
                project.description.as_deref().unwrap_or_default(),
                window,
                cx,
            );
            input
        });
        name.read(cx).focus_handle(cx).focus(window, cx);
        Self {
            before: project.clone(),
            version,
            name,
            description,
            status: select(&STAGES, &project.status, window, cx),
            priority: select(&PRIORITIES, &project.priority.to_string(), window, cx),
            start: editor::input(
                project.start_date.as_deref().unwrap_or_default(),
                "YYYY-MM-DD",
                window,
                cx,
            ),
            target: editor::input(
                project.target_date.as_deref().unwrap_or_default(),
                "YYYY-MM-DD",
                window,
                cx,
            ),
            key: None,
            approvals: (backend() == Backend::Subspace
                && project.required_human_approval_types.is_some())
            .then(|| approvals::Approvals::load(project, window, cx)),
            ownership: (backend() == Backend::Subspace
                && project.required_human_approval_types.is_some())
            .then(|| ownership::Ownership::load(project, window, cx)),
            workflow: if backend() == Backend::Subspace {
                workflow::Workflow::load(project, window, cx)
            } else {
                None
            },
            page: Page::Details,
            approval_only: false,
        }
    }

    pub(super) fn for_settings<T: 'static>(
        project: &PlanningProject,
        version: u32,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Self {
        let mut form = Self::new(project, version, window, cx);
        if backend() == Backend::Nett {
            let approvals = approvals::Approvals::load(project, window, cx);
            cx.observe(&approvals, |_, _, cx| cx.notify()).detach();
            form.approvals = Some(approvals);
            form.approval_only = true;
            form.page = Page::Approvals;
        }
        form
    }

    pub(super) fn create<T: 'static>(
        supports_approvals: bool,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Self {
        let project = PlanningProject {
            status: "backlog".to_owned(),
            required_human_approval_types: supports_approvals.then(Vec::new),
            require_frontend_design_approval: supports_approvals.then_some(false),
            ..Default::default()
        };
        let mut form = Self::new(&project, 0, window, cx);
        form.key = Some(editor::input("", "e.g. OBS", window, cx));
        form
    }

    pub(super) fn version(&self, cx: &App) -> u32 {
        self.workflow
            .as_ref()
            .map_or(self.version, |workflow| workflow.read(cx).version())
    }

    pub(super) fn accept_checkout_version(&mut self, previous: u32, version: u32, cx: &mut App) {
        if self.version(cx) == previous {
            self.version = version;
            if let Some(workflow) = &self.workflow {
                workflow.update(cx, |workflow, cx| {
                    workflow.accept_checkout_version(version, cx)
                });
            }
        }
    }

    pub(super) fn workflow_pending(&self, cx: &App) -> bool {
        self.workflow
            .as_ref()
            .is_some_and(|workflow| workflow.read(cx).pending())
    }

    pub(super) fn workflow_project<'a>(&self, cx: &'a App) -> Option<&'a PlanningProject> {
        self.workflow
            .as_ref()
            .map(|workflow| workflow.read(cx).project())
    }

    pub(super) fn body<T: FormOwner>(
        &self,
        busy: bool,
        tokens: &Tokens,
        cx: &Context<T>,
    ) -> impl IntoElement {
        use gpui_kit::Styled as _;
        use gpui_kit::component::v_flex;

        v_flex()
            .gap_3()
            .children(self.tabs(tokens, cx))
            .children(
                (self.page == Page::Details)
                    .then(|| controls::form_body(self, busy).children(self.ownership.clone())),
            )
            .children(
                (self.page == Page::Approvals)
                    .then(|| self.approvals.clone())
                    .flatten(),
            )
            .children(
                (self.page == Page::Workflow)
                    .then(|| self.workflow.clone())
                    .flatten(),
            )
            .children(
                (self.page == Page::Workflow && self.workflow.is_none()).then(|| {
                    feedback::empty_line(
                        tokens,
                        "new-project-workflow",
                        "Create the project to configure its issue workflow.",
                    )
                }),
            )
    }

    fn tabs<T: FormOwner>(&self, tokens: &Tokens, cx: &Context<T>) -> Option<impl IntoElement> {
        let owner = cx.entity().downgrade();
        let show_workflow = self.workflow.is_some() || self.key.is_some();
        (!self.approval_only && (self.approvals.is_some() || show_workflow)).then(|| {
            let mut labels = vec!["Details"];
            if self.approvals.is_some() {
                labels.push("Approvals");
            }
            if show_workflow {
                labels.push("Issue workflow");
            }
            let pages = labels
                .iter()
                .map(|label| match *label {
                    "Approvals" => Page::Approvals,
                    "Issue workflow" => Page::Workflow,
                    _ => Page::Details,
                })
                .collect::<Vec<_>>();
            let selected = pages.iter().position(|page| *page == self.page);
            segmented::control(
                "project-form-tabs",
                labels.into_iter().map(segmented::Segment::new),
                selected,
                tokens,
                move |index, _, _, cx| {
                    _ = owner.update(cx, |owner, cx| {
                        if let Some(form) = owner.project_form_mut() {
                            form.page = pages[index];
                            cx.notify();
                        }
                    });
                },
            )
        })
    }

    pub(super) fn approval_settings_editable(&self, cx: &App) -> bool {
        !self.approval_only
            || self
                .approvals
                .as_ref()
                .is_some_and(|approval| approval.read(cx).can_manage())
    }

    pub(super) fn set_busy(&self, busy: bool, cx: &mut App) {
        if let Some(approvals) = &self.approvals {
            approvals.update(cx, |approval, cx| approval.set_busy(busy, cx));
        }
        if let Some(ownership) = &self.ownership {
            ownership.update(cx, |ownership, cx| ownership.set_busy(busy, cx));
        }
        if let Some(workflow) = &self.workflow {
            workflow.update(cx, |workflow, cx| workflow.set_busy(busy, cx));
        }
    }
}

fn select<T: 'static>(
    options: &[(&str, &str)],
    selected: &str,
    window: &mut Window,
    cx: &mut Context<T>,
) -> Choices {
    let choices: Vec<_> = options
        .iter()
        .map(|(key, label)| Choice {
            key: (*key).into(),
            label: SharedString::from((*label).to_owned()),
        })
        .collect();
    cx.new(|cx| {
        let mut state = SelectState::new(SearchableVec::new(choices), None, window, cx);
        state.set_selected_value(&selected.to_owned(), window, cx);
        state
    })
}

impl FormOwner for Projects {
    fn project_form_mut(&mut self) -> Option<&mut Form> {
        match self.editor.as_mut()? {
            editor::Editor::Project(form) => Some(form),
            _ => None,
        }
    }
}

// qual:allow(coupling, oi) reason: "The project editor binds the selected API record to the Space's shared dialog."
impl Projects {
    pub(super) fn open_project_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(project) = self.editable_project() else {
            return;
        };
        let Some(version) = project.version else {
            return;
        };
        let form = Form::new(project, version, window, cx);
        self.error = None;
        self.editor = Some(editor::Editor::Project(Box::new(form)));
        cx.notify();
    }
}
