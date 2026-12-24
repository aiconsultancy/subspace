import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { Member } from "../../identity";
import { maxInitiativeDepth } from "../../initiative-access";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import type { postgresRows } from "../fleet-reads/queries";
import type { RosterEdits } from "../initiative-members/contract";
import { requireInitiativeAdministrator } from "../initiative-members/policy";

export type LinkTarget = {
  organisationId: string;
  projectId: string;
  officerId: string;
  fleetId: string;
  userId: string;
  platform: "slack" | "teams";
  tenantId: string;
  actorId: string;
};

type Rows = ReturnType<typeof postgresRows>;
type Account = Pick<LinkTarget, "tenantId" | "actorId"> & { identityId: string };
type Edit = Pick<RosterEdits, "actor" | "audit">;
const refuse = () => Effect.fail(problem(403, "The project chat link is unavailable."));
const digest = (code: string) => createHash("sha256").update(code.toLowerCase()).digest("hex");

/** Match an authenticated provider subject, never a display name, email or manually entered handle. */
function teamsAccount(rows: Rows, organisationId: string, userId: string) {
  return Effect.gen(function* () {
    const accounts = yield* rows<Account>(sql`
      select o.external_id as "tenantId", u.subject as "actorId", u.id as "identityId"
      from users u join organisations o on o.id = u.organisation_id
      where u.organisation_id = ${organisationId} and u.id = ${userId} and o.provider = 'entra'
      union
      select external_organisation as "tenantId", subject as "actorId", id as "identityId"
      from member_identities
      where organisation_id = ${organisationId} and user_id = ${userId} and provider = 'entra'`);
    const account = accounts[0];
    if (accounts.length !== 1 || !account || !isUuid(account.tenantId) || !isUuid(account.actorId))
      return yield* refuse();
    return account;
  });
}

/** The caller holds the organisation write lock until the operation has committed. */
export function chatLinks(rows: Rows, apiScope: SQL) {
  const enrolment = (target: LinkTarget) =>
    Effect.gen(function* () {
      const { organisationId, officerId, fleetId, projectId, userId } = target;
      const credentials = yield* rows<{ id: string }>(sql`
      with recursive branch(id, parent_id, fleet_id, depth) as (
        select i.id, i.parent_id, i.fleet_id, 1
        from projects p
        join initiatives i on i.organisation_id = p.organisation_id and i.id = p.initiative_id
        where p.organisation_id = ${organisationId} and p.id = ${projectId}
          and p.archived_at is null and not i.archived
        union all
        select i.id, i.parent_id, i.fleet_id, b.depth + 1
        from branch b
        join initiatives i on i.organisation_id = ${organisationId} and i.id = b.parent_id
        where not i.archived and b.depth < ${maxInitiativeDepth}
      ), nearest as (
        select b.id, b.fleet_id from branch b
        where b.fleet_id is not null or exists (
          select 1 from initiative_fleets f
          where f.organisation_id = ${organisationId} and f.initiative_id = b.id)
        order by b.depth limit 1
      )
      select k.id from users o
      join agent_credentials k on k.organisation_id = o.organisation_id and k.user_id = o.id
            and k.revoked_at is null and ${apiScope}
      where o.organisation_id = ${organisationId} and o.id = ${officerId} and o.active
        and o.agent_rank = 'rearAdmiral' and o.agent_fleet_id = ${fleetId} and o.agent_ship_id is null
        -- Require a complete active branch, then use the nearest set before matching the fleet.
        and exists (select 1 from branch where parent_id is null)
        and exists (select 1 from nearest n where n.fleet_id = ${fleetId} or exists (
          select 1 from initiative_fleets f where f.organisation_id = ${organisationId}
            and f.initiative_id = n.id and f.fleet_id = ${fleetId}))
        and not exists (select 1 from users other where other.organisation_id = o.organisation_id
          and other.agent_fleet_id = o.agent_fleet_id and other.active
          and other.agent_rank = 'rearAdmiral' and other.id <> o.id)
        and exists (select 1 from users u where u.organisation_id = o.organisation_id
          and u.id = ${userId} and u.active and u.agent_rank is null) order by k.id`);
      if (!credentials.length) return yield* refuse();
      return credentials.map(({ id }) => id);
    });
  const verify = (target: LinkTarget, credentialId?: string) =>
    Effect.gen(function* () {
      const credentials = yield* enrolment(target);
      if (credentialId !== undefined && !credentials.includes(credentialId)) return yield* refuse();
      let identityId = target.userId;
      const { organisationId, userId, platform, tenantId, actorId } = target;
      if (platform === "teams") {
        const account = yield* teamsAccount(rows, organisationId, userId);
        if (account.tenantId !== tenantId || account.actorId !== actorId) return yield* refuse();
        identityId = account.identityId;
      }
      const [binding] = yield* rows<{ id: string }>(sql`
      select id from project_chat_links where organisation_id = ${organisationId} and user_id = ${userId}
        and platform = ${platform} and tenant_id = ${tenantId} and actor_id = ${actorId}`);
      if (!binding) return yield* refuse();
      // A new link, provider identity or officer credential invalidates outstanding work.
      return digest([binding.id, identityId, ...credentials].join(":"));
    });
  const pair = (target: LinkTarget, code: string) =>
    Effect.gen(function* () {
      if (target.platform !== "slack" || !/^[0-9a-f]{48}$/iu.test(code)) return yield* refuse();
      yield* enrolment(target);
      const { organisationId, userId, tenantId, actorId } = target;
      const [challenge] = yield* rows(sql`
      delete from project_chat_challenges where organisation_id = ${organisationId}
        and user_id = ${userId} and workspace = ${tenantId} and digest = ${digest(code)}
        and expires_at > ${Date.now()} returning user_id`);
      if (!challenge) return yield* refuse();
      // Never let a fresh code transfer an existing account to another person.
      const [link] = yield* rows(sql`
      insert into project_chat_links (id, organisation_id, user_id, platform, tenant_id, actor_id)
      values (${randomUUID()}, ${organisationId}, ${userId}, 'slack', ${tenantId}, ${actorId})
      on conflict do nothing returning id`);
      if (!link) return yield* refuse();
    });
  return { verify, pair, enrolment };
}

export type LinkChange =
  | { kind: "challenge"; workspace: string }
  | { kind: "revoke"; workspace: string; userId: string }
  | { kind: "teams"; userId: string; enabled: boolean };

type Route = { readonly tenantId: string; readonly people: Readonly<Record<string, string>> };
export function manageLink(
  rows: Rows,
  edits: Edit,
  member: Member,
  change: LinkChange,
  routes: readonly Route[],
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const userId = change.kind === "challenge" ? member.id : change.userId.toLowerCase();
    if (member.agentRank || member.service) return yield* refuse();
    if (change.kind === "teams" || userId !== member.id)
      yield* requireInitiativeAdministrator(edits, member);
    const target = yield* edits.actor(organisationId, userId);
    if (
      !target ||
      target.agentRank ||
      (!target.active &&
        (change.kind === "challenge" || (change.kind === "teams" && change.enabled)))
    )
      return yield* refuse();

    if (change.kind === "challenge") {
      if (
        !routes.some((route) =>
          Object.values(route.people).some((id) => id.toLowerCase() === userId),
        )
      )
        return yield* refuse();
      const code = randomBytes(24).toString("hex");
      const expiresAt = Date.now() + 600_000;
      yield* rows(sql`
        insert into project_chat_challenges (organisation_id, user_id, workspace, digest, expires_at)
        values (${organisationId}, ${userId}, ${change.workspace}, ${digest(code)}, ${expiresAt})
        on conflict (organisation_id,user_id) do update set workspace = excluded.workspace,
          digest = excluded.digest, expires_at = excluded.expires_at returning user_id`);
      return { code, expiresAt: new Date(expiresAt).toISOString() };
    }
    if (change.kind === "revoke") {
      yield* rows(sql`delete from project_chat_challenges where organisation_id = ${organisationId}
        and user_id = ${userId} and workspace = ${change.workspace} returning user_id`);
      yield* rows(sql`delete from project_chat_links where organisation_id = ${organisationId}
        and user_id = ${userId} and platform = 'slack' and tenant_id = ${change.workspace} returning id`);
    } else {
      const account = change.enabled
        ? yield* teamsAccount(rows, organisationId, userId)
        : undefined;
      if (account) {
        const { tenantId, actorId } = account;
        if (
          !routes.some(
            (route) =>
              route.tenantId === tenantId && route.people[actorId]?.toLowerCase() === userId,
          )
        )
          return yield* refuse();
        const [existing] =
          yield* rows(sql`select id from project_chat_links where organisation_id = ${organisationId}
          and user_id = ${userId} and platform = 'teams' and tenant_id=${tenantId} and actor_id=${actorId}`);
        if (existing) return;
      }
      yield* rows(sql`delete from project_chat_links where organisation_id = ${organisationId}
        and user_id = ${userId} and platform = 'teams' returning id`);
      if (account) {
        const { tenantId, actorId } = account;
        const [created] = yield* rows(sql`
          insert into project_chat_links (id, organisation_id, user_id, platform, tenant_id, actor_id)
          values (${randomUUID()}, ${organisationId}, ${userId}, 'teams', ${tenantId}, ${actorId})
          on conflict do nothing returning id`);
        if (!created) return yield* refuse();
      }
    }
    const enabled = change.kind === "teams" && change.enabled;
    yield* edits.audit(member, {
      action: "projectChat.bindingChanged",
      entityType: "User",
      entityId: userId,
      summary: "Changed a project chat binding.",
      changes: { platform: change.kind === "teams" ? "teams" : "slack", enabled },
    });
    return;
  });
}
