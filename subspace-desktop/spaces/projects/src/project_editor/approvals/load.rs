use gpui_kit::{Context, Window};
use subspace_api_client::documents::DocumentType;
use subspace_api_client::projects::ReviewRequirements;
use subspace_api_client::{Client, Error, signed_in_generation};

use super::{ApprovalOptions, Approvals, KINDS, Kind, select};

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
    Ok((models, types, candidates))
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
            Ok((models, types, candidates)) => {
                self.original_models = models;
                self.kinds = self.entries(types, window, cx);
                self.approver_error = candidates.is_err();
                if let (Ok(Some(people)), Some(original)) = (candidates, &self.original_approvers) {
                    let mut options = vec![("", "Any human")];
                    options.extend(
                        people
                            .iter()
                            .map(|person| (person.user_id.as_str(), person.display_name.as_str())),
                    );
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
}
