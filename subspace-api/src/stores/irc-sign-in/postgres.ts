import { Effect } from "effect";
import type { Database } from "../../db";
import * as schema from "../../schema";
import { keyTokenStorePostgres } from "../key-token/postgres";
import type { IrcSignInStore } from "./contract";
import { type HqRow, hqRoster, hqRosterReply } from "./hq";
import { ircQueries } from "../sign-in-queries";

export function ircSignInStorePostgres(db: (typeof Database)["Service"]): IrcSignInStore {
  const { agentCredentials, organisations, users } = schema;
  const query = ircQueries(schema);
  return {
    certificates: (org, fingerprint) =>
      db
        .select(query.certificateFields)
        .from(agentCredentials)
        .innerJoin(users, query.memberJoin)
        .innerJoin(organisations, query.organisationJoin)
        .where(query.certificates(org.provider, org.externalOrganisation, fingerprint))
        .limit(2),
    account: (userId) =>
      db
        .select(query.accountFields)
        .from(users)
        .innerJoin(organisations, query.accountJoin)
        .where(query.account(userId))
        .pipe(Effect.map(([row]) => row)),
    administrators: (org) =>
      db
        .select(query.administratorFields)
        .from(users)
        .innerJoin(organisations, query.accountJoin)
        .where(query.administrators(org.provider, org.externalOrganisation)),
    headquarters: (org) =>
      db.execute<HqRow>(hqRoster(schema, org), "objects").pipe(Effect.map(hqRosterReply)),
    activeScopes: (organisationId, userId, credentialId) =>
      db
        .select(query.scopeFields)
        .from(agentCredentials)
        .where(query.activeScopes(organisationId, userId, credentialId))
        .pipe(Effect.map(([row]) => row?.scopes)),
    touch: keyTokenStorePostgres(db).touch,
  };
}
