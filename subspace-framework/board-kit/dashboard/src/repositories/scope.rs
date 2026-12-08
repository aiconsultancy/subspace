//! Organisation repository inventory and setup for the shared picker.

use std::sync::{Arc, Mutex};

use super::PickerSetup;

/// Loads the active account's organisation repositories in display order.
pub type OrganisationRepositories = Arc<dyn Fn() -> Result<Vec<String>, String> + Send + Sync>;

const MAX_RESULTS: usize = 30;

/// Adds an organisation-only default to the standard repository search.
pub struct ScopedPickerSetup {
    pub(super) setup: PickerSetup,
    pub(super) organisations: Option<OrganisationRepositories>,
}

impl PickerSetup {
    pub fn with_organisation_repositories(
        self,
        organisations: OrganisationRepositories,
    ) -> ScopedPickerSetup {
        ScopedPickerSetup {
            setup: self,
            organisations: Some(organisations),
        }
    }
}

/// One membership inventory per open picker, reused while the user types.
pub(super) struct OrganisationSearch {
    load: OrganisationRepositories,
    repositories: Mutex<Option<Vec<String>>>,
}

impl OrganisationSearch {
    pub(super) fn new(load: OrganisationRepositories) -> Self {
        Self {
            load,
            repositories: Mutex::default(),
        }
    }

    pub(super) fn search(&self, query: &str) -> Result<Vec<String>, String> {
        let mut repositories = self
            .repositories
            .lock()
            .map_err(|_| "Could not read organisation repositories.")?;
        if repositories.is_none() {
            *repositories = Some((self.load)()?);
        }
        let query = query.trim().to_lowercase();
        Ok(repositories
            .iter()
            .flatten()
            .filter(|repo| repo.to_lowercase().contains(&query))
            .take(MAX_RESULTS)
            .cloned()
            .collect())
    }
}
