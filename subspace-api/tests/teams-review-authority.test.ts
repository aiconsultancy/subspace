import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { postgresRows, sqliteRows } from "../src/stores/fleet-reads/queries";
import { authorityPostgres, authoritySqlite } from "../src/stores/teams-reviews/authority";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function exercise(
  authority: ReturnType<typeof authorityPostgres>,
  rows: ReturnType<typeof postgresRows>,
  sqlite: boolean,
) {
  return Effect.gen(function* () {
    const organisationId = randomUUID(),
      projectId = randomUUID(),
      tenantId = randomUUID();
    const officerId = randomUUID(),
      fleetId = randomUUID(),
      other = randomUUID(),
      parent = randomUUID(),
      child = randomUUID();
    const owner = randomUUID(),
      reviewerId = randomUUID(),
      objectId = randomUUID(),
      officerSubject = randomUUID();
    const target = { organisationId, projectId, officerId, fleetId, tenantId };
    const check = authority.check(target);
    const review = authority.reviewer(target, objectId, "provisioned");
    const denied = (action: typeof check | typeof review) =>
      Effect.map(Effect.flip(Effect.asVoid(action)), (failure) =>
        expect(failure).toMatchObject({ status: 403 }),
      );
    yield* rows(sql`insert into organisations(id,provider,external_id,initiative_access_mode)
      values (${organisationId},'entra',${tenantId},'scoped') returning id`);
    yield* rows(sql`insert into fleets(id,organisation_id,slug,name) values
      (${fleetId},${organisationId},'alpha','Alpha'),(${other},${organisationId},'beta','Beta') returning id`);
    yield* rows(sql`insert into users(id,organisation_id,display_name,subject) values
      (${owner},${organisationId},'Owner',${randomUUID()}),
      (${reviewerId},${organisationId},'Reviewer',${objectId}) returning id`);
    yield* rows(sql`insert into users(id,organisation_id,display_name,subject,agent_rank,agent_fleet_id,
      agent_fleet,agent_model,registered_by_id${sqlite ? sql`,agent_name_key` : sql.empty()})
      values (${officerId},${organisationId},'Admiral',${officerSubject},'rearAdmiral',${fleetId},
        'alpha','example',${owner}${sqlite ? sql`,'admiral'` : sql.empty()}) returning id`);
    yield* rows(sql`insert into initiatives(id,organisation_id,name,owner_id,fleet_id,parent_id) values
      (${parent},${organisationId},'Parent',${owner},${fleetId},null),
      (${child},${organisationId},'Child',${owner},null,${parent}) returning id`);
    yield* rows(sql`insert into projects(id,organisation_id,key,name,lead_id,created_by_user_id,initiative_id,default_state_id)
      values (${projectId},${organisationId},'REV','Review',${owner},${owner},${child},${randomUUID()}) returning id`);
    yield* denied(check);
    yield* rows(sql`insert into agent_credentials(organisation_id,user_id,fingerprint,algorithm,certificate,public_key,scopes)
      values (${organisationId},${officerId},${"a".repeat(64)},'ES256','example','example',${sqlite ? '["irc"]' : "{irc}"}) returning id`);
    yield* denied(check);
    yield* rows(
      sql`update agent_credentials set scopes=${sqlite ? '["api"]' : "{api}"} returning id`,
    );
    yield* check;
    yield* denied(review);
    yield* rows(sql`insert into project_memberships(organisation_id,project_id,user_id,role)
      values (${organisationId},${projectId},${reviewerId},'viewer') returning user_id`);
    expect(yield* review).toMatchObject({
      id: reviewerId,
      role: "member",
      roleSource: "provisioned",
    });
    yield* denied(
      authority.reviewer({ ...target, tenantId: randomUUID() }, objectId, "provisioned"),
    );
    yield* denied(authority.reviewer(target, officerSubject, "provisioned"));
    yield* denied(authority.reviewer(target, "Reviewer", "provisioned"));
    yield* rows(sql`update users set active=false where id=${reviewerId} returning id`);
    yield* denied(review);
    yield* rows(sql`update users set active=true where id=${reviewerId} returning id`);
    yield* rows(sql`delete from project_memberships returning user_id`);
    yield* denied(review);
    yield* rows(
      sql`update users set role='admin',token_role='member' where id=${reviewerId} returning id`,
    );
    expect((yield* review).role).toBe("admin");
    yield* denied(authority.reviewer(target, objectId, "lowerOfBoth"));
    yield* rows(sql`update organisations set provider='pairing' returning id`);
    yield* denied(review);
    yield* rows(sql`insert into member_identities(organisation_id,user_id,provider,external_organisation,subject)
      values(${organisationId},${reviewerId},'entra',${tenantId},${objectId}) returning id`);
    expect((yield* review).id).toBe(reviewerId);
    // A nearer assignment supersedes an inherited assignment. A second assigned fleet still qualifies.
    yield* rows(sql`update initiatives set fleet_id=${other} where id=${child} returning id`);
    yield* denied(check);
    yield* rows(sql`insert into initiative_fleets(organisation_id,initiative_id,fleet_id)
      values(${organisationId},${child},${fleetId}) returning fleet_id`);
    yield* check;
    yield* rows(sql`update initiatives set archived=true where id=${parent} returning id`);
    expect(yield* Effect.flip(check)).toMatchObject({ status: 409 });
    yield* rows(sql`update initiatives set archived=false returning id`);
    yield* rows(sql`update projects set archived_at=${sqlite ? sql`1` : sql`now()`} returning id`);
    yield* denied(check);
    yield* rows(sql`update projects set archived_at=null returning id`);
    yield* rows(sql`update users set active=false where id=${officerId} returning id`);
    yield* denied(check);
    yield* rows(sql`update users set active=true where id=${officerId} returning id`);
    yield* check;
    yield* rows(
      sql`update agent_credentials set revoked_at=${sqlite ? sql`1` : sql`now()`} returning id`,
    );
    yield* denied(review);
  });
}

test("Teams review authority on SQLite", () =>
  withSqlite((db) => db.transaction((tx) => exercise(authoritySqlite(tx), sqliteRows(tx), true))));
test.skipIf(!testDatabase)(
  "Teams review authority on PostgreSQL",
  async () => {
    const fixture = await isolatedDatabase("teams_authority");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) => exercise(authorityPostgres(tx), postgresRows(tx), false)),
        ).pipe(Effect.provide(databaseLayer(fixture.url, 2))),
      );
    } finally {
      await fixture.drop();
    }
  },
  30000,
);
