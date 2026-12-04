use std::collections::{BTreeMap, BTreeSet};

use gpui_kit::App;
use subspace_api_client::projects::{HumanApprovalRule, ProjectFields, ReviewRequirements};

use super::Approvals;

pub(super) enum NamedReviewers {
    Single(Option<String>),
    Group(HumanApprovalRule),
}

impl Approvals {
    pub(in crate::project_editor) fn write(
        &self,
        fields: &mut ProjectFields,
        cx: &App,
    ) -> Result<(), &'static str> {
        if !self.can_manage() {
            return Ok(());
        }
        fields.require_frontend_design_approval =
            (!self.nett && self.design != self.original_design).then_some(self.design);
        let enabled = self.write_named_reviewers(fields, cx)?;
        fields.required_human_approval_types =
            (enabled != self.original_types).then(|| enabled.into_iter().collect());
        let models = self.model_review_requirements(cx)?;
        fields.review_requirements = (models != self.original_models).then_some(models);
        Ok(())
    }

    fn write_named_reviewers(
        &self,
        fields: &mut ProjectFields,
        cx: &App,
    ) -> Result<BTreeSet<String>, &'static str> {
        let mut enabled = self.required.clone();
        let Some(original) = &self.original_approvers else {
            return Ok(enabled);
        };
        if !self.kinds.iter().any(|kind| kind.people.is_some()) {
            return Ok(enabled);
        }

        let mut singles = BTreeMap::new();
        let mut groups = BTreeMap::new();
        for kind in self
            .kinds
            .iter()
            .filter(|kind| self.approval_enabled(&kind.id))
        {
            let Some(people) = &kind.people else { continue };
            match people.selected_reviewers(cx)? {
                NamedReviewers::Single(Some(id)) => {
                    singles.insert(kind.id.clone(), id);
                }
                NamedReviewers::Single(None) => {}
                NamedReviewers::Group(rule) => {
                    enabled.insert(kind.id.clone());
                    groups.insert(kind.id.clone(), rule);
                }
            }
        }

        let previous: BTreeMap<_, _> = original
            .iter()
            .filter(|(kind, _)| self.approval_enabled(kind))
            .map(|(kind, user)| (kind.clone(), user.clone()))
            .collect();
        fields.human_approval_approvers = (singles != previous).then_some(singles);
        if let Some(changes) = self.changed_rules(groups) {
            fields.human_approval_rules = Some(changes);
        }
        Ok(enabled)
    }

    fn changed_rules(
        &self,
        groups: BTreeMap<String, HumanApprovalRule>,
    ) -> Option<BTreeMap<String, HumanApprovalRule>> {
        let mut previous = self.original_rules.clone()?;
        previous
            .values_mut()
            .for_each(|rule| rule.rule_version = None);
        (groups != previous).then_some(groups)
    }

    fn model_review_requirements(&self, cx: &App) -> Result<ReviewRequirements, &'static str> {
        let mut entries = self
            .kinds
            .iter()
            .filter_map(|kind| kind.models.as_ref())
            .map(|rows| {
                rows.iter()
                    .map(|row| row.value(cx))
                    .collect::<Result<Vec<_>, _>>()
            });
        Ok(ReviewRequirements {
            design: entries.next().transpose()?.unwrap_or_default(),
            spec: entries.next().transpose()?.unwrap_or_default(),
            requirements: entries.next().transpose()?.unwrap_or_default(),
            general: entries.next().transpose()?.unwrap_or_default(),
        })
    }
}
