import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  entraTenant,
  isolatedDatabase,
  signedInPerson,
  startApi,
  testDatabase,
} from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Person = Awaited<ReturnType<typeof signedInPerson>>;
const path = (id: string) => `/api/v1/users/${id}/username`;

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `username administration on ${engine}`,
    () => {
      let fixture: Awaited<ReturnType<typeof isolatedDatabase | typeof isolatedSqliteDatabase>>;
      let api: Awaited<ReturnType<typeof startApi>>;
      let tenant: Awaited<ReturnType<typeof entraTenant>>;
      let admin: Person;
      let member: Person;
      const subject = crypto.randomUUID();

      async function rows(query: string) {
        if ("client" in fixture) return (await fixture.client.query(query)).rows;
        using db = new Database(fixture.path);
        return db.query(query).all();
      }

      beforeAll(async () => {
        tenant = await entraTenant();
        fixture =
          engine === "postgres"
            ? await isolatedDatabase("username_admin")
            : await isolatedSqliteDatabase();
        api = await startApi(
          "url" in fixture ? fixture.url : undefined,
          {
            ...tenant.env,
            ...("path" in fixture
              ? { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: fixture.path }
              : {}),
            ENTRA_ADMIN_ROLE: "Example.Admin",
            RESERVED_USERNAMES: "reserved",
          },
          tenant.fetchRemote,
        );
        admin = await signedInPerson(tenant, api, "Alex", ["Example.Admin"]);
        const token = await tenant.sign(subject, { given_name: "Robin" });
        const me = await api.call("/api/v1/me", token);
        member = { token, id: (await me.json()).userId };
      });
      afterAll(async () => {
        await api?.close();
        await fixture?.drop();
      });

      const put = (id: string, username: string, version?: number, actor = admin) =>
        api.call(path(id), actor.token, "PUT", { username, version });
      async function read(id: string) {
        const result = await api.call(path(id), admin.token);
        expect(result.status).toBe(200);
        return (await result.json()) as {
          username: string | null;
          userId: string;
          version: number;
        };
      }

      test("restricts reads and writes and refuses missing versions and reserved or occupied names", async () => {
        expect((await api.call(path(member.id))).status).toBe(401);
        expect((await api.call(path(member.id), member.token)).status).toBe(403);
        expect((await put(member.id, "Changed", 1, member)).status).toBe(403);
        expect((await put(crypto.randomUUID(), "Changed", 1)).status).toBe(404);
        const current = await read(member.id);
        expect((await put(member.id, "Changed")).status).toBe(400);
        const override = await api.call(path(member.id), admin.token, "PUT", {
          username: "Changed",
          version: current.version,
          reuseRetired: true,
        });
        expect(override.status).toBe(400);
        expect(await read(member.id.toUpperCase())).toEqual(current);
        for (const value of ["Guest-test", "1abc", "NickServ", "ReSeRvEd"]) {
          expect((await put(member.id, value, current.version)).status).toBe(400);
        }
        expect((await put(member.id, "alex", current.version)).status).toBe(409);
        expect(await read(member.id)).toEqual(current);
      });

      test("serialises writers and keeps attribution, retirement and version on the committed change", async () => {
        const before = await read(member.id);
        const results = await Promise.all(
          ["First", "Second"].map((name) => put(member.id, name, before.version)),
        );
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        const current = await read(member.id);
        expect(current.version).toBe(before.version + 1);
        expect(await results.find((r) => r.status === 409)!.json()).toMatchObject({
          currentVersion: current.version,
        });
        expect(await results.find((r) => r.status === 200)!.json()).toEqual(current);
        expect(await (await put(member.id, current.username!, current.version)).json()).toEqual(
          current,
        );
        expect((await put(admin.id, before.username!, (await read(admin.id)).version)).status).toBe(
          409,
        );
        expect(
          await rows(
            `select actor_id, source from audit_logs where action='usernameSet' and entity_id='${member.id}'`,
          ),
        ).toEqual([{ actor_id: admin.id, source: "rest" }]);
      });

      test("the CLI advances human versions even if the original spelling is restored", async () => {
        const current = await read(member.id);
        for (const name of ["Reserved", current.username!]) {
          const processResult = Bun.spawnSync(
            [process.execPath, "scripts/username.ts", "entra", tenant.tenant, subject, name],
            {
              env: {
                PATH: process.env.PATH,
                ...("url" in fixture
                  ? { DATABASE_BACKEND: "postgres", DATABASE_URL: fixture.url }
                  : { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: fixture.path }),
              },
            },
          );
          expect(processResult.exitCode, processResult.stderr.toString()).toBe(0);
        }
        expect(await read(member.id)).toEqual({ ...current, version: current.version + 2 });
        expect((await put(member.id, "Stale", current.version)).status).toBe(409);
      });

      test("refuses an exhausted version without attributing the failure to the name", async () => {
        const target = await signedInPerson(tenant, api, "Finley");
        await rows(`update users set version = 2147483647 where id = '${target.id}' returning id`);
        const response = await put(target.id, "NewHandle", 2147483647);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          currentVersion: 2147483647,
          detail: "The member version limit is reached.",
        });
      });

      test("changes the agent nick and username together", async () => {
        const agent = crypto.randomUUID();
        const columns = engine === "sqlite" ? ",agent_name_key" : "";
        const name = engine === "sqlite" ? ",'pilot'" : "";
        await rows(`insert into users (id, organisation_id, subject, display_name, agent_rank,
        agent_fleet, agent_model, registered_by_id${columns})
        select '${agent}', organisation_id, 'pilot', 'Pilot', 'captain', 'north', 'example', id${name}
        from users where id = '${admin.id}' returning id`);
        const current = await read(agent);
        expect((await put(agent, "Pilot_Nick", current.version)).status).toBe(200);
        expect(
          await rows(`select username,agent_irc_nick,version from users where id='${agent}'`),
        ).toEqual([
          { username: "Pilot_Nick", agent_irc_nick: "Pilot_Nick", version: current.version + 1 },
        ]);
      });
    },
  );
}
