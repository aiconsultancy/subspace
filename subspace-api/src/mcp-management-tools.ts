import { NoRelay } from "./crew";
import { type Effect, Schema, Struct } from "effect";
import { Repo, RepositoryQuery, SetRepos, setProjectFleetCheckout, setRepos } from "./github";
import { repositoryProjects } from "./github-projects";
import {
  ChannelChanges,
  CreateInitiative,
  InitiativeVersion,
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
import { assignProject, createProject, ProjectAssignment, ProjectInput } from "./projects";
import { Ref, Uuid } from "./validation";
import { deleteState, DeleteState, replaceWorkflow, ReplaceWorkflow } from "./workflow";

const initiativeField = { initiativeId: Uuid };
const projectField = { project: Ref };
const initiativeVersion = Schema.Struct({ ...initiativeField, ...InitiativeVersion.fields });
const projectRepository = Schema.Struct({
  ...projectField,
  repository: Repo,
  version: Version,
  relayedCrew: NoRelay,
});
/** Only a person may place a project, so asking for the initiative, or null, refuses every agent. */
const NewProject = Schema.Struct({
  ...Struct.omit(ProjectInput.fields, ["reviewRequirements"]),
  initiativeId: ProjectAssignment.fields.initiativeId,
});
const initiativeSettings =
  "Requires a human organisation administrator in scoped mode. In organisation mode the initiative owner can also make this change.";
const initiativeReceipt = {
  receipt: (initiative: Effect.Success<ReturnType<typeof createInitiative>>) =>
    Struct.pick(initiative, [
      "id",
      "name",
      "status",
      "version",
      "ownerId",
      "parentId",
      "archived",
      "fleetIds",
    ]),
};
const catalogueReceipt = {
  receipt: ({ version }: Effect.Success<ReturnType<typeof changeInitiativeRepository>>) => ({
    version,
  }),
};
const channelReceipt = {
  receipt: ({ id, version }: Effect.Success<ReturnType<typeof updateChannels>>) => ({
    id,
    version,
  }),
};
const projectRepositoriesReceipt = {
  receipt: ({ project, version }: Effect.Success<ReturnType<typeof setRepos>>) => ({
    project,
    version,
  }),
};
const workflowReceipt = {
  receipt: (project: Effect.Success<ReturnType<typeof replaceWorkflow>>) =>
    Struct.pick(project, ["id", "key", "version", "defaultStateId"]),
};
const projectReceipt = {
  receipt: (project: Effect.Success<ReturnType<typeof createProject>>) =>
    Struct.pick(project, [
      "id",
      "key",
      "name",
      "status",
      "version",
      "initiativeId",
      "leadId",
      "archived",
      "defaultStateId",
    ]),
};

function projectRepositoryTool(mode: "add" | "remove", description: string) {
  return tool(
    description,
    false,
    projectRepository,
    (member, { project, ...input }) => setRepos(member, project, { ...input, mode }),
    projectRepositoriesReceipt,
  );
}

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
    Schema.Struct(initiativeField),
    (member, { initiativeId }) => getInitiative(member, initiativeId),
  ),
  subspace_list_initiative_projects: tool(
    "List visible projects in an initiative and its sub-initiatives. Use scope direct for its own projects only.",
    true,
    Schema.Struct({ ...initiativeField, ...InitiativeProjectsQuery.fields }),
    (member, { initiativeId, ...query }) => listInitiativeProjects(member, initiativeId, query),
  ),
  subspace_create_initiative: tool(
    "Create an initiative. Requires a human organisation administrator.",
    false,
    CreateInitiative,
    createInitiative,
    initiativeReceipt,
  ),
  subspace_update_initiative: tool(
    `Update an initiative's details or parent at its current version. ${initiativeSettings}`,
    false,
    Schema.Struct({ ...initiativeField, ...UpdateInitiative.fields }),
    (member, { initiativeId, ...input }) => updateInitiative(member, initiativeId, input),
    initiativeReceipt,
  ),
  subspace_archive_initiative: tool(
    `Archive an initiative at its current version. Its branch becomes read-only. ${initiativeSettings}`,
    false,
    initiativeVersion,
    (member, { initiativeId, ...input }) =>
      updateInitiative(member, initiativeId, { ...input, archived: true }),
    initiativeReceipt,
  ),
  subspace_unarchive_initiative: tool(
    `Restore an initiative at its current version. Restore archived ancestors first. ${initiativeSettings}`,
    false,
    initiativeVersion,
    (member, { initiativeId, ...input }) =>
      updateInitiative(member, initiativeId, { ...input, archived: false }),
    initiativeReceipt,
  ),
  subspace_update_initiative_channel_configuration: tool(
    "Set channel text or change direct membership at the current initiative version. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiativeField, ...ChannelChanges.fields }),
    (member, { initiativeId, ...input }) => updateChannels(member, initiativeId, input),
    channelReceipt,
  ),
  subspace_set_initiative_fleets: tool(
    "Replace an initiative's assigned fleets at its current version, with the primary fleet first. An empty list clears direct assignments. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiativeField, ...InitiativeFleetAssignments.fields }),
    (member, { initiativeId, ...input }) => assignFleet(member, initiativeId, input),
    initiativeReceipt,
  ),
  subspace_create_project: tool(
    "Create a project in an active or planned initiative, or pass a null initiativeId for none. The key must be unused. leadId defaults to you. Returns the project's UUID, key and version for later calls. Set review requirements afterwards with subspace_set_review_requirements. Requires a human organisation administrator in scoped mode, or any person in organisation mode.",
    false,
    NewProject,
    createProject,
    projectReceipt,
  ),
  subspace_set_project_initiative: tool(
    "Place a project in an initiative at its current version. A null initiativeId clears the placement where permitted. Requires a human organisation administrator in scoped mode, or the project lead or an administrator in organisation mode.",
    false,
    Schema.Struct({ ...projectField, ...ProjectAssignment.fields }),
    (member, { project, ...input }) => assignProject(member, project, input),
    projectReceipt,
  ),
  subspace_list_initiative_repositories: tool(
    "Read a visible initiative's repository catalogue and checkout policy.",
    true,
    Schema.Struct(initiativeField),
    (member, { initiativeId }) => listInitiativeRepositories(member, initiativeId),
  ),
  subspace_set_initiative_repository: tool(
    "Add a repository or set its fleet checkout policy at the initiative's current version. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiativeField, repository: Repo, ...UpdateInitiativeRepository.fields }),
    (member, { initiativeId, repository, ...input }) =>
      changeInitiativeRepository(member, initiativeId, repository, input),
    catalogueReceipt,
  ),
  subspace_remove_initiative_repository: tool(
    "Remove a repository from an initiative at its current version. Unlink it from projects first. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...initiativeField, repository: Repo, version: Version }),
    (member, { initiativeId, repository, version }) =>
      changeInitiativeRepository(member, initiativeId, repository, { version, remove: true }),
    catalogueReceipt,
  ),
  subspace_list_repository_projects: tool(
    "Find visible projects linked to an owner/repository name. Pass includeArchived to include archived projects.",
    true,
    RepositoryQuery,
    repositoryProjects,
  ),
  subspace_add_project_repository: projectRepositoryTool(
    "add",
    "Link one repository to a project at its current version while keeping its other mappings.",
  ),
  subspace_remove_project_repository: projectRepositoryTool(
    "remove",
    "Unlink one repository from a project at its current version while keeping its other mappings.",
  ),
  subspace_set_project_repositories: tool(
    "Set a project's mapped repositories.",
    false,
    Schema.Struct({ ...projectField, ...SetRepos.fields }),
    (member, { project, ...input }) => setRepos(member, project, input),
    projectRepositoriesReceipt,
  ),
  subspace_set_project_fleet_checkout: tool(
    "Set the list of repositories enabled for fleet checkout from a project at its current version. Where the project belongs to an initiative, this changes checkout policy for the linked repositories in its catalogue. Requires a human organisation administrator.",
    false,
    Schema.Struct({ ...projectField, ...SetRepos.fields }),
    (member, { project, ...input }) => setProjectFleetCheckout(member, project, input),
  ),
  subspace_replace_issue_statuses: tool(
    "Replace project workflow state settings.",
    false,
    Schema.Struct({ ...projectField, ...ReplaceWorkflow.fields }),
    (member, { project, ...input }) => replaceWorkflow(member, project, input),
    workflowReceipt,
  ),
  subspace_delete_issue_status: tool(
    "Delete a workflow state at the project's current version. Keep the default and at least one state of each type. If issues use the state, pass a replacement state ID from the same project. Requires the human project lead or an administrator with write access.",
    false,
    Schema.Struct({ ...projectField, stateId: Uuid, ...DeleteState.fields }),
    (member, { project, stateId, ...input }) => deleteState(member, project, stateId, input),
    workflowReceipt,
  ),
};
