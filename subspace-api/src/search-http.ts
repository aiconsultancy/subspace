import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { AnsweredAt } from "./decision-answer-contract";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { search, searchKinds } from "./stores/search/read";
import { decisionStatuses, issueTypes, stateTypes } from "./schema";
import { Line, Paragraph, Uuid } from "./validation";

const Types = Schema.String.check(
  Schema.makeFilter(
    (value) => value.split(",").every((kind) => searchKinds.has(kind.trim().toLowerCase())),
    { expected: "a comma-separated list of issues, decisions, projects or documents" },
  ),
);

const record = Schema.Struct({
  id: Uuid,
  identifier: Schema.String,
  title: Schema.String,
  projectKey: Schema.String,
});

const group = <T extends Schema.Constraint>(item: T) =>
  Schema.Struct({ items: Schema.Array(item), hasMore: Schema.Boolean });

export const searchGroup = HttpApiGroup.make("search")
  .add(
    HttpApiEndpoint.get("globalSearch", "/search", {
      query: {
        q: Schema.Trim.pipe(Schema.decodeTo(Line(200))),
        project: Schema.optional(Schema.Trim.pipe(Schema.decodeTo(Paragraph(120)))),
        types: Schema.optional(Types),
        limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
      },
      success: Schema.Struct({
        issues: group(
          Schema.Struct({
            ...record.fields,
            type: Schema.Literals(issueTypes),
            stateName: Schema.String,
            stateType: Schema.Literals(stateTypes),
          }),
        ),
        decisions: group(
          Schema.Struct({
            ...record.fields,
            status: Schema.Literals(decisionStatuses),
            decidedOn: Schema.String,
            answeredAt: AnsweredAt,
          }),
        ),
        documents: group(
          Schema.Struct({
            id: Uuid,
            title: Schema.String,
            snippet: Schema.NullOr(Schema.String),
          }),
        ),
        projects: group(
          Schema.Struct({
            id: Uuid,
            key: Schema.String,
            name: Schema.String,
            archived: Schema.Boolean,
          }),
        ),
      }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Search visible issues, decisions, projects and documents. The project filter narrows issues, decisions and documents. Each group returns up to six matches by default.",
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const searchHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof searchGroup>,
) =>
  handlers.handle("globalSearch", ({ query }) =>
    handleDb(Effect.flatMap(CurrentMember, (member) => search(member, query))),
  );
