import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import * as schema from "../../db/sqlite-schema";
import { keyTokenStoreSqlite, stampDue } from "../key-token/sqlite";
import type { IrcSignInStore } from "./contract";
import { type HqRow, hqRoster, hqRosterReply } from "./hq";
import { ircQueries } from "../sign-in-queries";

export function ircSignInStoreSqlite(db: SqliteDatabase): IrcSignInStore {
  const { agentCredentials, organisations, users } = schema;
  const query = ircQueries(schema);
  return {
    certificates: (org, fingerprint) =>
      db
        .select({ ...query.certificateFields, stampDue })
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
    headquarters: (org) => db.all<HqRow>(hqRoster(schema, org)).pipe(Effect.map(hqRosterReply)),
    activeCredential: (organisationId, userId, credentialId) =>
      db
        .select({ ...query.scopeFields, stampDue })
        .from(agentCredentials)
        .where(query.activeCredential(organisationId, userId, credentialId))
        .pipe(Effect.map(([row]) => row)),
    touch: keyTokenStoreSqlite(db).touch,
  };
}
