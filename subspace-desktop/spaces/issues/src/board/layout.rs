use super::{FOLDED_PREF, UNFOLDED_PREF};
use crate::lines::Folds;
use std::collections::HashMap;
use subspace_framework::dashboard::prefs;

/// Group visibility in the list. A search has its own temporary folds.
pub(crate) struct ListLayout {
    pub(crate) compact: bool,
    pub(crate) folds: Folds,
    pub(crate) search_folds: HashMap<String, bool>,
}

impl ListLayout {
    pub(super) fn saved(cx: &gpui_kit::App) -> Self {
        Self {
            compact: prefs::get(cx, crate::filter_menu::COMPACT).as_deref() == Some("on"),
            search_folds: HashMap::new(),
            folds: Folds {
                folded: prefs::get_list(cx, FOLDED_PREF),
                unfolded: prefs::get_list(cx, UNFOLDED_PREF),
            },
        }
    }
}
