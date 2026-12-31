//! Direct initiative and project memberships managed by organisation admins.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::{Backend, Client, Error, model::Me, query::MAX_SCAN_PAGES, transport};

const LIMIT: &str = "100";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Initiative,
    Project,
}

impl Scope {
    fn route(self) -> &'static str {
        match self {
            Self::Initiative => "initiatives",
            Self::Project => "projects",
        }
    }

    fn feature(self) -> &'static str {
        match self {
            Self::Initiative => "initiativeMembershipRoles",
            Self::Project => "projectMembershipRoles",
        }
    }

    pub fn allows(self, me: &Me) -> bool {
        me.is_admin && me.kind == "human" && me.features.iter().any(|name| name == self.feature())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Contributor,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub user_id: String,
    pub display_name: String,
    pub role: Role,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: String,
    pub display_name: String,
    pub username: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RosterPage {
    owner_id: Option<String>,
    version: u64,
    items: Vec<Member>,
    next_cursor: Option<String>,
}

pub struct Roster {
    pub owner_id: Option<String>,
    pub version: u64,
    pub members: Vec<Member>,
}

#[derive(Debug, thiserror::Error)]
pub enum MembershipError {
    #[error(transparent)]
    Read(#[from] Error),
    #[error("Membership changed elsewhere. Reload members and try again.")]
    Conflict,
    #[error("The membership change could not be confirmed. Reload members and check the role.")]
    Unconfirmed,
}

// qual:allow(coupling, oi) reason: "The membership routes use the account lease, paged reads and single-attempt role writes."
impl Client {
    pub fn membership_admin(&self) -> Result<Option<Me>, Error> {
        if self.backend != Backend::Subspace {
            return Ok(None);
        }
        self.current()?;
        let me = self.me_afresh()?;
        self.current()?;
        Ok((Scope::Initiative.allows(&me) || Scope::Project.allows(&me)).then_some(me))
    }

    pub fn membership_candidates(&self) -> Result<Vec<Candidate>, Error> {
        self.check_membership_backend()?;
        let mut pages = Pages::default();
        let mut people = Vec::new();
        loop {
            self.current()?;
            let mut query = pages.query();
            query.push(("view".into(), "initiativeAccess".into()));
            let page: crate::model::Page<Candidate> = self.get(&["users"], &query)?;
            self.current()?;
            people.extend(page.items);
            if !pages.advance(page.next_cursor)? {
                return Ok(people);
            }
        }
    }

    pub fn membership_roster(&self, scope: Scope, id: &str) -> Result<Roster, MembershipError> {
        self.check_membership_backend()?;
        for _ in 0..2 {
            let result = self.read_roster(scope, id);
            if !matches!(result, Err(MembershipError::Conflict)) {
                return result;
            }
        }
        self.read_roster(scope, id)
    }

    fn read_roster(&self, scope: Scope, id: &str) -> Result<Roster, MembershipError> {
        let mut pages = Pages::default();
        let mut members = Vec::new();
        let mut version = None;
        loop {
            self.current()?;
            let page: RosterPage = self
                .get(&[scope.route(), id, "members"], &pages.query())
                .map_err(|error| roster_read_error(error, pages.cursor.is_some()))?;
            self.current()?;
            if version
                .replace(page.version)
                .is_some_and(|seen| seen != page.version)
            {
                return Err(MembershipError::Conflict);
            }
            members.extend(page.items);
            if !pages.advance(page.next_cursor)? {
                return Ok(Roster {
                    owner_id: page.owner_id,
                    version: page.version,
                    members,
                });
            }
        }
    }

    pub fn change_membership(
        &self,
        scope: Scope,
        target: (&str, &str),
        role: Option<Role>,
        version: u64,
    ) -> Result<(), MembershipError> {
        self.check_membership_backend()?;
        let path = [scope.route(), target.0, "members", target.1];
        let response = match role {
            Some(role) => transport::put_json(
                self,
                &self.endpoint(&path, &[])?,
                &serde_json::json!({ "role": role, "version": version }),
                transport::READ_TIMEOUT,
            ),
            None => transport::delete(
                self,
                &self.endpoint(&path, &[("version".into(), version.to_string())])?,
                transport::READ_TIMEOUT,
            ),
        }
        .map_err(|_| MembershipError::Unconfirmed)?;
        self.current()?;
        write_result(&response)
    }

    fn check_membership_backend(&self) -> Result<(), Error> {
        if self.backend != Backend::Subspace {
            return Err(Error::NotFound);
        }
        self.current()
    }
}

fn roster_read_error(error: Error, continuing: bool) -> MembershipError {
    if matches!(error, Error::UnexpectedStatus(409))
        || (continuing && matches!(error, Error::UnexpectedStatus(400)))
    {
        MembershipError::Conflict
    } else {
        error.into()
    }
}

fn write_result(response: &ureq::http::Response<ureq::Body>) -> Result<(), MembershipError> {
    if transport::is_access_challenge(response) {
        return Err(Error::SignInNeeded.into());
    }
    match response.status().as_u16() {
        200 => Ok(()),
        401 => Err(Error::SignInNeeded.into()),
        403 => Err(Error::Forbidden.into()),
        404 => Err(Error::NotFound.into()),
        409 => Err(MembershipError::Conflict),
        _ => Err(MembershipError::Unconfirmed),
    }
}

#[derive(Default)]
struct Pages {
    cursor: Option<String>,
    seen: HashSet<String>,
}

impl Pages {
    fn query(&self) -> Vec<(String, String)> {
        let mut query = vec![("limit".into(), LIMIT.into())];
        query.extend(
            self.cursor
                .iter()
                .map(|cursor| ("cursor".into(), cursor.clone())),
        );
        query
    }

    fn advance(&mut self, next: Option<String>) -> Result<bool, Error> {
        let Some(next) = next else {
            return Ok(false);
        };
        if self.seen.len() >= MAX_SCAN_PAGES || !self.seen.insert(next.clone()) {
            return Err(Error::InvalidResponse);
        }
        self.cursor = Some(next);
        Ok(true)
    }
}
