import { OptionalRelay } from "./crew";
import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import {
  initiativeDailyUpdateActivity,
  initiativeDailyUpdateActivityEndpoint,
  listInitiativeDailyUpdates,
  listInitiativeDailyUpdatesEndpoint,
  publishInitiativeDailyUpdate,
  publishInitiativeDailyUpdateEndpoint,
} from "./initiative-daily-updates";
import { Version } from "./initiative-contract";
import { Mention } from "./issue-contract";
import { lockIssues } from "./issues";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { Label, LabelInput, Milestone, Person, ProjectHealth } from "./projects";
import { changeLabelWith } from "./stores/labels/policy";
import { labelChangesPostgres } from "./stores/labels/postgres";
import { labelChangesSqlite } from "./stores/labels/sqlite";
import { changeMilestoneWith, type MilestoneWrite } from "./stores/milestones/policy";
import { milestonesPostgres } from "./stores/milestones/postgres";
import { changeMilestoneSqlite } from "./stores/milestones/sqlite";
import {
  changeProjectUpdateWith,
  listProjectUpdatesWith,
  type ProjectUpdateWrite,
} from "./stores/project-updates/policy";
import { projectUpdatesPostgres } from "./stores/project-updates/postgres";
import {
  changeProjectUpdateSqlite,
  listProjectUpdatesSqlite,
} from "./stores/project-updates/sqlite";
import { PageQuery, pageOf, Paragraph, Ref, Timestamp, Uuid } from "./validation";

const VersionInput = Schema.Struct({ version: Version, relayedCrew: OptionalRelay });

export function changeLabel(member: Member, id: string, input: typeof LabelInput.Type) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockIssues(tx, member),
          changeLabelWith(labelChangesPostgres(tx), member, id, input),
        ),
      ),
    sqlite: ({ db }) =>
      db.transaction((tx) => changeLabelWith(labelChangesSqlite(tx), member, id, input)),
  });
}

export const MilestoneChange = Schema.Struct({
  relayedCrew: OptionalRelay,
  version: Version,
  name: Schema.optional(Milestone.fields.name),
  description: Schema.optional(Schema.NullOr(Paragraph(50_000))),
  targetDate: Schema.optional(Milestone.fields.targetDate),
  completed: Schema.optional(Schema.Boolean),
  move: Schema.optional(Schema.Literals(["up", "down"])),
});

export function changeMilestone(
  member: Member,
  reference: string,
  id: string,
  input: MilestoneWrite,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockIssues(tx, member),
          changeMilestoneWith(milestonesPostgres(tx), member, reference, id, input),
        ),
      ),
    sqlite: (activity) => changeMilestoneSqlite(activity, member, reference, id, input),
  });
}

const Update = Schema.Struct({
  id: Uuid,
  projectId: Uuid,
  body: Schema.NullOr(Schema.String),
  contentIncluded: Schema.Boolean,
  health: ProjectHealth,
  previousHealth: Schema.NullOr(ProjectHealth),
  author: Person,
  version: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  editedAt: Schema.NullOr(Timestamp),
  mentions: Schema.Array(Mention),
});
const Save = Schema.Struct({
  update: Update,
  outcome: Schema.Literals(["created", "updated", "unchanged"]),
  mentionOutcome: Schema.Null,
});
export { Save as SavedProjectUpdate };
const body = Paragraph(50_000).check(Schema.isPattern(/\S/u));
export const ProjectUpdateInput = Schema.Struct({
  body,
  health: ProjectHealth,
  relayedCrew: OptionalRelay,
});
export const ProjectUpdateEdit = Schema.Struct({
  relayedCrew: OptionalRelay,
  version: Version,
  body: Schema.optional(body),
  health: Schema.optional(ProjectHealth),
});
export const ProjectUpdateQuery = Schema.Struct({
  ...PageQuery,
  includeContent: Schema.optional(Schema.Boolean),
  updateId: Schema.optional(Uuid),
});
export function listProjectUpdates(
  member: Member,
  reference: string,
  query: typeof ProjectUpdateQuery.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) => listProjectUpdatesWith(projectUpdatesPostgres(tx), member, reference, query),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) => listProjectUpdatesSqlite(db, member, reference, query),
  });
}

export function changeProjectUpdate(member: Member, reference: string, input: ProjectUpdateWrite) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockIssues(tx, member),
          changeProjectUpdateWith(projectUpdatesPostgres(tx), member, reference, input),
        ),
      ),
    sqlite: ({ db }) => changeProjectUpdateSqlite(db, member, reference, input),
  });
}

const p = { reference: Ref };
const item = { ...p, id: Uuid };
const milestone = "/projects/:reference/milestones/:id";
const projectUpdate = "/projects/:reference/updates";
const updateItem = `${projectUpdate}/:id`;
export const planningGroup = HttpApiGroup.make("planning")
  .add(
    initiativeDailyUpdateActivityEndpoint,
    listInitiativeDailyUpdatesEndpoint,
    publishInitiativeDailyUpdateEndpoint,
    HttpApiEndpoint.put("changeLabel", "/labels/:id", {
      params: { id: Uuid },
      payload: LabelInput,
      success: Label,
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("editMilestone", milestone, {
      params: item,
      payload: MilestoneChange,
      success: Milestone,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("removeMilestone", milestone, {
      params: item,
      payload: VersionInput,
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("updates", projectUpdate, {
      params: p,
      query: ProjectUpdateQuery,
      success: pageOf(Update),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createUpdate", projectUpdate, {
      params: p,
      payload: ProjectUpdateInput,
      success: Save.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("editUpdate", updateItem, {
      params: item,
      payload: ProjectUpdateEdit,
      success: Save,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("deleteUpdate", updateItem, {
      params: item,
      payload: VersionInput,
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const planningHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof planningGroup>,
) =>
  handlers
    .handle("listInitiativeDailyUpdates", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listInitiativeDailyUpdates(member, params.id, query),
        ),
      ),
    )
    .handle("publishInitiativeDailyUpdate", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          publishInitiativeDailyUpdate(member, params.id, params.reportDate, payload),
        ),
      ),
    )
    .handle("initiativeDailyUpdateActivity", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          initiativeDailyUpdateActivity(member, params.fleetId, query),
        ),
      ),
    )
    .handle("changeLabel", ({ params, payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => changeLabel(member, params.id, payload))),
    )
    .handle("editMilestone", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeMilestone(member, params.reference, params.id, payload),
        ),
      ),
    )
    .handle("removeMilestone", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.asVoid(
            changeMilestone(member, params.reference, params.id, { ...payload, remove: true }),
          ),
        ),
      ),
    )
    .handle("updates", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listProjectUpdates(member, params.reference, query),
        ),
      ),
    )
    .handle("createUpdate", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeProjectUpdate(member, params.reference, { create: payload }),
        ),
      ),
    )
    .handle("editUpdate", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeProjectUpdate(member, params.reference, { id: params.id, edit: payload }),
        ),
      ),
    )
    .handle("deleteUpdate", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.asVoid(
            changeProjectUpdate(member, params.reference, {
              id: params.id,
              remove: payload.version,
              relayedCrew: payload.relayedCrew,
            }),
          ),
        ),
      ),
    );
