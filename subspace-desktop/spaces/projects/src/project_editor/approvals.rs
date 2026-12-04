mod load;
mod view;

use std::collections::{BTreeMap, BTreeSet};

use super::{Choices, select};
use crate::editor;
use gpui_kit::component::input::InputState;
use gpui_kit::{App, AppContext as _, Context, Entity, Focusable as _, SharedString, Window};
use subspace_api_client::documents::DocumentType;
use subspace_api_client::projects::{
    HumanApprovalRule, PlanningProject, ProjectApprovalCandidate, ProjectFields,
    ReviewRequirements, ReviewerRequirement,
};
use subspace_api_client::{Error, signed_in_generation};

const MAX_REVIEWERS: usize = 10;
const MAX_HUMAN_REVIEWERS: usize = 20;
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
    people: Option<People>,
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
            people: None,
        }
    }
}

type ApprovalOptions = (
    ReviewRequirements,
    Vec<DocumentType>,
    Result<Option<Vec<ProjectApprovalCandidate>>, Error>,
    Option<PolicyInput>,
);

struct PolicyInput {
    types: BTreeSet<String>,
    approvers: BTreeMap<String, String>,
    rules: Option<BTreeMap<String, HumanApprovalRule>>,
    can_manage: bool,
}

struct People {
    mode: Option<Choices>,
    choices: Vec<(String, String)>,
    voters: Vec<(usize, Choices)>,
}

impl People {
    fn add(&mut self, serial: usize, user: &str, window: &mut Window, cx: &mut Context<Approvals>) {
        let options: Vec<_> = self
            .choices
            .iter()
            .map(|(id, name)| (id.as_str(), name.as_str()))
            .collect();
        self.voters
            .push((serial, select(&options, user, window, cx)));
    }

    fn mode<'a>(&'a self, cx: &'a App) -> &'a str {
        self.mode
            .as_ref()
            .and_then(|mode| mode.read(cx).selected_value())
            .map_or("single", String::as_str)
    }
}

pub(super) struct Approvals {
    original_design: bool,
    original_types: BTreeSet<String>,
    original_models: ReviewRequirements,
    original_approvers: Option<BTreeMap<String, String>>,
    original_rules: Option<BTreeMap<String, HumanApprovalRule>>,
    can_manage: bool,
    nett: bool,
    design: bool,
    required: BTreeSet<String>,
    kinds: Vec<Kind>,
    serial: usize,
    loaded: bool,
    busy: bool,
    error: Option<&'static str>,
    approver_error: bool,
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
        let original_rules = project.human_approval_rules.clone();
        let nett = subspace_api_client::backend() == subspace_api_client::Backend::Nett;
        let account = signed_in_generation();
        cx.new(|cx: &mut Context<Self>| {
            let task = cx.background_spawn(async move { load::fetch(id, version, named, account) });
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
                original_rules,
                can_manage: !nett,
                nett,
                design,
                required,
                kinds: Vec::new(),
                serial: 0,
                loaded: false,
                busy: false,
                error: None,
                approver_error: false,
            }
        })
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
        if !self.loaded || self.error.is_some() || !self.can_manage {
            return Ok(());
        }
        let mut enabled = self.required.clone();
        fields.require_frontend_design_approval =
            (!self.nett && self.design != self.original_design).then_some(self.design);
        if let Some(original) = &self.original_approvers
            && self.kinds.iter().any(|kind| kind.people.is_some())
        {
            let mut selected = BTreeMap::new();
            let mut rules = BTreeMap::new();
            for kind in &self.kinds {
                if !self.approval_enabled(&kind.id) {
                    continue;
                }
                let Some(people) = &kind.people else { continue };
                let mode = people.mode(cx);
                let mut reviewers: Vec<_> = people
                    .voters
                    .iter()
                    .take(if mode == "single" {
                        1
                    } else {
                        people.voters.len()
                    })
                    .filter_map(|(_, voter)| voter.read(cx).selected_value())
                    .filter(|id| !id.is_empty())
                    .cloned()
                    .collect();
                if mode == "single" {
                    if let Some(reviewer) = reviewers.first() {
                        selected.insert(kind.id.clone(), reviewer.clone());
                    }
                } else {
                    reviewers.sort();
                    if reviewers.is_empty() || reviewers.windows(2).any(|pair| pair[0] == pair[1]) {
                        return Err("Choose distinct people for each named approval rule.");
                    }
                    enabled.insert(kind.id.clone());
                    rules.insert(
                        kind.id.clone(),
                        HumanApprovalRule {
                            mode: mode.to_owned(),
                            approvers: reviewers,
                            rule_version: None,
                        },
                    );
                }
            }
            let previous: BTreeMap<_, _> = original
                .iter()
                .filter(|(kind, _)| self.approval_enabled(kind))
                .map(|(kind, user)| (kind.clone(), user.clone()))
                .collect();
            fields.human_approval_approvers = (selected != previous).then_some(selected);
            if let Some(original) = &self.original_rules {
                let mut prior = original.clone();
                prior.values_mut().for_each(|rule| rule.rule_version = None);
                if rules != prior {
                    fields.human_approval_rules = Some(rules);
                }
            }
        }
        fields.required_human_approval_types =
            (enabled != self.original_types).then(|| enabled.into_iter().collect());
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
            self.design || self.required.contains(kind)
        } else {
            self.required.contains(kind)
        }
    }

    pub(super) fn can_manage(&self) -> bool {
        self.loaded && self.can_manage && self.error.is_none()
    }

    fn add_human(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(people) = &mut self.kinds[index].people
            && people.voters.len() < MAX_HUMAN_REVIEWERS
            && self.can_manage
            && !self.busy
        {
            self.serial += 1;
            people.add(self.serial, "", window, cx);
            cx.notify();
        }
    }

    fn remove_human(&mut self, index: usize, row: usize, cx: &mut Context<Self>) {
        if let Some(people) = &mut self.kinds[index].people
            && people.voters.len() > 1
            && self.can_manage
            && !self.busy
        {
            people.voters.retain(|(id, _)| *id != row);
            cx.notify();
        }
    }

    pub(super) fn set_busy(&mut self, busy: bool, cx: &mut Context<Self>) {
        self.busy = busy;
        cx.notify();
    }
}
