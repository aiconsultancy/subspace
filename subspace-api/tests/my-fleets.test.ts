import { expect, test } from "bun:test";
import { collaborationFixture, decisionStream } from "./decision-collaboration-fixture";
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

  test.skipIf(engine === "postgres" && !testDatabase)(
    `streams new and renamed fleets to an administrator on ${engine}`,
    async () => {
      const api = await collaborationFixture(engine);
      const { admin, projectId } = api;
      try {
        const stream = await decisionStream(api, projectId, admin);
        try {
          expect(await stream.next()).toEqual({ event: "ready", data: null });
          const { id: fleet } = await api.json<{ id: string }>(201, admin, "/fleets", "POST", {
            slug: "new",
            name: "New fleet",
            ircHost: "irc.example.com",
            ircPort: 6697,
            ircTls: true,
          });
          expect(await stream.next()).toEqual({ event: "accessChanged", data: null });
          await api.json(200, admin, `/fleets/${fleet}`, "PATCH", { name: "Renamed fleet" });
          expect(await stream.next()).toEqual({ event: "directoryChanged", data: null });
          // An edit the fleet list does not show leaves the stream alone.
          await api.json(200, admin, `/fleets/${fleet}`, "PATCH", { ircHost: "chat.example.com" });
          const issue = await api.json<{ id: string }>(201, admin, "/issues", "POST", {
            projectId,
            title: "Example issue",
            summary: "Example issue",
          });
          expect(await stream.next()).toMatchObject({
            event: "issueChanged",
            data: { issueId: issue.id },
          });
        } finally {
          await stream.close();
        }
      } finally {
        await api.close();
      }
    },
    60_000,
  );

  for (const mode of ["organisation", "scoped"] as const) {
    test.skipIf(engine === "postgres" && !testDatabase)(
      `streams only the caller's fleet role changes on ${engine} in ${mode} mode`,
      async () => {
        const api = await collaborationFixture(engine);
        const { admin, reader, maker, fleet } = api;
        try {
          await api.run("update organisations set initiative_access_mode = $1 where id = $2", [
            mode,
            api.org,
          ]);
          const initiative = await api.json<{ id: string }>(201, admin, "/initiatives", "POST", {
            name: "Example initiative",
            ownerId: admin.id,
          });
          const { id: project } = await api.json<{ id: string }>(201, admin, "/projects", "POST", {
            key: "ACCESS",
            name: "Example access",
            initiativeId: initiative.id,
          });
          if (mode === "scoped") {
            await api.json(200, admin, `/projects/${project}/members/${reader.id}`, "PUT", {
              version: 1,
              role: "viewer",
            });
          } else {
            await api.run("update users set role = 'admin' where id = $1", [reader.id]);
            expect(await api.json(200, reader, "/me/fleets")).toEqual({
              items: [{ id: fleet, name: "Example", role: "fleetAdmin", canMessage: false }],
            });
          }
          const grant = (person: string, version: number) =>
            api.json(200, admin, `/fleets/${fleet}/access/${person}`, "PUT", {
              version,
              role: "admiral",
              pairing: false,
              providers: false,
            });
          const stream = await decisionStream(api, project, reader);
          try {
            expect(await stream.next()).toEqual({ event: "ready", data: null });
            await grant(maker.id, 0);
            // It says that somebody's access changed, to those who see every project.
            if (mode === "organisation")
              expect(await stream.next()).toEqual({ event: "directoryChanged", data: null });
            const issue = await api.json<{ id: string }>(201, admin, "/issues", "POST", {
              projectId: project,
              title: "Example issue",
              summary: "Example issue",
            });
            expect(await stream.next()).toMatchObject({
              event: "issueChanged",
              data: { issueId: issue.id },
            });
            await grant(reader.id, 1);
            expect(await stream.next()).toEqual({ event: "accessChanged", data: null });
            expect(await api.json(200, reader, "/me/fleets")).toEqual({
              items: [
                {
                  id: fleet,
                  name: "Example",
                  role: mode === "scoped" ? "admiral" : "fleetAdmin",
                  canMessage: true,
                },
              ],
            });
          } finally {
            await stream.close();
          }
        } finally {
          await api.close();
        }
      },
      60_000,
    );
  }
}
