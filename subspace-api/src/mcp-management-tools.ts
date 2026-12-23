import { Schema } from "effect";
import { Repo, RepositoryQuery, SetRepos, setProjectFleetCheckout, setRepos } from "./github";
import { repositoryProjects } from "./github-projects";
import {
  ChannelChanges,
  CreateInitiative,
  InitiativeFleetAssignments,
  InitiativeProjectsQuery,
  InitiativeQuery,
  UpdateInitiative,
  Version,
} from "./initiative-contract";
import {
  changeInitiativeRepository,
  listInitiativeRepositories,
  UpdateInitiativeRepository,
} from "./initiative-repositories";
import {
  assignFleet,
  createInitiative,
  getInitiative,
  listInitiativeProjects,
  listInitiatives,
  updateChannels,
  updateInitiative,
} from "./initiatives";
import { tool } from "./mcp-tool";
import { assignProject, ProjectAssignment } from "./projects";
import { Ref, Uuid } from "./validation";
import { deleteState, DeleteState } from "./workflow";

const initiative = { initiativeId: Uuid };
const project = { project: Ref };
const initiativeVersion = Schema.Struct({ ...initiative, version: Version });
const projectRepository = Schema.Struct({ ...project, repository: Repo, version: Version });
const initiativeSettings =
  "Requires a human organisation administrator in scoped mode. In organisation mode the initiative owner can also make this change.";

export const managementTools = {
  subspace_list_initiative_catalogue: tool(
    "List readable initiatives with cursor paging and optional filters. Set includeArchived to include archived branches.",
    true,
    InitiativeQuery,
    listInitiatives,
  ),
  subspace_get_initiative: tool(
    "Read an initiative's details, including its channels and current version, by UUID.",
    true,
    Schema.Struct(initiative),
    (member, { initiativeId }) => getInitiative(member, initiativeId),
  ),
  subspace_list_initiative_projects: tool(
    "List visible projects in an initiative and its sub-initiatives. Use scope direct for its own projects only.",
    true,
    Schema.Struct({ ...initiative, ...InitiativeProjectsQuery.fields }),
    (member, { initiativeId, ...query }) => listInitiativeProjects(member, initiativeId, query),
  ),
  subspace_create_initiative: tool(
    "Create an initiative. Requires a human organisation administrator.",
    false,
    CreateInitiative,
    createInitiative,
  ),
  subspace_update_initiative: tool(
    `Update an initiative's details or parent at its current version. ${initiativeSettings}`,
    false,
    Schema.Struct({ ...initiative, ...UpdateInitiative.fields }),
    (member, { initiativeId, ...input }) => updateInitiative(member, initiativeId, input),
  ),
  subspace_archive_initiative: tool(
    `Archive an initiative at its current version. Its branch becomes read-only. ${initiativeSettings}`,
    false,
    initiativeVersion,
    (member, { initiativeId, version }) =>
      updateInitiative(member, initiativeId, { version, archived: true }),
  ),
  subspace_unarchive_initiative: tool(
    `Restore an initiative at its current version. Restore archived ancestors first. ${initiativeSettings}`,
    false,
    initiativeVersion,
    (member, { initiativeId, version }) =>
      updateInitiative(member, initiativeId, { version, archived: false }),
  ),
  subspace_update_initiative_channel_configuration: tool(
    "Set channel text or change direct membership at the current initiative version. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiative, ...ChannelChanges.fields }),
    (member, { initiativeId, ...input }) => updateChannels(member, initiativeId, input),
  ),
  subspace_set_initiative_fleets: tool(
    "Replace an initiative's assigned fleets at its current version, with the primary fleet first. An empty list clears direct assignments. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiative, ...InitiativeFleetAssignments.fields }),
    (member, { initiativeId, ...input }) => assignFleet(member, initiativeId, input),
  ),
  subspace_set_project_initiative: tool(
    "Place a project in an initiative at its current version. A null initiativeId clears the placement where permitted. Requires a human organisation administrator in scoped mode, or the project lead or an administrator in organisation mode.",
    false,
    Schema.Struct({ ...project, ...ProjectAssignment.fields }),
    (member, { project, ...input }) => assignProject(member, project, input),
  ),
  subspace_list_initiative_repositories: tool(
    "Read a visible initiative's repository catalogue and checkout policy.",
    true,
    Schema.Struct(initiative),
    (member, { initiativeId }) => listInitiativeRepositories(member, initiativeId),
  ),
  subspace_set_initiative_repository: tool(
    "Add a repository or set its fleet checkout policy at the initiative's current version. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiative, repository: Repo, ...UpdateInitiativeRepository.fields }),
    (member, { initiativeId, repository, ...input }) =>
      changeInitiativeRepository(member, initiativeId, repository, input),
  ),
  subspace_remove_initiative_repository: tool(
    "Remove a repository from an initiative at its current version. Unlink it from projects first. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiative, repository: Repo, version: Version }),
    (member, { initiativeId, repository, version }) =>
      changeInitiativeRepository(member, initiativeId, repository, { version, remove: true }),
  ),
  subspace_list_repository_projects: tool(
    "Find visible projects linked to an owner/repository name. Pass includeArchived to include archived projects.",
    true,
    RepositoryQuery,
    repositoryProjects,
  ),
  subspace_add_project_repository: tool(
    "Link one repository to a project at its current version while keeping its other mappings.",
    false,
    projectRepository,
    (member, { project, ...input }) => setRepos(member, project, { ...input, mode: "add" }),
  ),
  subspace_remove_project_repository: tool(
    "Unlink one repository from a project at its current version while keeping its other mappings.",
    false,
    projectRepository,
    (member, { project, ...input }) => setRepos(member, project, { ...input, mode: "remove" }),
  ),
  subspace_set_project_fleet_checkout: tool(
    "Set the list of repositories enabled for fleet checkout from a project at its current version. Where the project belongs to an initiative, this changes checkout policy for the linked repositories in its catalogue. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...project, ...SetRepos.fields }),
    (member, { project, ...input }) => setProjectFleetCheckout(member, project, input),
  ),
  subspace_delete_issue_status: tool(
    "Delete a workflow state at the project's current version. Keep the default and at least one state of each type. If issues use the state, pass a replacement state ID from the same project. Requires the human project lead or an administrator with write access.",
    false,
    Schema.Struct({ ...project, stateId: Uuid, ...DeleteState.fields }),
    (member, { project, stateId, ...input }) => deleteState(member, project, stateId, input),
  ),
};
