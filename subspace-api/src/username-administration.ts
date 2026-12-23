import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { onBackend } from "./db/selected";
import { isAdministrator, type Member, requestRole } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, ValidationErrors, versionedApi } from "./middleware";
import { organisationTransaction } from "./organisation-lock";
import { endpointErrors, problem } from "./problems";
import type { AuditFields } from "./stores/audit/contract";
import { recordAuditPostgres } from "./stores/audit/postgres";
import { recordAuditSqlite } from "./stores/audit/sqlite";
import type { UsernameEdits } from "./stores/usernames/contract";
import { applyUsername, validateSetUsername } from "./stores/usernames/policy";
import { usernameEditsPostgres } from "./stores/usernames/postgres";
import { usernameEditsSqlite } from "./stores/usernames/sqlite";
import { isReservedUsername, ReservedUsernames, UsernameRefused } from "./usernames";
import { NullableString, Uuid } from "./validation";

const path = "/users/:userId/username";
const read = {
  params: { userId: Uuid },
  success: Schema.Struct({ userId: Uuid, username: NullableString, version: Version }),
  error: endpointErrors,
};
const change = Schema.Struct({ username: Schema.String, version: Version });
export const usernameGroup = HttpApiGroup.make("usernames")
  .add(
    HttpApiEndpoint.get("readUsername", path, read),
    HttpApiEndpoint.put("changeUsername", path, { ...read, payload: change }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export function administerUsername(member: Member, reference: string, input?: typeof change.Type) {
  return Effect.gen(function* () {
    const forbidden = problem(403, "Usernames require a human organisation administrator.");
    if (!isAdministrator(member) || member.service) return yield* Effect.fail(forbidden);
    const reserved = yield* ReservedUsernames;
    const userId = reference.toLowerCase();
    const org = member.organisationId;
    // Both adapters serialise changes before reading either account. PostgreSQL takes
    // the organisation lock first, including when two administrators rename each other.
    const run = (
      edits: UsernameEdits,
      audit: (fields: AuditFields) => ReturnType<UsernameEdits["audit"]>,
    ) =>
      Effect.gen(function* () {
        const current = yield* edits.recordOf(org, { userId: member.id });
        if (
          !current?.active ||
          current.agentRank ||
          current.service ||
          requestRole(current, {
            roleSource: member.roleSource ?? "provisioned",
            tokenGrant: member.tokenGrant ?? null,
          }) !== "admin"
        )
          return yield* Effect.fail(forbidden);

        const record = yield* edits.recordOf(org, { userId });
        if (!record || record.service || !record.active)
          return yield* Effect.fail(problem(404, "Member not found."));
        const { username, version } = record;
        if (!input) return { userId, username, version };
        if (input.version !== version)
          return yield* Effect.fail(
            problem(409, "Reload the username before changing it.", version),
          );
        const name = yield* validateSetUsername(input.username).pipe(
          Effect.mapError((e) => problem(400, e.message)),
        );
        if (isReservedUsername(name, reserved))
          return yield* Effect.fail(problem(400, "That username is reserved."));
        if (name === username) return { userId, username, version };
        if (version === 2147483647)
          return yield* Effect.fail(problem(409, "The member version limit is reached.", version));
        const audited: UsernameEdits = {
          ...edits,
          audit: (_, fields) =>
            audit({ ...fields, entityType: "Member", summary: "Changed a username." }),
        };
        yield* applyUsername(audited, org, record, name, {}).pipe(
          Effect.mapError((e) =>
            e instanceof UsernameRefused ? problem(409, "That username is unavailable.") : e,
          ),
        );
        return { userId, username: name, version: version + 1 };
      });
    return yield* onBackend({
      postgres: (db) =>
        organisationTransaction(db, org, (tx) =>
          run(usernameEditsPostgres(tx), (fields) =>
            Effect.asVoid(recordAuditPostgres(tx, member, fields)),
          ),
        ),
      sqlite: (activity) =>
        activity.db.transaction((tx) =>
          run(usernameEditsSqlite(tx), (fields) =>
            Effect.asVoid(recordAuditSqlite(tx, member, fields)),
          ),
        ),
    });
  });
}
