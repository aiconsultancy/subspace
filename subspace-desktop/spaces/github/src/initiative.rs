//! Shared initiative choice and the repositories it adds to All open.

use gpui_kit::Context;
use subspace_api_client::initiatives::repositories::Picker;

use crate::Github;

pub(crate) fn attach(cx: &mut Context<Github>) -> (Picker, Vec<String>) {
    let picker = Picker::new(
        "gh-initiative-button",
        Github::follow_initiative_repositories,
        cx,
    );
    let names = picker.names(cx).to_vec();
    (picker, names)
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum RepositoryGroup {
    Initiative,
    Favourite,
    Other,
}

impl RepositoryGroup {
    pub(crate) const ALL: [Self; 3] = [Self::Initiative, Self::Favourite, Self::Other];

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Initiative => "Initiative repositories",
            Self::Favourite => "Favourites",
            Self::Other => "Other repositories",
        }
    }
}
