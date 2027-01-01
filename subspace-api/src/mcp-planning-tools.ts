import { type Effect, Schema, Struct } from "effect";
import { OptionalRelay } from "./crew";
import {
  addCycleIssues,
  AddCycleIssues,
  advanceCycles,
  cycleDetail,
  listCycleResults,
  listCycleTrackers,
  reconcileCycles,
  SetCycleSettings,
} from "./cycles";
import { Version } from "./initiative-contract";
import { tool } from "./mcp-tool";
import {
  changeMilestone,
  changeProjectUpdate,
  listProjectUpdates,
  MilestoneChange,
  ProjectUpdateEdit,
  ProjectUpdateInput,
  ProjectUpdateQuery,
} from "./planning";
import {
  createMilestone,
  CycleQuery,
  listCycles,
  MilestoneQuery,
  listMilestones,
  MilestoneInput,
} from "./projects";
import { PageQuery, Ref, Uuid } from "./validation";

const project = { project: Ref };
const cycle = { cycleId: Uuid };
const milestone = { ...project, milestoneId: Uuid };
const update = { ...project, updateId: Uuid };
const milestoneReceipt = {
  receipt: (milestone: Effect.Success<ReturnType<typeof createMilestone>>) =>
    Struct.pick(milestone, [
      "id",
      "projectId",
      "name",
      "status",
      "targetDate",
      "version",
      "sortOrder",
    ]),
};
const updateReceipt = {
  receipt: ({ outcome, update }: Effect.Success<ReturnType<typeof changeProjectUpdate>>) => ({
    outcome,
    update: Struct.pick(update, ["id", "projectId", "health", "version"]),
  }),
};
const scheduleReceipt = {
  receipt: ({ project, changes }: Effect.Success<ReturnType<typeof reconcileCycles>>) => ({
    project: {
      ...Struct.pick(project, ["id", "key", "version"]),
      cycleSettings: Struct.pick(project.cycleSettings, [
        "enabled",
        "lengthWeeks",
        "startDay",
        "cyclesAhead",
        "carryOver",
      ]),
    },
    changes: Struct.pick(changes, [
      "cyclesCreated",
      "cyclesRemoved",
      "cyclesRedated",
      "issuesReleased",
    ]),
  }),
};

export const planningTools = {
  subspace_list_milestones: tool(
    "List a project's milestones by manual order or target date. Supply from and through together as inclusive calendar dates.",
    true,
    Schema.Struct({ ...project, ...MilestoneQuery }),
    (member, { project, ...query }) => listMilestones(member, project, query),
  ),
  subspace_create_milestone: tool(
    "Create a project milestone.",
    false,
    Schema.Struct({ ...project, ...MilestoneInput.fields }),
    (member, { project, ...input }) => createMilestone(member, project, input),
    milestoneReceipt,
  ),
  subspace_update_milestone: tool(
    "Update a project milestone.",
    false,
    Schema.Struct({ ...milestone, ...MilestoneChange.fields }),
    (member, { project, milestoneId, ...input }) =>
      changeMilestone(member, project, milestoneId, input),
    milestoneReceipt,
  ),
  subspace_delete_milestone: tool(
    "Delete a project milestone and remove issue assignments.",
    false,
    Schema.Struct({ ...milestone, version: Version, relayedCrew: OptionalRelay }),
    (member, { project, milestoneId, ...input }) =>
      changeMilestone(member, project, milestoneId, { ...input, remove: true }),
    milestoneReceipt,
  ),
  subspace_list_project_updates: tool(
    "Read project progress updates.",
    true,
    Schema.Struct({ ...project, ...ProjectUpdateQuery.fields }),
    (member, { project, ...query }) => listProjectUpdates(member, project, query),
  ),
  subspace_create_project_update: tool(
    "Post a project progress update.",
    false,
    Schema.Struct({ ...project, ...ProjectUpdateInput.fields }),
    (member, { project, ...create }) => changeProjectUpdate(member, project, { create }),
    updateReceipt,
  ),
  subspace_update_project_update: tool(
    "Edit a project progress update.",
    false,
    Schema.Struct({ ...update, ...ProjectUpdateEdit.fields }),
    (member, { project, updateId, ...edit }) =>
      changeProjectUpdate(member, project, { id: updateId, edit }),
    updateReceipt,
  ),
  subspace_delete_project_update: tool(
    "Delete a project progress update.",
    false,
    Schema.Struct({ ...update, version: Version, relayedCrew: OptionalRelay }),
    (member, { project, updateId, version, relayedCrew }) =>
      changeProjectUpdate(member, project, { id: updateId, remove: version, relayedCrew }),
    updateReceipt,
  ),
  subspace_list_cycles: tool(
    "List issue cycles by project, stored state and positive number. Finished cycles are returned as closed.",
    true,
    Schema.Struct(CycleQuery),
    listCycles,
  ),
  subspace_get_cycle: tool(
    "Get an issue cycle.",
    true,
    Schema.Struct(cycle),
    (member, { cycleId }) => cycleDetail(member, cycleId),
  ),
  subspace_list_cycle_results: tool(
    "Read the immutable issue outcomes for a finished cycle.",
    true,
    Schema.Struct({ ...cycle, ...PageQuery }),
    (member, { cycleId, ...query }) => listCycleResults(member, cycleId, query),
  ),
  subspace_list_cycle_trackers: tool(
    "List trackers with children in a cycle.",
    true,
    Schema.Struct({ ...cycle, ...PageQuery }),
    (member, { cycleId, ...query }) => listCycleTrackers(member, cycleId, query),
  ),
  subspace_update_cycle_settings: tool(
    "Change a project's issue cycle schedule.",
    false,
    Schema.Struct({ ...project, ...SetCycleSettings.fields }),
    (member, { project, ...input }) => reconcileCycles(member, project, input),
    scheduleReceipt,
  ),
  subspace_reconcile_cycles: tool(
    "Advance a project's cycle schedule.",
    false,
    Schema.Struct({ ...project, relayedCrew: OptionalRelay }),
    (member, { project, relayedCrew }) => advanceCycles(member, project, relayedCrew),
    scheduleReceipt,
  ),
  subspace_add_issues_to_cycle: tool(
    "Assign issues to a current or upcoming cycle.",
    false,
    Schema.Struct({ ...cycle, ...AddCycleIssues.fields }),
    (member, { cycleId, issues, relayedCrew }) =>
      addCycleIssues(member, cycleId, issues, relayedCrew),
    {
      receipt: ({ cycle, added, skipped, skippedCount }) => ({
        cycle: Struct.pick(cycle, ["id", "projectId", "number", "state"]),
        added,
        skipped: skipped.map((issue) =>
          Struct.pick(issue, ["id", "identifier", "reason", "fromTrackerId"]),
        ),
        skippedCount,
      }),
    },
  ),
};
