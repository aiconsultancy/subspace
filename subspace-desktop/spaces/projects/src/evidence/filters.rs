use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{IntoElement as _, WeakEntity};
use subspace_api_client::project_evidence::{
    ProjectEvidenceGroupBy as GroupBy, ProjectEvidenceState as State,
};
use subspace_framework::dashboard::{
    action::{Intent, action_button},
    anchored,
    overflow_toolbar::{OverflowUnit, PopupEntry},
};

use super::Filters;
use crate::Projects;

const GROUPS: [(GroupBy, &str, &str); 3] = [
    (GroupBy::Tracker, "Tracker", "Group by tracker"),
    (GroupBy::Milestone, "Milestone", "Group by milestone"),
    (GroupBy::None, "None", "No grouping"),
];
const STATES: [(State, &str); 3] = [
    (State::All, "All states"),
    (State::Completed, "Done"),
    (State::Open, "Open"),
];

impl Filters {
    pub(super) fn units(self, owner: &WeakEntity<Projects>) -> [OverflowUnit; 2] {
        let groups = GROUPS.map(|(group_by, label, _)| (label, Self { group_by, ..self }));
        let states = STATES.map(|(state, label)| (label, Self { state, ..self }));
        let (_, _, group_label) = GROUPS
            .iter()
            .find(|(group, _, _)| *group == self.group_by)
            .copied()
            .unwrap_or(GROUPS[0]);
        let (_, state_label) = STATES
            .iter()
            .find(|(state, _)| *state == self.state)
            .copied()
            .unwrap_or(STATES[0]);
        [
            self.unit(("project-evidence-group-by", group_label), groups, owner),
            self.unit(("project-evidence-state", state_label), states, owner),
        ]
    }

    fn unit(
        self,
        (id, label): (&'static str, &'static str),
        choices: [(&'static str, Self); 3],
        owner: &WeakEntity<Projects>,
    ) -> OverflowUnit {
        let entries = choices.map(|(label, filters)| {
            let owner = owner.clone();
            move || {
                let owner = owner.clone();
                PopupMenuItem::new(label)
                    .checked(filters == self)
                    .on_click(move |_, _, cx| {
                        _ = owner.update(cx, |board, cx| board.filter_evidence(filters, cx));
                    })
            }
        });
        let inline = entries.clone();
        OverflowUnit::inline(
            id,
            OverflowUnit::UNMEASURED_WIDTH,
            move |_, _| {
                let entries = inline.clone();
                let button = action_button(id, Intent::Quiet, None, label).dropdown_caret(true);
                anchored::dropdown_menu(button, move |menu, _, _| {
                    entries.iter().fold(menu, |menu, entry| menu.item(entry()))
                })
                .into_any_element()
            },
            entries.into_iter().map(PopupEntry::new).collect(),
        )
    }

    pub(super) fn parse(group: &str, state: &str) -> Option<Self> {
        Some(Self {
            group_by: GROUPS
                .iter()
                .find(|(value, _, _)| value.as_str() == group)?
                .0,
            state: STATES.iter().find(|(value, _)| value.as_str() == state)?.0,
        })
    }
}
