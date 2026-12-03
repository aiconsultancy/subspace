import { and, asc, eq, ne, sql, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { Provider } from "../../config";
import { column } from "../../db/column";
import type { LinkableAccount } from "../member-lookup/lookup";

type ProviderSchema = Pick<
  typeof postgres | typeof sqlite,
  "organisations" | "memberIdentities" | "users"
>;
type BindingSchema = Pick<typeof postgres | typeof sqlite, "organisations" | "memberIdentities">;
type ProviderTenant = Pick<LinkableAccount, "provider" | "externalOrganisation">;

/** The claim and release predicates, keeping the supplied schema's native column types. */
export function providerClaimQueries<S extends ProviderSchema>(schema: S) {
  const organisations = column(schema, "organisations");
  const memberIdentities = column(schema, "memberIdentities");
  const users = column(schema, "users");
  const tenantScope = (account: ProviderTenant) =>
    and(
      eq(memberIdentities.provider, account.provider),
      eq(memberIdentities.externalOrganisation, account.externalOrganisation),
    );
  return {
    /** The provider organisation's own row. */
    organisation: (provider: Provider, externalId: string) =>
      and(eq(organisations.provider, provider), eq(organisations.externalId, externalId)),
    /** The accounts of one provider organisation, optionally outside its own Subspace organisation. */
    tenant: (account: ProviderTenant, ownId?: string) =>
      and(tenantScope(account), ownId ? ne(memberIdentities.organisationId, ownId) : undefined),
    /** The exact link an account presents: its subject is always required. */
    link: (account: LinkableAccount) =>
      and(tenantScope(account), eq(memberIdentities.subject, account.subject)),
    /** Whether the provider organisation has any member, as the backend's native Boolean or number. */
    hasMembers: <T extends boolean | number>() =>
      sql<T>`exists (select 1 from ${users} where ${users.organisationId} = ${organisations.id})`,
  };
}

/** The binding listing's projection, join, grouping, order and native count. */
export function providerBindingQuery<S extends BindingSchema>(schema: S, accounts: SQL<number>) {
  const organisations = column(schema, "organisations");
  const memberIdentities = column(schema, "memberIdentities");
  const fields = {
    organisationProvider: column(organisations, "provider"),
    organisationId: column(organisations, "externalId"),
    provider: column(memberIdentities, "provider"),
    externalOrganisation: column(memberIdentities, "externalOrganisation"),
    accounts,
  };
  const groupBy = [
    fields.organisationProvider,
    fields.organisationId,
    fields.provider,
    fields.externalOrganisation,
  ];
  return {
    fields,
    join: eq(organisations.id, memberIdentities.organisationId),
    groupBy,
    orderBy: groupBy.map(asc),
  };
}
