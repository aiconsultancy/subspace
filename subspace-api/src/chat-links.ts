import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  type HttpApiBuilder,
} from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { organisationTransaction } from "./organisation-lock";
import { endpointErrors, problem } from "./problems";
import type { ChatRelay } from "./project-chat-relay";
import { chatLinks, manageLink, type LinkChange } from "./stores/chat-links/policy";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import { rosterEditsPostgres } from "./stores/initiative-members/postgres";
import { rosterEditsSqlite } from "./stores/initiative-members/sqlite";
import type { SqliteIssueTransaction } from "./stores/issue-activity/sqlite";
import { Line, Timestamp, Uuid } from "./validation";

export type { LinkTarget } from "./stores/chat-links/policy";
export const linksPostgres = (tx: EffectPgDatabase) =>
  chatLinks(postgresRows(tx), sql`'api' = any(k.scopes)`);
export const linksSqlite = (tx: SqliteIssueTransaction) =>
  chatLinks(sqliteRows(tx), sql`exists (select 1 from json_each(k.scopes) where value = 'api')`);

export const chatLinksGroup = HttpApiGroup.make("chatLinks")
  .add(
    HttpApiEndpoint.post("slackChallenge", "/project-chat/slack/:workspace/challenge", {
      params: { workspace: Line(256) },
      success: Schema.Struct({ code: Schema.String, expiresAt: Timestamp }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("revokeSlackLink", "/project-chat/slack/:workspace/links/:userId", {
      params: { workspace: Line(256), userId: Uuid },
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setTeamsBinding", "/project-chat/teams/bindings/:userId", {
      params: { userId: Uuid },
      payload: Schema.Struct({ enabled: Schema.Boolean }),
      success: Schema.Struct({ enabled: Schema.Boolean }),
      error: endpointErrors,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

function manage(relay: ChatRelay, change: LinkChange) {
  return handleDb(
    Effect.gen(function* () {
      const member = yield* CurrentMember;
      const routes =
        relay && member.organisationId === relay.organisationId
          ? [...relay.bindings.values()].filter((route) =>
              change.kind === "teams"
                ? route.operations?.platform === "teams"
                : route.operations?.platform === "slack" && route.tenantId === change.workspace,
            )
          : [];
      if (!routes.length) return yield* Effect.fail(problem(404, "Project chat is unavailable."));
      return yield* onBackend({
        postgres: (db) =>
          organisationTransaction(db, member.organisationId, (tx) =>
            manageLink(postgresRows(tx), rosterEditsPostgres(tx), member, change, routes),
          ),
        sqlite: ({ db }) =>
          db.transaction((tx) =>
            manageLink(sqliteRows(tx), rosterEditsSqlite(tx, Effect.void), member, change, routes),
          ),
      });
    }),
  );
}

export const chatLinksHandlers =
  (relay: ChatRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof chatLinksGroup>) =>
    handlers
      .handle("slackChallenge", ({ params }) =>
        Effect.flatMap(manage(relay, { kind: "challenge", ...params }), (result) =>
          result
            ? Effect.succeed(
                HttpServerResponse.jsonUnsafe(result, {
                  headers: { "Cache-Control": "private, no-store" },
                }),
              )
            : Effect.die("Missing Slack challenge"),
        ),
      )
      .handle("revokeSlackLink", ({ params }) =>
        Effect.asVoid(manage(relay, { kind: "revoke", ...params })),
      )
      .handle("setTeamsBinding", ({ params, payload }) =>
        Effect.as(manage(relay, { kind: "teams", ...params, ...payload }), payload),
      );
