use subspace_api_client::{Client, Error, memberships::MembershipError};

use super::{Change, Data, RosterData, Selection, Target, target::targets};

pub(super) fn load(
    client: &Client,
    actor: &str,
    selection: &Selection,
    change: Option<Change>,
) -> Result<Data, String> {
    let me = client
        .membership_admin()
        .map_err(|error| error.to_string())?;
    if !me.is_some_and(|me| me.user_id == actor && selection.scope().allows(&me)) {
        return Err(Error::Forbidden.to_string());
    }
    match selection {
        Selection::Choose(scope) => targets(client, *scope)
            .map(Data::Targets)
            .map_err(|error| error.to_string()),
        Selection::Target(target) => update_roster(client, target, change).map(Data::Roster),
    }
}

fn update_roster(
    client: &Client,
    target: &Target,
    change: Option<Change>,
) -> Result<RosterData, String> {
    let changed = change.is_some();
    if let Some(change) = change {
        if target.remove_only && change.role.is_some() {
            return Err(Error::Forbidden.to_string());
        }
        client
            .change_membership(
                target.scope,
                (&target.id, &change.user),
                change.role,
                change.version,
            )
            .map_err(|error| error.to_string())?;
    }
    read_roster(client, target).map_err(|error| {
        if changed {
            format!("The membership change was saved. Reload the roster to continue. {error}")
        } else {
            error.to_string()
        }
    })
}

fn read_roster(client: &Client, target: &Target) -> Result<RosterData, MembershipError> {
    let roster = client.membership_roster(target.scope, &target.id)?;
    let mut people = client.membership_candidates()?;
    people.sort_by_cached_key(|person| (person.display_name.to_lowercase(), person.id.clone()));
    Ok(RosterData { roster, people })
}
