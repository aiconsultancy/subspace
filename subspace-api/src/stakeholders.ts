import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { EditStakeholder, NewStakeholder, Stakeholder } from "./initiative-contract";
import { getInitiative } from "./initiatives";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import type { StakeholderChange } from "./stores/stakeholders/policy";
import { changeStakeholderPostgres, getStakeholderPostgres } from "./stores/stakeholders/postgres";
import { changeStakeholderSqlite, getStakeholderSqlite } from "./stores/stakeholders/sqlite";
import { Uuid } from "./validation";

function getStakeholder(member: Member, initiativeId: string, id: string) {
  return onBackend({
    postgres: (db) => getStakeholderPostgres(db, member, initiativeId, id),
    sqlite: ({ db }) => getStakeholderSqlite(db, member, initiativeId, id),
  });
}

function changeStakeholder(member: Member, initiativeId: string, change: StakeholderChange) {
  return onBackend({
    postgres: (db) => changeStakeholderPostgres(db, member, initiativeId, change),
    sqlite: ({ db }) => changeStakeholderSqlite(db, member, initiativeId, change),
  });
}

const collection = "/initiatives/:id/stakeholders";
const item = `${collection}/:stakeholderId`;
const params = { id: Uuid };
const itemParams = { ...params, stakeholderId: Uuid };
export const stakeholderGroup = HttpApiGroup.make("stakeholders")
  .add(
    HttpApiEndpoint.get("list", collection, {
      params,
      success: Schema.Struct({ items: Schema.Array(Stakeholder) }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("get", item, {
      params: itemParams,
      success: Stakeholder,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("create", collection, {
      params,
      payload: NewStakeholder,
      success: Stakeholder.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("edit", item, {
      params: itemParams,
      payload: EditStakeholder,
      success: Stakeholder,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("delete", item, {
      params: itemParams,
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const stakeholderHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof stakeholderGroup>,
) =>
  handlers
    .handle("list", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.map(getInitiative(member, params.id), ({ stakeholders }) => ({
            items: stakeholders,
          })),
        ),
      ),
    )
    .handle("get", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          getStakeholder(member, params.id, params.stakeholderId),
        ),
      ),
    )
    .handle("create", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeStakeholder(member, params.id, { create: payload }),
        ),
      ),
    )
    .handle("edit", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeStakeholder(member, params.id, { id: params.stakeholderId, edit: payload }),
        ),
      ),
    )
    .handle("delete", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.asVoid(
            changeStakeholder(member, params.id, { id: params.stakeholderId, remove: true }),
          ),
        ),
      ),
    );
