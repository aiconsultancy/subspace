use std::collections::BTreeMap;

use gpui_kit::{Context, Window};
use subspace_api_client::documents::DocumentType;
use subspace_api_client::projects::ReviewRequirements;
use subspace_api_client::{Backend, Client, Error, backend, signed_in_generation};

use super::{ApprovalOptions, Approvals, KINDS, Kind, People, PolicyInput, select};

pub(super) fn fetch(
    id: Option<String>,
    version: Option<u32>,
    named: bool,
    account: Option<u64>,
) -> Result<ApprovalOptions, Error> {
    let client = Client::new()?;
    if signed_in_generation() != account {
        return Err(Error::SignInNeeded);
    }
    if backend() == Backend::Nett {
        let id = id.ok_or(Error::InvalidResponse)?;
        let settings = client.nett_project_approval_settings(&id)?;
        if Some(settings.version) != version {
            return Err(Error::InvalidResponse);
        }
        let (types, ids) = client.nett_approval_document_types()?;
        let keys: BTreeMap<_, _> = ids.into_iter().map(|(key, id)| (id, key)).collect();
        let local = |id: String| keys.get(&id).cloned().unwrap_or(id);
        let policy = settings.approval_policy;
        let input = PolicyInput {
            types: policy
                .human_approval_type_ids
                .into_iter()
                .map(local)
                .collect(),
            approvers: policy
                .human_approval_approvers
                .into_iter()
                .map(|(id, user)| (local(id), user))
                .collect(),
            rules: policy.human_approval_rules.map(|rules| {
                rules
                    .into_iter()
                    .map(|(id, rule)| (local(id), rule))
                    .collect()
            }),
            can_manage: settings.can_manage,
        };
        return Ok((
            policy.kinds,
            types,
            Ok(Some(settings.approval_candidates)),
            Some(input),
        ));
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
            Ok(candidates) => Ok(Some(candidates)),
            Err(Error::Forbidden) => Ok(None),
            Err(error) => Err(error),
        },
        None => Ok(None),
    };
    Ok((models, types, candidates, None))
}

impl Approvals {
    pub(super) fn finish_loading(
        &mut self,
        result: Result<ApprovalOptions, Error>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.loaded = true;
        match result {
            Ok((models, types, candidates, policy)) => {
                if let Some(policy) = policy {
                    self.required = policy.types.clone();
                    self.original_types = policy.types;
                    self.original_approvers = Some(policy.approvers);
                    self.original_rules = policy.rules;
                    self.can_manage = policy.can_manage;
                }
                self.original_models = models;
                self.kinds = self.entries(types, window, cx);
                self.approver_error = candidates.is_err();
                if let (Ok(Some(people)), Some(original)) = (candidates, &self.original_approvers) {
                    let mut options = vec![(String::new(), "Choose a reviewer".into())];
                    options.extend(
                        people
                            .into_iter()
                            .map(|person| (person.user_id, person.display_name)),
                    );
                    for kind in &mut self.kinds {
                        let group = self
                            .original_rules
                            .as_ref()
                            .and_then(|rules| rules.get(&kind.id));
                        let mode = group.map_or("single", |rule| rule.mode.as_str());
                        let original_id = original.get(&kind.id).map_or("", String::as_str);
                        let ids = group.map_or_else(
                            || vec![original_id.to_owned()],
                            |rule| rule.approvers.clone(),
                        );
                        let mut choices = options.clone();
                        choices[0].1 = "Any eligible human".into();
                        for id in &ids {
                            if !choices.iter().any(|(choice, _)| choice == id) {
                                choices.push((id.clone(), "Unavailable reviewer".into()));
                            }
                        }
                        let mode = self.original_rules.is_some().then(|| {
                            select(
                                &[
                                    ("single", "Single reviewer or any human"),
                                    ("any", "Any named reviewer"),
                                    ("all", "All named reviewers"),
                                ],
                                mode,
                                window,
                                cx,
                            )
                        });
                        if let Some(mode) = &mode {
                            cx.observe(mode, |_, _, cx| cx.notify()).detach();
                        }
                        let mut voters = People {
                            mode,
                            choices,
                            voters: Vec::new(),
                        };
                        for id in &ids {
                            self.serial += 1;
                            voters.add(self.serial, id, window, cx);
                        }
                        kind.people = Some(voters);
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
                people: None,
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
                .filter(|entry| {
                    !KINDS.iter().any(|(key, _)| *key == entry.id)
                        && (entry.is_active || self.required.contains(&entry.id))
                })
                .map(Kind::from_catalogue),
        );
        kinds
    }
}
