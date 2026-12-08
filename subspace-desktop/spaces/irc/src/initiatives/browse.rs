//! Fleet browsing follows the verified account and organisation preference.

use subspace_api_client::{initiatives::Catalog, model::MemberInitiative};

#[derive(Default)]
pub(super) struct FleetBrowse {
    pub(super) id: Option<String>,
    scope: Option<String>,
}

impl FleetBrowse {
    pub(super) fn sync(&mut self, catalog: &Catalog, cx: &gpui_kit::App) {
        if let Some(scope) = fleet_preference(catalog)
            && self.scope.as_ref() != Some(&scope)
        {
            self.id = subspace_framework::dashboard::prefs::get(cx, &scope);
            self.scope = Some(scope);
        }
        self.id = browse_fleet(self.id.take(), catalog);
    }
}

pub(super) fn fleet_preference(catalog: &Catalog) -> Option<String> {
    Some(format!("irc.fleet.{}", catalog.preference_scope()?))
}

fn browse_fleet(held: Option<String>, catalog: &Catalog) -> Option<String> {
    let items = catalog.memberships();
    held.filter(|id| items.iter().any(|item| item.includes_fleet(id)))
        .or_else(|| {
            let initiative = catalog.selected()?;
            initiative
                .fleet_id
                .clone()
                .filter(|id| initiative.includes_fleet(id))
        })
        .or_else(|| {
            items
                .iter()
                .flat_map(MemberInitiative::assigned_fleets)
                .next()
                .map(|fleet| fleet.id.clone())
        })
}
