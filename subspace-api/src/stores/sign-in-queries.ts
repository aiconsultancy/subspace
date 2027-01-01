import { and, eq, isNotNull, isNull, type SQL } from "drizzle-orm";
import type * as postgres from "../schema";
import type * as sqlite from "../db/sqlite-schema";
import { column } from "../db/column";
import type { LinkableAccount, SignInAccount } from "./member-lookup/lookup";

type Schema = Pick<
  typeof postgres | typeof sqlite,
  | "agentCredentials"
  | "users"
  | "organisations"
  | "fleets"
  | "ships"
  | "memberActivity"
  | "memberIdentities"
  | "serviceAgents"
  | "serviceIdentitySwitch"
>;

type Credentials = Schema["agentCredentials"];

export const activeCredentialFingerprint = (credentials: Credentials, fingerprint: string) =>
  and(eq(credentials.fingerprint, fingerprint), isNull(credentials.revokedAt));

/** Query shapes retain the supplied schema's native column codecs. */
export function ircQueries<S extends Schema>(schema: S) {
  const credentials = column(schema, "agentCredentials");
  const users = column(schema, "users");
  const organisations = column(schema, "organisations");
  return {
    certificateFields: {
      credentialId: column(credentials, "id"),
      scopes: column(credentials, "scopes"),
      userId: column(users, "id"),
      agentRank: column(users, "agentRank"),
      active: column(users, "active"),
      username: column(users, "username"),
    },
    memberJoin: and(
      eq(users.organisationId, credentials.organisationId),
      eq(users.id, credentials.userId),
    ),
    organisationJoin: eq(organisations.id, credentials.organisationId),
    certificates: (
      provider: typeof postgres.organisations.$inferSelect.provider,
      externalOrganisation: string,
      fingerprint: string,
    ) =>
      and(
        activeCredentialFingerprint(credentials, fingerprint),
        eq(organisations.provider, provider),
        eq(organisations.externalId, externalOrganisation),
      ),
    administratorFields: { username: column(users, "username") },
    administrators: (
      provider: typeof postgres.organisations.$inferSelect.provider,
      externalOrganisation: string,
    ) =>
      and(
        eq(organisations.provider, provider),
        eq(organisations.externalId, externalOrganisation),
        eq(users.role, "admin"),
        eq(users.active, true),
        isNull(users.agentRank),
      ),
    accountFields: {
      organisationId: column(users, "organisationId"),
      active: column(users, "active"),
      username: column(users, "username"),
      provider: column(organisations, "provider"),
      externalId: column(organisations, "externalId"),
    },
    accountJoin: eq(organisations.id, users.organisationId),
    account: (userId: string) => eq(users.id, userId),
    scopeFields: { scopes: column(credentials, "scopes") },
    activeCredential: (organisationId: string, userId: string, credentialId: string) =>
      and(
        eq(credentials.organisationId, organisationId),
        eq(credentials.userId, userId),
        eq(credentials.id, credentialId),
        isNull(credentials.revokedAt),
      ),
  };
}

export function credentialQuery<S extends Schema>(schema: S) {
  const { agentCredentials: credential, users: member, organisations, fleets, ships } = schema;
  const { serviceAgents } = schema;
  const credentials = column(schema, "agentCredentials");
  return {
    fields: {
      credential: {
        id: column(credentials, "id"),
        scopes: column(credentials, "scopes"),
        algorithm: column(credentials, "algorithm"),
        publicKey: column(credentials, "publicKey"),
      },
      member: column(schema, "users"),
      provider: column(column(schema, "organisations"), "provider"),
      fleet: column(column(schema, "fleets"), "slug"),
      ship: column(column(schema, "ships"), "name"),
      // A service identity's project: what confines it (`service-identity.ts`).
      serviceProjectId: column(column(schema, "serviceAgents"), "projectId"),
      serviceAssigneeId: column(column(schema, "serviceAgents"), "assigneeId"),
      serviceEnrolledById: column(column(schema, "serviceAgents"), "createdById"),
      // Whether service identities are enabled for the installation (`scripts/service-identities.ts`).
      serviceEnabled: column(column(schema, "serviceIdentitySwitch"), "enabled"),
    },
    memberJoin: and(
      eq(member.organisationId, credential.organisationId),
      eq(member.id, credential.userId),
    ),
    serviceJoin: and(
      eq(serviceAgents.organisationId, member.organisationId),
      eq(serviceAgents.userId, member.id),
    ),
    switchJoin: eq(schema.serviceIdentitySwitch.id, 1),
    organisationJoin: eq(organisations.id, credential.organisationId),
    fleetJoin: eq(fleets.id, member.agentFleetId),
    shipJoin: eq(ships.id, member.agentShipId),
    where: (fingerprint: string) => activeCredentialFingerprint(credential, fingerprint),
    revoked: (fingerprint: string) =>
      and(eq(credential.fingerprint, fingerprint), isNotNull(credential.revokedAt)),
  };
}

export function activityJoin({ memberActivity, users }: Schema) {
  return and(
    isNull(users.agentRank),
    eq(memberActivity.organisationId, users.organisationId),
    eq(memberActivity.userId, users.id),
  );
}

export function memberQueries<S extends Schema>(schema: S) {
  const { users, fleets, ships, organisations, memberIdentities: identities } = schema;
  return {
    fields: {
      member: column(schema, "users"),
      fleet: column(column(schema, "fleets"), "slug"),
      ship: column(column(schema, "ships"), "name"),
    },
    fleetJoin: eq(fleets.id, users.agentFleetId),
    shipJoin: eq(ships.id, users.agentShipId),
    organisationJoin: eq(users.organisationId, organisations.id),
    identityJoin: and(
      eq(users.organisationId, identities.organisationId),
      eq(users.id, identities.userId),
    ),
    registered: (account: SignInAccount, notReserved: readonly SQL[]) =>
      and(
        eq(users.subject, account.subject),
        ...notReserved,
        eq(organisations.provider, account.provider),
        eq(organisations.externalId, account.externalOrganisation),
      ),
    linked: (account: LinkableAccount) =>
      and(
        eq(identities.provider, account.provider),
        eq(identities.externalOrganisation, account.externalOrganisation),
        eq(identities.subject, account.subject),
      ),
  };
}
