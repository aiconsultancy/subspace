use gpui_kit::Context;
use subspace_api_client::{
    Client, Error, memberships::Scope, model::Project, projects::ProjectInitiativeChoice,
};

use crate::Projects;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Target {
    pub(super) scope: Scope,
    pub(super) id: String,
    pub(super) name: String,
    pub(super) remove_only: bool,
}

pub(super) fn selected_target(
    board: &Projects,
    scope: Scope,
    cx: &Context<Projects>,
) -> Option<Target> {
    let (id, name, remove_only) = match scope {
        Scope::Initiative => {
            let initiative = board.initiatives.read(cx).selected()?;
            (&initiative.id, &initiative.name, false)
        }
        Scope::Project => {
            let project = &board.visible_record()?.project;
            let remove_only = project.access.as_ref().map_or_else(
                || project.archived || project.initiative_id.is_none(),
                |access| !access.can_manage_members,
            );
            (&project.id, &project.name, remove_only)
        }
    };
    Some(Target {
        scope,
        id: id.clone(),
        name: name.clone(),
        remove_only,
    })
}

pub(super) fn targets(client: &Client, scope: Scope) -> Result<Vec<Target>, Error> {
    let mut list: Vec<_> = match scope {
        Scope::Initiative => client
            .project_initiative_choices()?
            .into_iter()
            .filter(|item| !item.archived)
            .map(Target::from)
            .collect(),
        Scope::Project => client
            .all_projects()?
            .into_iter()
            .map(Target::from)
            .collect(),
    };
    list.sort_by_cached_key(|item| (item.name.to_lowercase(), item.id.clone()));
    Ok(list)
}

impl From<ProjectInitiativeChoice> for Target {
    fn from(item: ProjectInitiativeChoice) -> Self {
        Self {
            scope: Scope::Initiative,
            id: item.id,
            name: item.name,
            remove_only: false,
        }
    }
}

impl From<Project> for Target {
    fn from(item: Project) -> Self {
        let remove_only = item.access.as_ref().map_or(
            item.archived_at.is_some() || item.initiative_id.is_none(),
            |access| !access.can_manage_members,
        );
        Self {
            scope: Scope::Project,
            id: item.id,
            name: item.name,
            remove_only,
        }
    }
}
impl super::Selection {
    pub(super) fn scope(&self) -> Scope {
        match self {
            Self::Choose(scope) => *scope,
            Self::Target(target) => target.scope,
        }
    }
}
