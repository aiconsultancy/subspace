import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { agentKey, agentToken } from "./certificates";
import {
  entraTenant,
  isolatedDatabase,
  signedInPerson,
  startApi,
  testDatabase,
} from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const audience = "https://api.example.com";

for (const backend of ["sqlite", "postgres"] as const) {
  test.skipIf(backend === "postgres" && !testDatabase)(
    `signed IRC grants on ${backend} follow current keys, placements and fleet access`,
    async () => {
      const database =
        backend === "sqlite"
          ? await isolatedSqliteDatabase()
          : await isolatedDatabase("irc_grants");
      let server: Awaited<ReturnType<typeof startApi>> | undefined;
      try {
        async function update(query: string) {
          if ("client" in database) await database.client.query(query);
          else {
            using db = new Database(database.path);
            db.run(query);
          }
        }
        const tenant = await entraTenant();
        const adminRole = "Subspace.Admin";
        server = await startApi(
          "url" in database ? database.url : undefined,
          {
            ...tenant.env,
            NODE_ENV: "production",
            DATABASE_BACKEND: backend,
            ...("path" in database ? { SQLITE_DATABASE_PATH: database.path } : {}),
            ENTRA_ADMIN_ROLE: adminRole,
            AGENT_TOKEN_AUDIENCE: audience,
          },
          tenant.fetchRemote,
        );
        const api = server;
        const admin = await signedInPerson(tenant, api, "Admin", [adminRole]);
        const person = await signedInPerson(tenant, api, "Operator");
        const { username } = await (await api.call("/api/v1/me", person.token)).json();
        async function fleet(slug: string) {
          const created = await api.call("/api/v1/fleets", admin.token, "POST", {
            name: slug,
            slug,
            ircHost: "irc.example.com",
            ircPort: 6697,
            ircTls: true,
          });
          expect(created.status).toBe(201);
          return (await created.json()).id as string;
        }
        const fleetId = await fleet("example");
        const other = await fleet("other");
        const url = (id = fleetId) => `/api/v1/fleets/${id}/irc-grants`;
        const nonce = crypto.randomUUID();
        const path = `${url()}?nonce=${nonce}`;
        async function officer(name: string, ship?: string, fleet = "example") {
          const profile = {
            name,
            rank: ship ? "captain" : "rearAdmiral",
            fleet,
            ship,
            ircNick: name,
            defaultModel: "example-model",
            serviceTokenClientId: crypto.randomUUID(),
          };
          const registration = await api.call("/api/v1/agents", admin.token, "POST", profile);
          expect(registration.status).toBe(201);
          const { userId, shipId } = await registration.json();
          const key = agentKey(ship ? "p256" : "ed25519");
          const keys = `/api/v1/agents/${userId}/credentials`;
          const credential = await api.call(keys, admin.token, "POST", {
            certificate: key.certificate,
            scopes: ["api"],
          });
          expect(credential.status).toBe(201);
          const { id } = await credential.json();
          return {
            userId,
            shipId,
            token: () => agentToken(key, audience),
            edit: (changes: object) =>
              api.call(`/api/v1/agents/${userId}`, admin.token, "PUT", { ...profile, ...changes }),
            revoke: () => api.call(`${keys}/${id}`, admin.token, "DELETE"),
            read: async (request = path) => api.call(request, await agentToken(key, audience)),
          };
        }
        const lead = await officer("Osprey");
        const captain = await officer("Raven", "Bridge");
        const foreign = await officer("Kestrel", undefined, "other");
        const fleets = await api.call("/api/v1/me/fleets", await lead.token());
        expect(fleets.status).toBe(200);
        expect(await fleets.json()).toEqual({ items: [] });
        expect((await api.call(path, admin.token)).status).toBe(403);
        expect(
          (await api.call(path, undefined, "GET", undefined, { "X-Subspace-Agent": "Raven" }))
            .status,
        ).toBe(401);
        expect((await lead.read(url())).status).toBe(400);
        expect((await lead.read(`${url()}?nonce=old`)).status).toBe(400);
        expect((await foreign.read()).status).toBe(403);
        expect((await captain.read(`${url(other)}?nonce=${nonce}`)).status).toBe(403);
        const token = await lead.token();
        const first = await api.call(path, token);
        expect(first.status).toBe(200);
        expect(first.headers.get("cache-control")).toContain("no-store");
        expect((await api.call(path, token)).status).toBe(401);
        const leadAccount = {
          account: "Osprey",
          subjectId: lead.userId,
          authority: "agent",
          role: "rearAdmiral",
        };
        const captainAccount = {
          account: "Raven",
          subjectId: captain.userId,
          authority: "agent",
          role: "captain",
        };
        const initial = await first.json();
        expect(initial).toEqual({
          fleetId,
          officerId: lead.userId,
          shipId: null,
          nonce,
          server: { host: "irc.example.com", port: 6697, tls: true },
          accounts: expect.arrayContaining([leadAccount, captainAccount]),
        });
        expect(initial.accounts).toHaveLength(2);
        const fresh = crypto.randomUUID();
        expect(await (await captain.read(`${url()}?nonce=${fresh}`)).json()).toMatchObject({
          nonce: fresh,
          shipId: captain.shipId,
          officerId: captain.userId,
        });
        async function grant(version: number, role: string | null) {
          const response = await api.call(
            `/api/v1/fleets/${fleetId}/access/${person.id}`,
            admin.token,
            "PUT",
            {
              version,
              role,
              pairing: false,
              providers: false,
            },
          );
          expect(response.status).toBe(200);
          return (await (await lead.read()).json()).accounts;
        }
        expect(await grant(0, "observer")).toEqual(initial.accounts);
        for (const [index, role] of ["admiral", "fleetAdmin"].entries()) {
          const accounts = await grant(index + 1, role);
          expect(accounts).toHaveLength(3);
          expect(accounts).toContainEqual({
            account: username,
            subjectId: person.id,
            authority: "human",
            role,
          });
        }
        await update(`update users set active = false where id = '${person.id}'`);
        expect((await (await lead.read()).json()).accounts).toEqual(initial.accounts);
        await update(`update users set active = true where id = '${person.id}'`);
        expect(await grant(3, null)).toEqual(initial.accounts);
        // Old authenticated IRC sessions can outlive a rename or transfer.
        const renamed = await captain.edit({ ircNick: "Raven2" });
        expect(renamed.status).toBe(200);
        const changed = await (await lead.read()).json();
        expect(changed.accounts).toHaveLength(2);
        expect(changed.accounts).toContainEqual({ ...captainAccount, account: "Raven2" });
        expect((await captain.edit({ fleet: "other", ircNick: "Raven2" })).status).toBe(200);
        expect((await captain.read()).status).toBe(401);
        expect((await (await lead.read()).json()).accounts).toEqual([leadAccount]);
        const peer = await officer("Merlin", "Deck");
        expect((await peer.read()).status).toBe(200);
        expect((await peer.revoke()).status).toBe(200);
        expect((await peer.read()).status).toBe(401);
        expect((await (await lead.read()).json()).accounts).toEqual([leadAccount]);
        const duplicate = await officer("Robin", "Deck");
        // Revoking a key alone leaves its owner in place. Two active officers
        // assigned to the same ship must not gain each other's permissions.
        expect((await duplicate.read()).status).toBe(403);
        expect((await (await lead.read()).json()).accounts).toEqual([leadAccount]);
        expect(
          (await api.call(`/api/v1/agents/${peer.userId}/deactivate`, admin.token, "POST", {}))
            .status,
        ).toBe(200);
        expect((await duplicate.read()).status).toBe(200);
        // An IRC-only credential cannot read the roster or confer officer authority.
        const scopes = backend === "sqlite" ? `'["irc"]'` : "array['irc']";
        await update(
          `update agent_credentials set scopes = ${scopes} where user_id = '${duplicate.userId}'`,
        );
        expect((await duplicate.read()).status).toBe(401);
        expect((await (await lead.read()).json()).accounts).toEqual([leadAccount]);
        await update(
          `update fleets set irc_host=null, irc_port=null, irc_tls=null where id = '${fleetId}'`,
        );
        expect((await lead.read()).status).toBe(403);
      } finally {
        await server?.close();
        await database.drop();
      }
    },
    60_000,
  );
}
