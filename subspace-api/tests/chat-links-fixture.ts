import { Database as Sqlite } from "bun:sqlite";
import { expect } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { linksPostgres, linksSqlite, type LinkTarget } from "../src/stores/chat-links/store";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import { entraTenant, isolatedDatabase, startApi } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

export async function chatLinksFixture(
  engine: "postgres" | "sqlite",
  media?: { audience: string; store: Parameters<typeof startApi>[3] },
) {
  const postgres = engine === "postgres" ? await isolatedDatabase("chat_links") : null;
  const sqlite = engine === "sqlite" ? await isolatedSqliteDatabase() : null;
  const connection = sqlite ? new Sqlite(sqlite.path) : null;
  const execute = async (statement: string, ...params: string[]) =>
    postgres
      ? postgres.client.query(statement, params)
      : connection!.query(statement).run(...params);
  const run = <A, E>(use: (links: ReturnType<typeof linksPostgres>) => Effect.Effect<A, E>) =>
    postgres
      ? Effect.runPromise(
          Effect.flatMap(Database, (db) => db.transaction((tx) => use(linksPostgres(tx)))).pipe(
            Effect.provide(databaseLayer(postgres.url, 2)),
          ),
        )
      : Effect.runPromise(
          Effect.scoped(
            Effect.flatMap(openSqlite(sqlite!.path), (db) =>
              db.transaction((tx) => use(linksSqlite(tx))),
            ),
          ),
        );
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  const close = async () => {
    await api?.close();
    connection?.close();
    await (postgres ?? sqlite)!.drop();
  };
  try {
    const tenant = await entraTenant();
    const organisationId = randomUUID(),
      fleetId = randomUUID(),
      officerId = randomUUID(),
      userId = randomUUID(),
      adminId = randomUUID();
    const officerSubject = randomUUID(),
      actorId = randomUUID(),
      adminSubject = randomUUID();
    const member = await tenant.sign(actorId),
      admin = await tenant.sign(adminSubject);
    await execute(
      "insert into organisations(id, provider, external_id) values ($1,'entra',$2)",
      organisationId,
      tenant.tenant,
    );
    await execute(
      "insert into users(id,organisation_id,subject,display_name,role) values ($1,$2,$3,'Alex','admin'),($4,$2,$5,'Sam','member')",
      adminId,
      organisationId,
      adminSubject,
      userId,
      actorId,
    );
    await execute(
      "insert into fleets(id,organisation_id,slug,name) values ($1,$2,'test','Test')",
      fleetId,
      organisationId,
    );
    await execute(
      `insert into users(id,organisation_id,subject,display_name,agent_rank,agent_fleet_id,agent_fleet,agent_model,registered_by_id${sqlite ? ",agent_name_key" : ""}) values($1,$2,$3,'admiral','rearAdmiral',$4,'test','example',$5${sqlite ? ",'admiral'" : ""})`,
      officerId,
      organisationId,
      officerSubject,
      fleetId,
      adminId,
    );
    const enrol = (fingerprint = "a") =>
      execute(
        "insert into agent_credentials (organisation_id,user_id,fingerprint,algorithm,certificate,public_key,scopes) values ($1,$2,$3,'ES256','example','example',$4)",
        organisationId,
        officerId,
        fingerprint.repeat(64),
        sqlite ? '["api"]' : "{api}",
      );
    const common = { fleetId, officerId };
    const env = {
      ...tenant.env,
      ...(sqlite && { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: sqlite.path }),
    };
    api = await startApi(postgres?.url, env, tenant.fetchRemote);
    const call = async (
      status: number,
      token: string,
      path: string,
      method = "POST",
      body?: unknown,
    ) => {
      const response = await api!.call("/api/v1" + path, token, method, body);
      const text = await response.text();
      expect(response.status, text).toBe(status);
      return text ? JSON.parse(text) : null;
    };
    const { id: initiativeId } = await call(201, admin, "/initiatives", "POST", {
      name: "Launch",
      ownerId: adminId,
    });
    const { id: projectId } = await call(201, admin, "/projects", "POST", {
      name: "Navigation",
      key: "NAV",
      initiativeId,
    });
    await execute("update initiatives set fleet_id=$1 where id=$2", fleetId, initiativeId);

    await call(200, admin, `/initiatives/${initiativeId}/members/${userId}`, "PUT", {
      version: 1,
      role: "contributor",
    });
    await api.close();
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const secret = randomUUID();
    const route = (platform: string, tenantId: string, actor: string) => ({
      id: randomUUID(),
      generation: randomUUID(),
      appId: "app",
      conversationId: randomUUID(),
      conversationKind: platform === "teams" ? "personal" : "im",
      tenantId,
      people: { [actor]: userId },
      operations: { ...common, platform },
      projectId,
    });
    const routes = [
      route("slack", "T1", "U1"),
      { ...route("teams", tenant.tenant, actorId), adviceTopic: "launch" },
    ] as const;
    const group = {
      ...route("teams", tenant.tenant, actorId),
      conversationKind: "groupChat",
      sharedReads: true,
    };
    const legacy = { ...route("slack", "T1", "U1"), operations: undefined };
    const startRelay = () =>
      startApi(
        postgres?.url,
        {
          ...env,
          ...(media && { AGENT_TOKEN_AUDIENCE: media.audience }),
          PROJECT_CHAT_RELAY: JSON.stringify({
            secret,
            publicKey: publicKey.export({ format: "pem", type: "spki" }),
            organisationId,
            routes: [...routes, group, legacy],
          }),
        },
        tenant.fetchRemote,
        media?.store,
      );
    api = await startRelay();
    const restart = async () => {
      await api!.close();
      api = await startRelay();
    };
    const slack: LinkTarget = {
      organisationId,
      userId,
      projectId,
      ...common,
      platform: "slack",
      tenantId: "T1",
      actorId: "U1",
    };
    const teams: LinkTarget = { ...slack, platform: "teams", tenantId: tenant.tenant, actorId };
    const challenge = async () =>
      (await call(200, member, "/project-chat/slack/T1/challenge")).code as string;
    return {
      api,
      call,
      restart,
      admin,
      member,
      adminId,
      userId,
      projectId,
      initiativeId,
      organisationId,
      officerId,
      fleetId,
      slack,
      teams,
      routes,
      group,
      legacy,
      privateKey,
      secret,
      execute,
      run,
      enrol,
      close,
      challenge,
      adminSubject,
      officerSignIn: () => tenant.sign(officerSubject),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
