import { describe, expect, test } from "bun:test";
import { collaborationFixture, decisionStream } from "./decision-collaboration-fixture";
import { testDatabase } from "./entra-stack";

type Issue = { id: string; identifier: string; version: number };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `${engine} project evidence stream`,
    () => {
      test("sends one scoped hint to a different project when its children's tracker is renamed", async () => {
        const fixture = await collaborationFixture(engine);
        const { admin, reader, json, projectId, outsideId, org, run } = fixture;
        try {
          const tracker = await json<Issue>(201, admin, "/issues", "POST", {
            projectId: outsideId,
            type: "tracker",
            title: "Example tracker",
            summary: "Groups example work.",
          });
          const child = (title: string) =>
            json<Issue>(201, admin, "/issues", "POST", {
              projectId,
              parentId: tracker.id,
              title,
              summary: "Work in a separate project.",
            });
          const first = await child("First child");
          await child("Second child");
          const initiative = crypto.randomUUID();
          await run(
            "insert into initiatives (id, organisation_id, name, owner_id) values ($1, $2, $3, $4)",
            [initiative, org, "Example initiative", admin.id],
          );
          await run("update projects set initiative_id = $1 where id = $2", [
            initiative,
            projectId,
          ]);
          await run(
            "insert into project_memberships (organisation_id, project_id, user_id, role) values ($1, $2, $3, 'viewer')",
            [org, projectId, reader.id],
          );
          await run("update organisations set initiative_access_mode = 'scoped' where id = $1", [
            org,
          ]);
          const stream = await decisionStream(fixture, projectId);
          const readerStream = await decisionStream(fixture, projectId, reader);
          try {
            expect(await stream.next()).toEqual({ event: "ready", data: null });
            expect(await readerStream.next()).toEqual({ event: "ready", data: null });
            await json(200, admin, `/issues/${tracker.id}`, "PATCH", {
              version: tracker.version,
              title: "Renamed tracker",
            });
            expect(await stream.next()).toEqual({
              event: "projectEvidenceChanged",
              data: { projectKey: "ACME" },
            });

            // A normal child edit follows the single project hint, not a second hint for the other child.
            await json(200, admin, `/issues/${first.id}`, "PATCH", {
              version: first.version,
              title: "Renamed child",
            });
            expect(await stream.next()).toMatchObject({
              event: "issueChanged",
              data: { identifier: first.identifier },
            });
            expect(await readerStream.next()).toMatchObject({
              event: "issueChanged",
              data: { identifier: first.identifier, parentIdentifier: null },
            });
          } finally {
            await stream.close();
            await readerStream.close();
          }
        } finally {
          await fixture.close();
        }
      }, 15_000);
    },
  );
}
