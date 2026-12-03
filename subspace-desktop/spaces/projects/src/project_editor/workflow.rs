mod view;

use super::{Choices, select};
use crate::editor;
use gpui_kit::component::input::InputState;
use gpui_kit::{App, AppContext as _, Context, Entity, Task, Window};
use subspace_api_client::model::WorkflowState;
use subspace_api_client::projects::{
    CycleSettings, PlanningProject, PlanningWriteError, WorkflowChange, WorkflowStateInput,
};
use subspace_api_client::{Client, Error, signed_in_generation};

const MAX_WORKFLOW_STATES: usize = 50;

const SCALES: [(&str, &str); 5] = [
    ("notUsed", "Not used"),
    ("fibonacci", "Fibonacci"),
    ("exponential", "Exponential"),
    ("linear", "Linear"),
    ("tShirt", "T-shirt sizes"),
];
const DAYS: [(&str, &str); 7] = [
    ("monday", "Monday"),
    ("tuesday", "Tuesday"),
    ("wednesday", "Wednesday"),
    ("thursday", "Thursday"),
    ("friday", "Friday"),
    ("saturday", "Saturday"),
    ("sunday", "Sunday"),
];
const WEEKS: [(&str, &str); 8] = [
    ("1", "1"),
    ("2", "2"),
    ("3", "3"),
    ("4", "4"),
    ("5", "5"),
    ("6", "6"),
    ("7", "7"),
    ("8", "8"),
];
const KINDS: [(&str, &str); 7] = [
    ("triage", "Triage"),
    ("backlog", "Backlog"),
    ("unstarted", "To do"),
    ("started", "In progress"),
    ("completed", "Done"),
    ("canceled", "Cancelled"),
    ("duplicate", "Duplicate"),
];

struct StateDraft {
    serial: usize,
    id: Option<String>,
    name: Entity<InputState>,
    kind: String,
}

struct CycleDraft {
    enabled: bool,
    weeks: Choices,
    day: Choices,
    ahead: Choices,
    carry: bool,
}

impl CycleDraft {
    fn new(settings: &CycleSettings, window: &mut Window, cx: &mut Context<Workflow>) -> Self {
        Self {
            enabled: settings.enabled,
            carry: settings.carry_over,
            weeks: select(&WEEKS, &settings.length_weeks.to_string(), window, cx),
            day: select(&DAYS, &settings.start_day, window, cx),
            ahead: select(&WEEKS[..4], &settings.cycles_ahead.to_string(), window, cx),
        }
    }

    fn value(&self, cx: &App) -> Option<CycleSettings> {
        Some(CycleSettings {
            enabled: self.enabled,
            length_weeks: self.weeks.read(cx).selected_value()?.parse().ok()?,
            start_day: self.day.read(cx).selected_value()?.clone(),
            cycles_ahead: self.ahead.read(cx).selected_value()?.parse().ok()?,
            carry_over: self.carry,
        })
    }
}

pub(super) struct Workflow {
    project: PlanningProject,
    version: u32,
    scale: Choices,
    cycles: CycleDraft,
    kind: Choices,
    states: Option<Vec<StateDraft>>,
    initial: Option<usize>,
    serial: usize,
    task: Option<Task<()>>,
    estimate_preview: Option<(String, u32)>,
    message: Option<String>,
    busy: bool,
}

impl Workflow {
    pub(super) fn load<T: 'static>(
        project: &PlanningProject,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Option<Entity<Self>> {
        let version = project.version?;
        let scale = project.estimate_scale.as_deref()?;
        let cycles = project.cycle_settings.as_ref()?;
        Some(cx.new(|cx| {
            let mut workflow = Self {
                project: project.clone(),
                version,
                scale: select(&SCALES, scale, window, cx),
                cycles: CycleDraft::new(cycles, window, cx),
                kind: select(&KINDS, "unstarted", window, cx),
                states: None,
                initial: None,
                serial: 0,
                task: None,
                estimate_preview: None,
                message: None,
                busy: false,
            };
            workflow.load_states(window, cx);
            workflow
        }))
    }

    fn load_states(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let project = self.project.id.clone();
        let account = signed_in_generation();
        let task = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(Error::SignInNeeded);
            }
            client.planning_workflow_states(&project)
        });
        self.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, window, cx| {
                if signed_in_generation() != account {
                    return;
                }
                this.task = None;
                match result {
                    Ok(states) => this.finish_states(states, window, cx),
                    Err(error) => this.message = Some(error.to_string()),
                }
                cx.notify();
            });
        }));
    }

    fn finish_states(
        &mut self,
        states: Vec<WorkflowState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.initial = None;
        self.states = Some(
            states
                .into_iter()
                .map(|state| {
                    self.serial += 1;
                    if state.is_default {
                        self.initial = Some(self.serial);
                    }
                    StateDraft {
                        serial: self.serial,
                        id: Some(state.id),
                        kind: state.kind,
                        name: editor::input(&state.name, "", window, cx),
                    }
                })
                .collect(),
        );
    }

    pub(super) fn version(&self) -> u32 {
        self.version
    }

    pub(super) fn accept_checkout_version(&mut self, version: u32, cx: &mut Context<Self>) {
        self.version = version;
        self.project.version = Some(version);
        cx.notify();
    }

    pub(super) fn project(&self) -> &PlanningProject {
        &self.project
    }

    pub(super) fn pending(&self) -> bool {
        self.task.is_some()
    }

    pub(super) fn set_busy(&mut self, value: bool, cx: &mut Context<Self>) {
        self.busy = value;
        cx.notify();
    }

    fn disabled(&self) -> bool {
        self.busy || self.pending()
    }

    fn preview_estimates(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(scale) = self.scale.read(cx).selected_value().cloned() else {
            return;
        };
        let project = self.project.id.clone();
        let account = signed_in_generation();
        let task = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(Error::SignInNeeded);
            }
            let count = client.preview_estimate_scale(&project, &scale)?;
            Ok((scale, count))
        });
        self.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, _, cx| {
                if signed_in_generation() != account {
                    return;
                }
                this.task = None;
                match result {
                    Ok(preview) => this.estimate_preview = Some(preview),
                    Err(error) => this.message = Some(error.to_string()),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn save(&mut self, change: WorkflowChange, window: &mut Window, cx: &mut Context<Self>) {
        if self.disabled() {
            return;
        }
        let reload_states = matches!(change, WorkflowChange::States(_));
        let project = self.project.id.clone();
        let version = self.version;
        let account = signed_in_generation();
        let task = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(PlanningWriteError::Read(Error::SignInNeeded));
            }
            client.change_workflow(&project, version, &change)
        });
        self.estimate_preview = None;
        self.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, window, cx| {
                if signed_in_generation() != account {
                    return;
                }
                this.task = None;
                match result {
                    Ok(project) => {
                        if let Some(version) = project.version {
                            this.version = version;
                        }
                        this.project = project;
                        this.message = Some("Issue workflow saved.".into());
                        if reload_states {
                            this.load_states(window, cx);
                        }
                    }
                    Err(error) => this.message = Some(error.to_string()),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn add_status(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(kind) = self.kind.read(cx).selected_value().cloned() else {
            return;
        };
        let Some(states) = &mut self.states else {
            return;
        };
        self.serial += 1;
        states.push(StateDraft {
            serial: self.serial,
            id: None,
            name: editor::input("", "Status name", window, cx),
            kind,
        });
        cx.notify();
    }

    fn save_states(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(states) = &self.states else { return };
        let values = states
            .iter()
            .map(|state| WorkflowStateInput {
                id: state.id.clone(),
                name: state.name.read(cx).value().trim().to_owned(),
                kind: state.kind.clone(),
                is_default: self.initial == Some(state.serial),
            })
            .collect::<Vec<_>>();
        if values.iter().any(|state| state.name.is_empty()) {
            self.message = Some("Enter a name for every issue status.".into());
            cx.notify();
        } else {
            self.save(WorkflowChange::States(values), window, cx);
        }
    }
}
