use subspace_api_client::{Client, Error, memberships::MembershipError};

use super::{Change, Data, RosterData, Selection, Target, target::targets};

pub(super) fn load(selection: &Selection, change: Option<Change>) -> Result<Data, MembershipError> {
    let client = Client::new()?;
    let me = client.membership_admin()?.ok_or(Error::Forbidden)?;
    if !selection.scope().allows(&me) {
        return Err(Error::Forbidden.into());
    }
    match selection {
        Selection::Choose(scope) => Ok(Data::Targets(targets(&client, *scope)?)),
        Selection::Target(target) => Ok(Data::Roster(load_roster(&client, target, change)?)),
    }
}

fn load_roster(
    client: &Client,
    target: &Target,
    change: Option<Change>,
) -> Result<RosterData, MembershipError> {
    if let Some(change) = change {
        if target.remove_only && change.role.is_some() {
            return Err(Error::Forbidden.into());
        }
        client.change_membership(
            target.scope,
            (&target.id, &change.user),
            change.role,
            change.version,
        )?;
    }
    let roster = client.membership_roster(target.scope, &target.id)?;
    let mut people = client.membership_candidates()?;
    people.sort_by_cached_key(|person| (person.display_name.to_lowercase(), person.id.clone()));
    Ok(RosterData { roster, people })
}
