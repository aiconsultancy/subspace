import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { onBackend } from "./db/selected";
import { EstimateScale } from "./estimates";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { Project, StateType } from "./projects";
import {
  changeEstimateScaleWith,
  deleteStateWith,
  previewEstimatesWith,
  replaceWorkflowWith,
} from "./stores/workflow/policy";
import { workflowPostgres } from "./stores/workflow/postgres";
import {
  changeEstimateScaleSqlite,
  deleteStateSqlite,
  previewEstimatesSqlite,
  replaceWorkflowSqlite,
} from "./stores/workflow/sqlite";
import { Name, Ref, Uuid } from "./validation";

export const ReplaceWorkflow = Schema.Struct({
  version: Version,
  states: Schema.Array(
    Schema.Struct({
      id: Schema.optional(Schema.NullOr(Uuid)),
      name: Name,
      type: StateType,
      isDefault: Schema.Boolean,
    }),
  ).check(Schema.isMinLength(7), Schema.isMaxLength(50)),
});
const DeleteState = Schema.Struct({ version: Version, replacementStateId: Schema.optional(Uuid) });
export const EstimateInput = Schema.Struct({ version: Version, scale: EstimateScale });
const EstimatePreview = Schema.Struct({
  scale: EstimateScale,
  issuesWithEstimate: Schema.Int,
  mappings: Schema.Array(
    Schema.Struct({ from: Schema.Number, to: Schema.Number, issues: Schema.Int }),
  ),
});
const EstimateResult = Schema.Struct({
  project: Project,
  changes: Schema.Struct({ issuesMapped: Schema.Int }),
});

export function replaceWorkflow(
  member: Member,
  reference: string,
  input: typeof ReplaceWorkflow.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => replaceWorkflowWith(workflowPostgres(tx), member, reference, input)),
    sqlite: (db, publish) => replaceWorkflowSqlite(db, publish, member, reference, input),
  });
}

export function deleteState(
  member: Member,
  reference: string,
  stateId: string,
  input: typeof DeleteState.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        deleteStateWith(workflowPostgres(tx), member, reference, stateId, input),
      ),
    sqlite: (db, publish) => deleteStateSqlite(db, publish, member, reference, stateId, input),
  });
}

export function previewEstimates(
  member: Member,
  reference: string,
  scale: typeof EstimateScale.Type,
) {
  return onBackend({
    postgres: (db) => previewEstimatesWith(workflowPostgres(db), member, reference, scale),
    sqlite: (db) => previewEstimatesSqlite(db, member, reference, scale),
  });
}

export function changeEstimateScale(
  member: Member,
  reference: string,
  input: typeof EstimateInput.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        changeEstimateScaleWith(workflowPostgres(tx), member, reference, input),
      ),
    sqlite: (db, publish) => changeEstimateScaleSqlite(db, publish, member, reference, input),
  });
}

const p = { reference: Ref };
export const workflowGroup = HttpApiGroup.make("workflow")
  .add(
    HttpApiEndpoint.put("replaceWorkflow", "/projects/:reference/workflow-states", {
      params: p,
      payload: ReplaceWorkflow,
      success: Project,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("deleteState", "/projects/:reference/workflow-states/:stateId", {
      params: { ...p, stateId: Uuid },
      query: DeleteState,
      success: Project,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("previewEstimates", "/projects/:reference/estimate-scale/preview", {
      params: p,
      query: { scale: EstimateScale },
      success: EstimatePreview,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("updateEstimateScale", "/projects/:reference/estimate-scale", {
      params: p,
      payload: EstimateInput,
      success: EstimateResult,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const workflowHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof workflowGroup>,
) =>
  handlers
    .handle("replaceWorkflow", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          replaceWorkflow(member, params.reference, payload),
        ),
      ),
    )
    .handle("deleteState", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          deleteState(member, params.reference, params.stateId, query),
        ),
      ),
    )
    .handle("previewEstimates", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          previewEstimates(member, params.reference, query.scale),
        ),
      ),
    )
    .handle("updateEstimateScale", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeEstimateScale(member, params.reference, payload),
        ),
      ),
    );
