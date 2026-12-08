//! Menu rows for the shared repository picker.

use crate::menu::MenuOption;

use super::{
    FILTER_LABEL, FILTER_SECTION, FILTER_VALUE, PickerView, REPO_PREFIX, SEARCH_ALL_LABEL,
    SEARCH_ALL_VALUE, is_favourite,
};

const MAX_ORGANISATION_RESULTS: usize = 30;

/// The options in order: the filter, the favourites that match the query,
/// then the results that are not favourites yet.
pub fn options(view: &PickerView) -> Vec<MenuOption> {
    picker_options(view, None)
}

pub(super) fn picker_options(view: &PickerView, search_all: Option<bool>) -> Vec<MenuOption> {
    let query = view.query.trim().to_lowercase();
    let mut options: Vec<MenuOption> = view
        .filter
        .map(|on| MenuOption {
            section: Some(FILTER_SECTION.into()),
            ..MenuOption::new(FILTER_VALUE, FILTER_LABEL).checked(on)
        })
        .into_iter()
        .collect();
    options.extend(search_all.map(|on| MenuOption {
        section: Some("Search scope".into()),
        ..MenuOption::new(SEARCH_ALL_VALUE, SEARCH_ALL_LABEL).checked(on)
    }));
    options.extend(
        view.favourites
            .iter()
            .filter(|repo| query.is_empty() || repo.to_lowercase().contains(&query))
            .map(|repo| repo_option(repo, true, "Favourites")),
    );
    let found = match (search_all, query.is_empty()) {
        (Some(false), _) => "Organisation repositories",
        (_, true) => "Your repositories",
        (_, false) => "GitHub results",
    };
    let limit = if search_all == Some(false) {
        MAX_ORGANISATION_RESULTS
    } else {
        usize::MAX
    };
    options.extend(
        view.results
            .iter()
            .flatten()
            .filter(|repo| !is_favourite(&view.favourites, repo))
            .take(limit)
            .map(|repo| repo_option(repo, false, found)),
    );
    options
}

fn repo_option(repo: &str, starred: bool, section: &'static str) -> MenuOption {
    MenuOption {
        starred: Some(starred),
        section: Some(section.into()),
        ..MenuOption::new(format!("{REPO_PREFIX}{repo}"), repo.to_owned())
    }
}
