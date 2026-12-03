use subspace_api_client::model::Me;
use subspace_api_client::projects::{PlanningProject, PlanningWriteError, ProjectFields};
use subspace_api_client::{Client, Error};

pub(super) struct Listing {
    pub(super) projects: Vec<PlanningProject>,
    pub(super) me: Me,
}

impl Listing {
    pub(super) fn read() -> Result<Self, Error> {
        let client = Client::new()?;
        let me = client.me()?;
        let projects = client.planning_projects()?;
        Ok(Self { projects, me })
    }

    pub(super) fn can_edit(&self, project: &PlanningProject) -> bool {
        self.me.kind == "human"
            && (self.me.is_admin || project.lead_id.as_ref() == Some(&self.me.user_id))
    }
}

pub(super) enum Change {
    New(String, Box<ProjectFields>),
    Edit(String, Box<ProjectFields>),
    FleetCheckout {
        id: String,
        version: u32,
        repositories: Vec<String>,
    },
    Archive {
        id: String,
        version: u32,
        archived: bool,
    },
}

impl Change {
    pub(super) fn run(self, client: &Client) -> Result<String, PlanningWriteError> {
        match self {
            Self::New(key, fields) => Ok(client.create_planning_project(&key, &fields)?.id),
            Self::Edit(id, fields) => {
                client.change_project(&id, &fields)?;
                Ok(id)
            }
            Self::FleetCheckout {
                id,
                version,
                repositories,
            } => {
                client.set_fleet_checkouts(&id, version, &repositories)?;
                Ok(id)
            }
            Self::Archive {
                id,
                version,
                archived,
            } => {
                client.set_planning_project_archived(&id, version, archived)?;
                Ok(id)
            }
        }
    }
}
