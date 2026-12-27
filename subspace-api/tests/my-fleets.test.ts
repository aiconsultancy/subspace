import { expect, test } from "bun:test";
import { testDatabase } from "./entra-stack";
import { mcpEvidenceFixture } from "./mcp-evidence-fixture";

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `lists the person's fleet roles and messaging access on ${engine}`,
    async () => {
      const api = await mcpEvidenceFixture(engine);
      try {
        async function signIn(name: string, organisation = "example-fleets") {
          const response = await api.call("/api/v1/auth/dev/token", undefined, "POST", {
            email: `${name}@example.test`,
            organisation,
          });
          expect(response.status).toBe(200);
          const { accessToken } = await response.json();
          const me = await api.call("/api/v1/me", accessToken);
          expect(me.status).toBe(200);
          return { token: accessToken, userId: (await me.json()).userId };
        }
        const owner = await signIn("owner");
        const admin = await signIn("second-admin");
        const person = await signIn("operator");
        const member = await signIn("member");
        const other = await signIn("owner", "example-other-fleets");
        async function createFleet(
          slug: string,
          name: string,
          token = owner.token,
        ): Promise<string> {
          const response = await api.call("/api/v1/fleets", token, "POST", {
            slug,
            name,
            ircHost: "irc.example.com",
            ircPort: 6697,
            ircTls: true,
          });
          const body = await response.text();
          expect(response.status, body).toBe(201);
          return JSON.parse(body).id;
        }
        const local = await api.call("/api/v1/fleets/local", owner.token);
        expect(local.status).toBe(200);
        const privateFleet = (await local.json()).id;
        const admiralFleet = await createFleet("admiral", "Bravo");
        const adminFleet = await createFleet("admin", "Bravo");
        const observerFleet = await createFleet("observer", "Alpha");
        const publicFleet = await createFleet("public", "Charlie");
        await createFleet("outside", "Outside", other.token);
        async function grant(fleetId: string, userId: string, role: string, version = 0) {
          const response = await api.call(
            `/api/v1/fleets/${fleetId}/access/${userId}`,
            owner.token,
            "PUT",
            {
              version,
              role,
              pairing: false,
              officerCode: false,
              providers: false,
            },
          );
          expect(response.status, await response.text()).toBe(200);
        }
        async function list(token: string) {
          const response = await api.call("/api/v1/me/fleets", token);
          expect(response.status).toBe(200);
          return response.json();
        }
        expect(await list(member.token)).toEqual({ items: [] });
        await grant(admiralFleet, person.userId, "admiral");
        await grant(adminFleet, person.userId, "fleetAdmin");
        await grant(observerFleet, person.userId, "observer");
        await grant(observerFleet, admin.userId, "observer", 1);
        await api.execute("update users set role = 'admin' where id = $1", admin.userId);
        await api.execute(
          "insert into fleet_access (fleet_id, all_members_observer) values ($1, true) on conflict (fleet_id) do update set all_members_observer = true",
          publicFleet,
        );

        const bravo = [admiralFleet, adminFleet].sort().map((id) => ({
          id,
          name: "Bravo",
          role: id === admiralFleet ? "admiral" : "fleetAdmin",
          canMessage: true,
        }));
        const publicObserver = {
          id: publicFleet,
          name: "Charlie",
          role: "observer",
          canMessage: false,
        };
        expect(await list(person.token)).toEqual({
          items: [
            { id: observerFleet, name: "Alpha", role: "observer", canMessage: false },
            ...bravo,
            publicObserver,
          ],
        });
        expect(await list(member.token)).toEqual({ items: [publicObserver] });
        const inherited = {
          items: [
            { id: observerFleet, name: "Alpha" },
            ...bravo.map(({ id, name }) => ({ id, name })),
            { id: publicFleet, name: "Charlie" },
            { id: privateFleet, name: "Local fleet" },
          ].map((fleet) => ({ ...fleet, role: "fleetAdmin", canMessage: false })),
        };
        expect(await list(owner.token)).toEqual(inherited);
        expect(await list(admin.token)).toEqual(inherited);
      } finally {
        await api.close();
      }
    },
    60_000,
  );
}
