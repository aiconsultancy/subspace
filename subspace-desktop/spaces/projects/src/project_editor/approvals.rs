mod view;

use std::collections::{BTreeMap, BTreeSet};

use super::{Choices, select};
use crate::editor;
use gpui_kit::component::input::InputState;
use gpui_kit::{App, AppContext as _, Context, Entity, Focusable as _, SharedString, Window};
use subspace_api_client::documents::DocumentType;
use subspace_api_client::projects::{
    PlanningProject, ProjectApprovalCandidate, ProjectFields, ReviewRequirements,
    ReviewerRequirement,
};
use subspace_api_client::{Client, Error, signed_in_generation};

const MAX_REVIEWERS: usize = 10;
const MAX_MODEL_LENGTH: usize = 100;

const KINDS: [(&str, &str); 4] = [
    ("design", "Design"),
    ("spec", "Specification"),
    ("requirements", "Requirements"),
    ("general", "General"),
];
const LEVELS: [(&str, &str); 7] = [
    ("", "Any level"),
    ("minimal", "Minimal"),
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "Extra high"),
    ("max", "Max"),
];
const APPROVAL_HELP: &str = "When an agent publishes a revision that requires approval, it goes to Decisions automatically. A person approves it before work starts or is marked ready for agents.";
const DESIGN_HELP: &str = "An agent's Design revision goes to Decisions automatically. This applies to frontend issues, where a current design with a screenshot must be approved before work starts or is marked ready for agents.";

struct Row {
    serial: usize,
    model: Entity<InputState>,
    reasoning: Choices,
}

impl Row {
    fn new(
        serial: usize,
        value: &ReviewerRequirement,
        window: &mut Window,
        cx: &mut Context<Approvals>,
    ) -> Self {
        Self {
            serial,
            model: editor::input(&value.model, "Enter model ID", window, cx),
            reasoning: select(
                &LEVELS,
                value.reasoning.as_deref().unwrap_or_default(),
                window,
                cx,
            ),
        }
    }

    fn value(&self, cx: &App) -> Result<ReviewerRequirement, &'static str> {
        let value = self.model.read(cx).value();
        let model = value.trim();
        if model.encode_utf16().count() > MAX_MODEL_LENGTH
            || !model.chars().any(char::is_alphanumeric)
        {
            return Err("Enter a reviewer model of 1 to 100 characters.");
        }
        let reasoning = self
            .reasoning
            .read(cx)
            .selected_value()
            .cloned()
            .filter(|level| !level.is_empty());
        Ok(ReviewerRequirement {
            model: model.to_owned(),
            reasoning,
        })
    }
}

struct Kind {
    id: String,
    label: SharedString,
    models: Option<Vec<Row>>,
    approver: Option<Choices>,
}

impl Kind {
    fn from_catalogue(entry: DocumentType) -> Self {
        let label = if entry.is_active {
            entry.name.into()
        } else {
            format!("{} · Retired", entry.name).into()
        };
        Self {
            id: entry.id,
            label,
            models: None,
            approver: None,
        }
    }
}

type ApprovalOptions = (
    ReviewRequirements,
    Vec<DocumentType>,
    Option<Vec<ProjectApprovalCandidate>>,
);

pub(super) struct Approvals {
    original_design: bool,
    original_types: BTreeSet<String>,
    original_models: ReviewRequirements,
    original_approvers: Option<BTreeMap<String, String>>,
    design: bool,
    required: BTreeSet<String>,
    kinds: Vec<Kind>,
    serial: usize,
    loaded: bool,
    busy: bool,
    error: Option<&'static str>,
}

impl Approvals {
    pub(super) fn load<T: 'static>(
        project: &PlanningProject,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Entity<Self> {
        let id = (!project.id.is_empty()).then(|| project.id.clone());
        let version = project.version;
        let design = project.require_frontend_design_approval.unwrap_or_default();
        let required = project
            .required_human_approval_types
            .clone()
            .unwrap_or_default()
            .into_iter()
            .collect::<BTreeSet<_>>();
        let original_approvers = project.human_approval_approvers.clone();
        let named = original_approvers.is_some();
        let account = signed_in_generation();
        cx.new(|cx: &mut Context<Self>| {
            let task = cx.background_spawn(async move {
                let client = Client::new()?;
                if signed_in_generation() != account {
                    return Err(Error::SignInNeeded);
                }
                let models = if let Some(id) = &id {
                    let (current, models) = client.project_review_requirements(id)?;
                    if Some(current) != version {
                        return Err(Error::InvalidResponse);
                    }
                    models
                } else {
                    ReviewRequirements::default()
                };
                let types = client
                    .all_document_types(true)?
                    .items
                    .into_iter()
                    .map(|row| row.choice)
                    .collect::<Vec<_>>();
                let candidates = match id.filter(|_| named) {
                    Some(id) => match client.project_approval_candidates(&id) {
                        Ok(candidates) => Some(candidates),
                        Err(Error::Forbidden) => None,
                        Err(error) => return Err(error),
                    },
                    None => None,
                };
                Ok((models, types, candidates))
            });
            cx.spawn_in(window, async move |owner, cx| {
                let result = task.await;
                _ = owner.update_in(cx, |this, window, cx| {
                    if signed_in_generation() == account {
                        this.finish_loading(result, window, cx);
                    }
                });
            })
            .detach();
            Self {
                original_design: design,
                original_types: required.clone(),
                original_models: ReviewRequirements::default(),
                original_approvers,
                design,
                required,
                kinds: Vec::new(),
                serial: 0,
                loaded: false,
                busy: false,
                error: None,
            }
        })
    }

    fn finish_loading(
        &mut self,
        result: Result<ApprovalOptions, Error>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.loaded = true;
        match result {
            Ok((models, types, candidates)) => {
                self.original_models = models;
                self.kinds = self.entries(types, window, cx);
                if let Some(people) = candidates {
                    let mut options = vec![("", "Any human")];
                    options.extend(
                        people
                            .iter()
                            .map(|person| (person.user_id.as_str(), person.display_name.as_str())),
                    );
                    let original = self
                        .original_approvers
                        .as_ref()
                        .expect("named approver support");
                    for kind in &mut self.kinds {
                        let current = original
                            .get(&kind.id)
                            .map(String::as_str)
                            .unwrap_or_default();
                        let mut choices = options.clone();
                        if !choices.iter().any(|(id, _)| *id == current) {
                            choices.push((current, "Unavailable approver"));
                        }
                        kind.approver = Some(select(&choices, current, window, cx));
                    }
                }
            }
            Err(_) => {
                self.error =
                    Some("Approval settings could not be loaded. Reopen this project to try again.")
            }
        }
        cx.notify();
    }

    fn entries(
        &mut self,
        types: Vec<DocumentType>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<Kind> {
        let built_in = [
            self.original_models.design.clone(),
            self.original_models.spec.clone(),
            self.original_models.requirements.clone(),
            self.original_models.general.clone(),
        ];
        let mut kinds: Vec<_> = KINDS
            .into_iter()
            .zip(built_in)
            .map(|((id, label), rows)| Kind {
                id: id.into(),
                label: label.into(),
                approver: None,
                models: Some(
                    rows.iter()
                        .map(|row| self.new_row(row, window, cx))
                        .collect(),
                ),
            })
            .collect();
        kinds.extend(
            types
                .into_iter()
                .filter(|entry| entry.is_active || self.required.contains(&entry.id))
                .map(Kind::from_catalogue),
        );
        kinds
    }

    fn new_row(
        &mut self,
        value: &ReviewerRequirement,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Row {
        self.serial += 1;
        Row::new(self.serial, value, window, cx)
    }

    fn add_row(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy
            || !self.kinds[index]
                .models
                .as_ref()
                .is_some_and(|rows| rows.len() < MAX_REVIEWERS)
        {
            return;
        }
        let row = self.new_row(
            &ReviewerRequirement {
                model: String::new(),
                reasoning: None,
            },
            window,
            cx,
        );
        row.model.read(cx).focus_handle(cx).focus(window, cx);
        if let Some(rows) = &mut self.kinds[index].models {
            rows.push(row);
        }
        cx.notify();
    }

    pub(super) fn write(&self, fields: &mut ProjectFields, cx: &App) -> Result<(), &'static str> {
        if !self.loaded || self.error.is_some() {
            return Ok(());
        }
        fields.require_frontend_design_approval =
            (self.design != self.original_design).then_some(self.design);
        fields.required_human_approval_types =
            (self.required != self.original_types).then(|| self.required.iter().cloned().collect());
        if let Some(original) = &self.original_approvers
            && self.kinds.iter().any(|kind| kind.approver.is_some())
        {
            let selected: BTreeMap<_, _> = self
                .kinds
                .iter()
                .filter(|kind| self.approval_enabled(&kind.id))
                .filter_map(|kind| {
                    kind.approver
                        .as_ref()
                        .and_then(|picker| picker.read(cx).selected_value())
                        .filter(|id| !id.is_empty())
                        .map(|id| (kind.id.clone(), id.clone()))
                })
                .collect();
            let previous: BTreeMap<_, _> = original
                .iter()
                .filter(|(kind, _)| self.approval_enabled(kind))
                .map(|(kind, user)| (kind.clone(), user.clone()))
                .collect();
            fields.human_approval_approvers = (selected != previous).then_some(selected);
        }
        let mut entries = self
            .kinds
            .iter()
            .filter_map(|kind| kind.models.as_ref())
            .map(|rows| {
                rows.iter()
                    .map(|row| row.value(cx))
                    .collect::<Result<Vec<_>, _>>()
            });
        let policies = ReviewRequirements {
            design: entries.next().transpose()?.unwrap_or_default(),
            spec: entries.next().transpose()?.unwrap_or_default(),
            requirements: entries.next().transpose()?.unwrap_or_default(),
            general: entries.next().transpose()?.unwrap_or_default(),
        };
        fields.review_requirements = (policies != self.original_models).then_some(policies);
        Ok(())
    }

    fn approval_enabled(&self, kind: &str) -> bool {
        if kind == "design" {
            self.design
        } else {
            self.required.contains(kind)
        }
    }

    pub(super) fn set_busy(&mut self, busy: bool, cx: &mut Context<Self>) {
        self.busy = busy;
        cx.notify();
    }
}
