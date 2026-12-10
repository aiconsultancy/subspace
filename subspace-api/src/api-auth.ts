import { Effect, Layer, Redacted } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { verifyKeyToken, type KeyTokenPolicy } from "./agent-keys";
import { isKeyTokenIssuer, type jwtVerifiers, unverifiedIssuer } from "./auth";
import type { Config } from "./config";
import { SelectedDatabase } from "./db/selected";
import { CurrentMember, otherSignInRoleSource, signedInAs, type Member } from "./identity";
import { recordActiveMember, recordActiveMemberSqlite } from "./initiative-people";
import { isMcpRequest, type McpTokenVerifier } from "./mcp-access";
import { BearerAuth, databaseFailure } from "./middleware";
import { problem } from "./problems";
import { signedInMember, type SignInPolicy } from "./registration";

const noStore = HttpServerResponse.setHeader("Cache-Control", "private, no-store");

/**
 * The bearer middleware. `verifyMcp`, while hosted MCP clients' OAuth is on (`mcp-access.ts`),
 * also accepts their AuthKit access tokens, on `/mcp` only and after `verify` refuses a token.
 */
export function bearerAuthLayer(
  config: Config,
  verify: ReturnType<typeof jwtVerifiers>,
  verifyMcp: McpTokenVerifier | null = null,
) {
  const keyTokens: KeyTokenPolicy = {
    agentAudience: config.agentTokenAudience,
    deviceAudience: config.deviceTokenAudience,
    providers: config.providers,
  };
  const signIn: SignInPolicy = {
    autoRegister: config.autoRegister,
    entraAdminRole: config.entra?.adminRole ?? null,
    reservedUsernames: config.reservedUsernames,
    registerGuests: config.entra?.registerGuests ?? false,
  };
  return Layer.effect(
    BearerAuth,
    Effect.gen(function* () {
      const database = yield* SelectedDatabase;
      const recordActivity =
        database.backend === "postgres"
          ? (member: Member, status: number) => recordActiveMember(database.db, member, status)
          : (member: Member, status: number) =>
              recordActiveMemberSqlite(database.db, member, status);
      return BearerAuth.of({
        bearer: (next, { credential }) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            if (!/^Bearer [^\s]+$/i.test(request.headers.authorization ?? "")) {
              return yield* Effect.fail(problem(401, "A bearer access token is required."));
            }
            const token = Redacted.value(credential);
            // Key credentials and identity-provider tokens use separate verifiers.
            if (isKeyTokenIssuer(unverifiedIssuer(token))) {
              const signedIn = yield* verifyKeyToken(token, keyTokens).pipe(
                Effect.provideService(SelectedDatabase, database),
              );
              return yield* next.pipe(
                Effect.provideService(CurrentMember, {
                  ...signedInAs(signedIn.member, otherSignInRoleSource(signIn)),
                  tokenExpiresAt: signedIn.expiresAt,
                  keyCredential: signedIn.credential,
                  rearAdmiralDocumentWrites: config.rearAdmiralDocumentWrites,
                }),
                Effect.tap((response) => recordActivity(signedIn.member, response.status)),
                Effect.map(noStore),
              );
            }
            const identity =
              (yield* Effect.promise(() => verify(token))) ??
              (verifyMcp && isMcpRequest(request)
                ? yield* Effect.promise(() => verifyMcp(token))
                : null);
            if (!identity)
              return yield* Effect.fail(
                problem(401, "The bearer access token is invalid or expired."),
              );
            const member = yield* signedInMember(identity, signIn).pipe(
              Effect.provideService(SelectedDatabase, database),
              Effect.tapError((error) =>
                Effect.logError("The membership could not be resolved", databaseFailure(error)),
              ),
              Effect.mapError(() => problem(500, "The membership could not be resolved.")),
            );
            if (member?.agentRank && !member.active)
              return yield* Effect.fail(
                problem(
                  403,
                  `Agent '${member.displayName}' is deactivated. Ask a human to reactivate it.`,
                ),
              );
            if (!member?.active)
              return yield* Effect.fail(
                problem(403, "An active organisation membership is required."),
              );
            return yield* next.pipe(
              Effect.provideService(CurrentMember, {
                ...member,
                tokenExpiresAt: identity.expiresAt,
                rearAdmiralDocumentWrites: config.rearAdmiralDocumentWrites,
              }),
              Effect.tap((response) => recordActivity(member, response.status)),
              Effect.map(noStore),
            );
          }),
      });
    }),
  );
}
